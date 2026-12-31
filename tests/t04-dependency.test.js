import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, completed, expectLiteError, loadedHost, notificationText } from './support.js'

function recordOf(host, delegationId) {
  return host.storage.records('delegations').find(record => record.delegationId === delegationId)
}

function treeOf(host, root) {
  return host.storage.records('trees').find(tree => tree.treeId === root.id)
}

test('a task-bound request requires the native Teams board and never becomes plain work', async () => {
  const plain = await loadedHost()
  const before = plain.facts()
  await expectLiteError(
    plain.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-1' }, plain.root),
    'TEAMS_UNAVAILABLE',
    /team|board/i,
  )
  assert.deepEqual(plain.facts(), before)
  assert.deepEqual(plain.storage.records('delegations'), [])

  const disabled = await loadedHost({ teams: true })
  disabled.setTeamsEnabled(false)
  await expectLiteError(
    disabled.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-1' }, disabled.root),
    'TEAMS_DISABLED',
    /team|disabled/i,
  )
  assert.deepEqual(disabled.storage.records('delegations'), [])
})

test('task facts are re-read from the native board at submission and invalid targets are rejected', async () => {
  const missing = await loadedHost({ teams: true })
  await expectLiteError(missing.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-404' }, missing.root), 'TASK_NOT_FOUND', /task-404|not found/i)
  assert.deepEqual(missing.storage.records('delegations'), [])

  const completed = await loadedHost({ teams: true })
  completed.completeTask('task-1')
  await expectLiteError(completed.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-1' }, completed.root), 'TASK_COMPLETED', /completed/i)
  assert.deepEqual(completed.storage.records('delegations'), [])

  const claimed = await loadedHost({ teams: true })
  const other = claimed.addSubagent({ parent: claimed.root, name: 'other-worker' })
  claimed.claimTask('task-1', other)
  await expectLiteError(claimed.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-1' }, claimed.root), 'TASK_ALREADY_CLAIMED', /owned|claim/i)
  assert.deepEqual(claimed.storage.records('delegations'), [])

  const deleted = await loadedHost({ teams: true })
  deleted.updateTask('task-1', { status: 'deleted' })
  await expectLiteError(deleted.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-1' }, deleted.root), 'TASK_DELETED', /deleted/i)
  assert.deepEqual(deleted.storage.records('delegations'), [])
})

test('a ready task-bound delegation claims its task natively before business work and refreshes the snapshot', async () => {
  const host = await loadedHost({ teams: true })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-1', name: 'task-worker' }, host.root)
  assert.equal(receipt.status, 'running')
  assert.equal(receipt.task_id, 'task-1')
  assert.equal(receipt.task_revision, 2, 'the receipt carries the claimed revision')
  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.task.teamTaskId, 'task-1')
  assert.equal(record.task.revision, 2, 'the persisted snapshot follows the native claim revision')
  assert.equal(record.task.status, 'in_progress')
  assert.equal(record.task.ownerId, receipt.child_session_id)
  assert.equal(record.taskClaim.state, 'claimed')
  assert.equal(host.getTask('task-1').ownerId, receipt.child_session_id, 'the child claimed the task under its own identity')
  assert.equal(host.getTask('task-1').status, 'in_progress')
  assert.equal(host.taskUpdates.some(update => update.action === 'claim' && update.ok), true)
})

test('duplicate concurrent accepted delegations for the same task are rejected', async () => {
  const host = await loadedHost({ teams: true, capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const first = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-1', name: 'first' }, root)
  assert.equal(first.status, 'waiting-capacity')
  const before = host.storage.records('delegations').length
  await expectLiteError(
    host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-1', name: 'second' }, root),
    'TASK_ALREADY_DELEGATED',
    /already|duplicate|active/i,
  )
  assert.equal(host.storage.records('delegations').length, before, 'no duplicate record is written')
  assert.equal(host.activations.length, 1, 'no child is created for the rejected duplicate')
})

test('a blocked task waits without capacity or an owner, and upstream completion queues it without Lead acceptance', async () => {
  const host = await loadedHost({ teams: true, capacityLimit: 1, manualTime: true })
  const root = host.root
  host.addTask({ id: 'task-2', subject: 'review', blockedBy: ['task-1'] })

  host.clock.advance(1000)
  const waiting = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-2', name: 'reviewer' }, root)
  assert.equal(waiting.status, 'waiting-dependency')
  assert.equal(waiting.wait_reason, 'dependency')
  assert.equal(host.activations.length, 0, 'dependency waiting uses no capacity')
  assert.equal(host.subagents.capacityOf(root).running, 0)
  assert.equal(treeOf(host, root).queue.length, 0, 'dependency waiting is not in the ready FIFO')
  assert.equal(host.getTask('task-2').ownerId ?? null, null, 'no task owner is reserved')
  const record = recordOf(host, waiting.delegation_id)
  assert.equal(record.status, 'waiting-dependency')
  assert.equal(record.task.revision, 1)
  assert.equal(record.task.status, 'pending')
  assert.equal(record.task.ready, false)

  // A ready request is not blocked by the dependency-waiting request.
  const ready = await host.callTool('Agent', { ...AGENT_ARGS, name: 'plain-worker' }, root)
  assert.equal(ready.status, 'running')
  assert.equal(host.activations.length, 1)

  // Upstream completion makes the review ready; it enters the ready FIFO with
  // a NEW ready time (behind the already-queued? nothing else is queued here)
  // and needs no Lead acceptance.
  host.clock.advance(5000)
  host.completeTask('task-1')
  await host.waitFor(() => recordOf(host, waiting.delegation_id).status === 'waiting-capacity')
  const queued = recordOf(host, waiting.delegation_id)
  assert.equal(queued.waitReason.kind, 'capacity')
  assert.equal(queued.waitReason.readyAt > 6000, true, 'the ready time is the unlock time, not the submission time')
  assert.equal(queued.task.ready, true)
  assert.equal(host.activations.length, 1, 'the slot is still held by the ready plain worker')

  host.settleActivation(0, completed('plain done'))
  await host.waitFor(() => recordOf(host, waiting.delegation_id).status === 'running')
  assert.equal(recordOf(host, waiting.delegation_id).member.name, 'reviewer')
  assert.equal(host.getTask('task-2').ownerId, recordOf(host, waiting.delegation_id).childSessionId, 'the started member claims the task under its own identity')
  assert.equal(host.getTask('task-2').status, 'in_progress')
})

test('a dependency-waiting request submitted first does not jump ahead of a ready request when its blocker completes', async () => {
  const host = await loadedHost({ teams: true, capacityLimit: 1, manualTime: true })
  const root = host.root
  host.addTask({ id: 'task-2', subject: 'review', blockedBy: ['task-1'] })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)

  host.clock.advance(100)
  const dependency = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-2', name: 'reviewer' }, root)
  assert.equal(dependency.status, 'waiting-dependency')
  host.clock.advance(100)
  const ready = await host.callTool('Agent', { ...AGENT_ARGS, name: 'plain-worker' }, root)
  assert.equal(ready.status, 'waiting-capacity')

  host.clock.advance(1000)
  host.completeTask('task-1')
  await host.waitFor(() => recordOf(host, dependency.delegation_id).status === 'waiting-capacity')
  const tree = treeOf(host, root)
  assert.deepEqual(tree.queue.map(entry => entry.delegationId), [ready.delegation_id, dependency.delegation_id], 'the unlocked request queues behind the earlier ready request')
  assert.equal(recordOf(host, dependency.delegation_id).waitReason.readyAt > recordOf(host, ready.delegation_id).waitReason.readyAt, true)

  host.settleActivation(0, completed('holder done'))
  await host.waitFor(() => recordOf(host, ready.delegation_id).status === 'running')
  assert.equal(recordOf(host, dependency.delegation_id).status, 'waiting-capacity')
  host.settleActivation(1, completed('plain done'))
  await host.waitFor(() => recordOf(host, dependency.delegation_id).status === 'running')
})

test('a task edited while waiting freezes the request; Lead confirmation accepts the new revision and re-queues it', async () => {
  const host = await loadedHost({ teams: true, capacityLimit: 1, manualTime: true })
  const root = host.root
  host.addTask({ id: 'task-2', subject: 'review', blockedBy: ['task-1'] })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const waiting = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-2', name: 'reviewer' }, root)
  assert.equal(waiting.status, 'waiting-dependency')

  host.updateTask('task-2', { subject: 'review (edited)' })
  await host.waitFor(() => recordOf(host, waiting.delegation_id).status === 'frozen')
  let frozen = recordOf(host, waiting.delegation_id)
  assert.equal(frozen.frozen.reason, 'task-changed')
  assert.match(frozen.frozen.detail, /revision/i)
  assert.equal(frozen.waitReason.kind, 'frozen')
  assert.equal(treeOf(host, root).queue.length, 0)

  // Completing the blocker does not silently unfreeze or start the request.
  host.completeTask('task-1')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(recordOf(host, waiting.delegation_id).status, 'frozen')
  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: waiting.delegation_id }, root)
  assert.equal(status.delegation.status, 'frozen')
  assert.equal(status.delegation.frozen_reason, 'task-changed')

  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: waiting.delegation_id }, root)
  assert.equal(confirmed.action, 'resume')
  assert.equal(confirmed.state, 'queued')
  assert.equal(confirmed.status, 'waiting-capacity')
  const requeued = recordOf(host, waiting.delegation_id)
  assert.equal(requeued.frozen, null)
  assert.equal(requeued.task.revision, 2, 'the Lead confirmation accepted the current revision')
  assert.equal(requeued.task.ready, true)

  host.settleActivation(0, completed('holder done'))
  await host.waitFor(() => recordOf(host, waiting.delegation_id).status === 'running')
})

test('a task claimed by another member while waiting freezes and refuses the Lead confirmation', async () => {
  const host = await loadedHost({ teams: true, capacityLimit: 1 })
  const root = host.root
  host.addTask({ id: 'task-2', subject: 'review', blockedBy: ['task-1'] })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const waiting = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-2', name: 'reviewer' }, root)
  assert.equal(waiting.status, 'waiting-dependency')

  const other = host.addSubagent({ parent: root, name: 'other-worker' })
  host.updateTask('task-2', { ownerId: other.id, status: 'in_progress' })
  await host.waitFor(() => recordOf(host, waiting.delegation_id).status === 'frozen')
  const frozen = recordOf(host, waiting.delegation_id)
  assert.equal(frozen.frozen.reason, 'task-changed')
  assert.match(frozen.frozen.detail, /owned by another/i)
  assert.equal(host.activations.length, 1, 'the new owner is never overwritten')

  await expectLiteError(
    host.callTool('AgentControl', { action: 'resume', delegation_id: waiting.delegation_id }, root),
    'TASK_ALREADY_CLAIMED',
    /owned|claim/i,
  )
  assert.equal(recordOf(host, waiting.delegation_id).status, 'frozen', 'the failed confirmation leaves it frozen')
})

test('Teams being turned off freezes only task-bound waiting work and recovers only through Lead confirmation', async () => {
  const host = await loadedHost({ teams: true, capacityLimit: 1, manualTime: true })
  const root = host.root
  host.addTask({ id: 'task-2', subject: 'review', blockedBy: ['task-1'] })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const taskBound = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-2', name: 'reviewer' }, root)
  assert.equal(taskBound.status, 'waiting-dependency')
  const plain = await host.callTool('Agent', { ...AGENT_ARGS, name: 'plain-worker' }, root)
  assert.equal(plain.status, 'waiting-capacity')

  host.setTeamsEnabled(false)
  await host.waitFor(() => recordOf(host, taskBound.delegation_id).status === 'frozen')
  const frozen = recordOf(host, taskBound.delegation_id)
  assert.equal(frozen.frozen.reason, 'teams-disabled')
  assert.equal(frozen.waitReason.kind, 'frozen')
  assert.equal(recordOf(host, plain.delegation_id).status, 'waiting-capacity', 'unaffected queued work keeps waiting')
  assert.deepEqual(treeOf(host, root).queue.map(entry => entry.delegationId), [plain.delegation_id])

  await expectLiteError(
    host.callTool('AgentControl', { action: 'resume', delegation_id: taskBound.delegation_id }, root),
    'TEAMS_DISABLED',
    /team|disabled/i,
  )
  assert.equal(recordOf(host, taskBound.delegation_id).status, 'frozen')

  host.setTeamsEnabled(true)
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: taskBound.delegation_id }, root)
  assert.equal(confirmed.state, 'queued')
  assert.equal(confirmed.status, 'waiting-dependency', 'the dependency is still incomplete, so it waits again')
  assert.equal(recordOf(host, taskBound.delegation_id).frozen, null)

  host.completeTask('task-1')
  await host.waitFor(() => recordOf(host, taskBound.delegation_id).status === 'waiting-capacity')
  const tree = treeOf(host, root)
  assert.deepEqual(tree.queue.map(entry => entry.delegationId), [plain.delegation_id, taskBound.delegation_id])
  host.settleActivation(0, completed('holder done'))
  await host.waitFor(() => recordOf(host, plain.delegation_id).status === 'running')
  host.settleActivation(1, completed('plain done'))
  await host.waitFor(() => recordOf(host, taskBound.delegation_id).status === 'running')
})

test('a task completed while the request waits in the ready queue freezes it instead of starting', async () => {
  const host = await loadedHost({ teams: true, capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const queued = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-1', name: 'task-worker' }, root)
  assert.equal(queued.status, 'waiting-capacity')
  host.completeTask('task-1')
  await host.waitFor(() => recordOf(host, queued.delegation_id).status === 'frozen')
  const frozen = recordOf(host, queued.delegation_id)
  assert.equal(frozen.frozen.reason, 'task-changed')
  assert.equal(treeOf(host, root).queue.length, 0)
  host.settleActivation(0, completed('holder done'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.activations.length, 1, 'no child was created for the changed task')
})

test('the dependency-wait reminder fires once at the default 120 minutes and does not drop the request', async () => {
  const host = await loadedHost({ teams: true, manualTime: true })
  const root = host.root
  host.addTask({ id: 'task-2', subject: 'review', blockedBy: ['task-1'] })
  const waiting = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-2', name: 'reviewer' }, root)
  assert.equal(waiting.status, 'waiting-dependency')
  assert.equal(host.notifications.length, 0)

  host.clock.advance(119 * 60 * 1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.notifications.length, 0, 'no reminder before the configured dependency threshold')
  host.clock.advance(60 * 1000)
  await host.waitFor(() => host.notifications.length === 1)
  const text = notificationText(host.notifications[0])
  assert.match(text, /d-1/)
  assert.match(text, /dependenc/i)
  assert.match(text, /not dropped|still waiting|nothing was dropped/i)
  const record = recordOf(host, waiting.delegation_id)
  assert.equal(record.status, 'waiting-dependency', 'the reminder does not drop the request')
  assert.equal(typeof record.waitReason.reminderSentAt, 'number')

  host.clock.advance(240 * 60 * 1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.notifications.length, 1, 'the reminder fires once per waiting phase')
  assert.equal(recordOf(host, waiting.delegation_id).status, 'waiting-dependency')
})

async function reviewedHost(host) {
  host.setRoleFile('project', 'reviewer.md', '---\nname: reviewer\ndescription: Reviews work.\ntools: [read]\n---\nReview carefully.')
  const role = (await host.callTool('AgentControl', { action: 'roles' }, host.root)).roles.find(item => item.name === 'reviewer')
  await host.ctx.subagentLite.approveRoleTrust({ roleName: 'reviewer', fingerprint: role.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
  return role
}

test('losing role authorization while waiting for dependencies freezes the request', async () => {
  const host = await loadedHost({ teams: true, manualTime: true })
  const root = host.root
  const role = await reviewedHost(host)
  host.addTask({ id: 'task-2', subject: 'review', blockedBy: ['task-1'] })
  const waiting = await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', task_id: 'task-2', name: 'reviewer-a' }, root)
  assert.equal(waiting.status, 'waiting-dependency')

  await host.ctx.subagentLite.revokeRoleTrust({ roleName: 'reviewer', projectRoot: host.projectRoot })
  host.clock.advance(5 * 60 * 1000)
  await host.waitFor(() => recordOf(host, waiting.delegation_id).status === 'frozen')
  const frozen = recordOf(host, waiting.delegation_id)
  assert.equal(frozen.frozen.reason, 'authorization-lost')
  assert.equal(frozen.frozen.code, 'ROLE_UNAVAILABLE')
  assert.equal(treeOf(host, root).queue.length, 0)
  await expectLiteError(host.callTool('AgentControl', { action: 'resume', delegation_id: waiting.delegation_id }, root), 'ROLE_UNAVAILABLE', /reviewer|role|trust/i)

  await host.ctx.subagentLite.approveRoleTrust({ roleName: 'reviewer', fingerprint: role.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: waiting.delegation_id }, root)
  assert.equal(confirmed.state, 'queued')
  assert.equal(confirmed.status, 'waiting-dependency', 'the task is still blocked, so it waits again')
  host.completeTask('task-1')
  await host.waitFor(() => recordOf(host, waiting.delegation_id).status === 'running')
})

test('a project switch while waiting for dependencies freezes the request', async () => {
  const host = await loadedHost({ teams: true, manualTime: true })
  const root = host.root
  const oldRoot = host.projectRoot
  host.addTask({ id: 'task-2', subject: 'review', blockedBy: ['task-1'] })
  const waiting = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-2', name: 'reviewer' }, root)
  assert.equal(waiting.status, 'waiting-dependency')

  host.setProjectRoot('/fake/other-project')
  host.clock.advance(5 * 60 * 1000)
  await host.waitFor(() => recordOf(host, waiting.delegation_id).status === 'frozen')
  assert.equal(recordOf(host, waiting.delegation_id).frozen.reason, 'project-changed')
  await expectLiteError(host.callTool('AgentControl', { action: 'resume', delegation_id: waiting.delegation_id }, root), 'PROJECT_CHANGED', /project/i)
  assert.equal(recordOf(host, waiting.delegation_id).status, 'frozen')

  host.setProjectRoot(oldRoot)
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: waiting.delegation_id }, root)
  assert.equal(confirmed.status, 'waiting-dependency')
  host.completeTask('task-1')
  await host.waitFor(() => recordOf(host, waiting.delegation_id).status === 'running')
})

test('Teams being turned off while a task-bound request waits for capacity freezes it', async () => {
  const host = await loadedHost({ teams: true, capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const queued = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-1', name: 'task-worker' }, root)
  assert.equal(queued.status, 'waiting-capacity')
  host.setTeamsEnabled(false)
  await host.waitFor(() => recordOf(host, queued.delegation_id).status === 'frozen')
  const frozen = recordOf(host, queued.delegation_id)
  assert.equal(frozen.frozen.reason, 'teams-disabled')
  assert.equal(treeOf(host, root).queue.length, 0)
  host.settleActivation(0, completed('holder done'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.activations.length, 1, 'no child was created while Teams is off')
})
