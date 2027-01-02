import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { AGENT_ARGS, completed, expectLiteError, loadedHost, notificationText, reminders, settle } from './support.js'

function recordOf(host, delegationId) {
  return host.storage.records('delegations').find(record => record.delegationId === delegationId)
}

function treeOf(host, root) {
  return host.storage.records('trees').find(tree => tree.treeId === root.id)
}

async function reviewedHost(host) {
  host.setRoleFile('project', 'reviewer.md', '---\nname: reviewer\ndescription: Reviews work.\ntools: [read]\n---\nReview carefully.')
  const role = (await host.callTool('AgentControl', { action: 'roles' }, host.root)).roles.find(item => item.name === 'reviewer')
  await host.ctx.subagentLite.approveRoleTrust({ roleName: 'reviewer', fingerprint: role.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
  return role
}

test('the capacity-wait reminder fires once at the default 30 minutes and the request is still later started', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const queued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  assert.equal(queued.status, 'waiting-capacity')
  assert.equal(host.notifications.length, 0)

  host.clock.advance(29 * 60 * 1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reminders(host).length, 0, 'no reminder before 30 minutes')
  host.clock.advance(60 * 1000)
  await host.waitFor(() => reminders(host).length === 1)
  const text = notificationText(reminders(host)[0])
  assert.match(text, /d-2/)
  assert.match(text, /slot|capacity/i)
  assert.match(text, /not dropped|still queued|nothing was dropped/i)
  assert.equal(typeof recordOf(host, 'd-2').waitReason.reminderSentAt, 'number')
  assert.equal(recordOf(host, 'd-2').status, 'waiting-capacity')

  host.clock.advance(120 * 60 * 1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reminders(host).length, 1, 'the reminder fires once per waiting phase')

  // The reminder does not drop the request: freeing the slot still starts it.
  host.settleActivation(0, completed('holder done'))
  await host.waitFor(() => recordOf(host, 'd-2').status === 'running')
  host.settleActivation(1, completed('queued done'))
  await host.waitFor(() => host.notifications.some(note => /queued done/.test(notificationText(note))))
  assert.match(notificationText(host.notifications.at(-1)), /queued done/)
})

test('reminder thresholds are configurable and a new waiting phase gets a fresh reminder', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true, teams: true })
  const root = host.root
  const updated = await host.ctx.subagentLite.updateSettings({
    capacity_wait_reminder_ms: 10 * 60 * 1000,
    dependency_wait_reminder_ms: 15 * 60 * 1000,
  })
  assert.equal(updated.capacity_wait_reminder_ms, 10 * 60 * 1000)
  assert.equal(updated.dependency_wait_reminder_ms, 15 * 60 * 1000)

  host.addTask({ id: 'task-2', subject: 'review', blockedBy: ['task-1'] })
  const waiting = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-2', name: 'reviewer' }, root)
  assert.equal(waiting.status, 'waiting-dependency')
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const queued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  assert.equal(queued.status, 'waiting-capacity')

  host.clock.advance(10 * 60 * 1000)
  await host.waitFor(() => reminders(host).length === 1)
  assert.match(notificationText(reminders(host)[0]), /d-3/)
  assert.match(notificationText(reminders(host)[0]), /slot|capacity/i)
  host.clock.advance(5 * 60 * 1000)
  await host.waitFor(() => reminders(host).length === 2)
  assert.match(notificationText(reminders(host)[1]), /d-1/)
  assert.match(notificationText(reminders(host)[1]), /dependenc/i)

  // The dependency unlocks; the new capacity phase starts a fresh reminder
  // clock only after the request becomes ready.
  host.completeTask('task-1')
  await host.waitFor(() => recordOf(host, 'd-1').status === 'waiting-capacity')
  const readyAt = recordOf(host, 'd-1').waitReason.readyAt
  assert.equal(recordOf(host, 'd-1').waitReason.reminderSentAt, null)
  host.clock.advance(10 * 60 * 1000)
  await host.waitFor(() => reminders(host).length === 3)
  assert.match(notificationText(reminders(host)[2]), /d-1/)
  assert.match(notificationText(reminders(host)[2]), /slot|capacity/i)
  assert.equal(recordOf(host, 'd-1').waitReason.readyAt, readyAt)
})

test('Lite settings have persisted defaults, a revision and validation', async () => {
  const host = await loadedHost({ manualTime: true })
  const defaults = await host.ctx.subagentLite.getSettings()
  assert.equal(defaults.revision, 0)
  assert.equal(defaults.max_unstarted_per_tree, 100)
  assert.equal(defaults.capacity_wait_reminder_ms, 30 * 60 * 1000)
  assert.equal(defaults.dependency_wait_reminder_ms, 120 * 60 * 1000)

  const first = await host.ctx.subagentLite.updateSettings({ max_unstarted_per_tree: 7 })
  assert.equal(first.revision, 1)
  assert.equal(first.max_unstarted_per_tree, 7)
  const stored = host.storage.records('settings')
  assert.equal(stored.length, 1)
  assert.equal(stored[0].maxUnstartedPerTree, 7)
  assert.equal(stored[0].revision, 1)

  const second = await host.ctx.subagentLite.updateSettings({ revision: 1, capacity_wait_reminder_ms: 5 * 60 * 1000 })
  assert.equal(second.revision, 2)
  assert.equal(second.capacity_wait_reminder_ms, 5 * 60 * 1000)
  assert.equal(second.max_unstarted_per_tree, 7, 'unspecified values are preserved')

  await assert.rejects(
    host.ctx.subagentLite.updateSettings({ revision: 1, max_unstarted_per_tree: 9 }),
    error => error.code === 'SETTINGS_CONFLICT',
  )
  await assert.rejects(
    host.ctx.subagentLite.updateSettings({ max_unstarted_per_tree: 0 }),
    error => error.code === 'INVALID_SETTINGS',
  )
  await assert.rejects(
    host.ctx.subagentLite.updateSettings({ capacity_wait_reminder_ms: 1.5 }),
    error => error.code === 'INVALID_SETTINGS',
  )
  await assert.rejects(
    host.ctx.subagentLite.updateSettings({ unknown: true }),
    error => error.code === 'INVALID_SETTINGS',
  )
  assert.equal((await host.ctx.subagentLite.getSettings()).revision, 2, 'rejected updates change nothing')
})

test('a project switch freezes queued work with the missing condition, not a migrated or plain delegation', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const queued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  assert.equal(queued.status, 'waiting-capacity')
  const oldRoot = host.projectRoot

  host.setProjectRoot('/fake/other-project')
  host.clock.advance(5 * 60 * 1000)
  await host.waitFor(() => recordOf(host, 'd-2').status === 'frozen')
  const frozen = recordOf(host, 'd-2')
  assert.equal(frozen.frozen.reason, 'project-changed')
  assert.equal(frozen.frozen.code, 'PROJECT_CHANGED')
  assert.equal(frozen.role.projectRoot, oldRoot, 'the grant stays bound to the original project')
  assert.equal(frozen.task.teamTaskId, null)
  assert.equal(treeOf(host, root).queue.length, 0)
  assert.equal(recordOf(host, 'd-1').status, 'running', 'a running execution is not frozen')

  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-2' }, root)
  assert.equal(status.delegation.status, 'frozen')
  assert.equal(status.delegation.frozen_reason, 'project-changed')
  assert.match(status.delegation.frozen_detail, /other-project/)
  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: 'd-2' }, root)
  assert.equal(result.state, 'unfinished')
  assert.equal(result.frozen_reason, 'project-changed')

  // The Lead confirmation is refused while the project still differs.
  await expectLiteError(
    host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-2' }, root),
    'PROJECT_CHANGED',
    /project/i,
  )
  assert.equal(recordOf(host, 'd-2').status, 'frozen')

  host.setProjectRoot(oldRoot)
  host.clock.advance(60 * 1000)
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-2' }, root)
  assert.equal(confirmed.state, 'queued')
  assert.equal(confirmed.status, 'waiting-capacity')
  const requeued = recordOf(host, 'd-2')
  assert.equal(requeued.frozen, null)
  assert.equal(requeued.waitReason.readyAt > frozen.waitReason.since, true, 'the requeue uses a new ready time')

  host.settleActivation(0, completed('holder done'))
  await host.waitFor(() => recordOf(host, 'd-2').status === 'running')
})

test('confirmed frozen work re-enters FIFO by its new ready time, not its old priority', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  host.clock.advance(100)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued-a' }, root)
  host.clock.advance(100)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued-b' }, root)
  const oldRoot = host.projectRoot

  host.setProjectRoot('/fake/other-project')
  host.clock.advance(5 * 60 * 1000)
  await host.waitFor(() => recordOf(host, 'd-2').status === 'frozen' && recordOf(host, 'd-3').status === 'frozen')
  host.setProjectRoot(oldRoot)

  // Confirm the later request first: it gets the earlier new ready time.
  host.clock.advance(1000)
  const confirmB = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-3' }, root)
  assert.equal(confirmB.state, 'queued')
  host.clock.advance(1000)
  const confirmA = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-2' }, root)
  assert.equal(confirmA.state, 'queued')
  assert.deepEqual(treeOf(host, root).queue.map(entry => entry.delegationId), ['d-3', 'd-2'])

  host.settleActivation(0, completed('holder done'))
  await host.waitFor(() => recordOf(host, 'd-3').status === 'running')
  assert.equal(recordOf(host, 'd-2').status, 'waiting-capacity')
  host.settleActivation(1, completed('b done'))
  await host.waitFor(() => recordOf(host, 'd-2').status === 'running')
})

test('losing role authorization freezes queued work; it recovers only after trust is restored and the Lead confirms', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  const role = await reviewedHost(host)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const queued = await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'reviewer-a' }, root)
  assert.equal(queued.status, 'waiting-capacity')

  await host.ctx.subagentLite.revokeRoleTrust({ roleName: 'reviewer', projectRoot: host.projectRoot })
  host.settleActivation(0, completed('holder done'))
  await host.waitFor(() => recordOf(host, 'd-2').status === 'frozen')
  const frozen = recordOf(host, 'd-2')
  assert.equal(frozen.frozen.reason, 'authorization-lost')
  assert.equal(frozen.frozen.code, 'ROLE_UNAVAILABLE')
  assert.equal(host.activations.length, 1, 'the unauthorized request never creates a child')
  // The holder result plus one freeze notice for d-2 (the request is reported
  // when it is frozen at dequeue instead of staying visible only on polling).
  assert.equal(host.notifications.length, 2, 'the holder result and one freeze notice')
  const freezeNote = host.notifications.map(notificationText).find(text => /d-2/.test(text))
  assert.match(freezeNote, /frozen/i)
  assert.match(freezeNote, /authorization-lost/i)
  assert.match(freezeNote, /resume|confirm/i)

  await expectLiteError(
    host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-2' }, root),
    'ROLE_UNAVAILABLE',
    /reviewer|role|trust/i,
  )
  assert.equal(recordOf(host, 'd-2').status, 'frozen')

  await host.ctx.subagentLite.approveRoleTrust({ roleName: 'reviewer', fingerprint: role.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-2' }, root)
  assert.equal(confirmed.state, 'running')
  assert.equal(confirmed.status, 'running')
  assert.equal(recordOf(host, 'd-2').status, 'running')
  assert.equal(recordOf(host, 'd-2').member.name, 'reviewer-a')
})

test('timers are released on unload and a re-enable does not duplicate them', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  const native = await host.nativeStart({ name: 'native-holder' })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  assert.equal(host.scheduler.pendingCount() > 0, true, 'waiting work arms reminders/pumps')

  await host.dispose()
  assert.equal(host.scheduler.pendingCount(), 0, 'unload releases every Lite timer')
  host.settleChild(native.childId, completed('native holder done'))

  // Enable again on the same host; a fresh service arms exactly one set of
  // timers and the reminder still fires once.
  await apply(host.ctx)
  const freshRoot = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder-2' }, freshRoot)
  const queuedAgain = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued-2' }, freshRoot)
  assert.equal(queuedAgain.status, 'waiting-capacity')
  const armed = host.scheduler.pendingCount()
  assert.equal(armed <= 4, true, `expected at most a pump tick, one reminder timer and the Watchdog check, got ${armed}`)
  host.clock.advance(30 * 60 * 1000)
  await host.waitFor(() => reminders(host).length === 1)
  host.clock.advance(30 * 60 * 1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reminders(host).length, 1, 'no duplicated reminder after re-enable')
})

test('a pump tick re-evaluates waiting work even without a capacity event', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const queued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  assert.equal(queued.status, 'waiting-capacity')
  host.setProjectRoot('/fake/moved-project')
  host.clock.advance(5 * 60 * 1000)
  await host.waitFor(() => recordOf(host, 'd-2').status === 'frozen')
  assert.equal(recordOf(host, 'd-2').frozen.reason, 'project-changed')
})

test('changing a reminder threshold re-arms an existing waiting phase', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  host.clock.advance(5 * 60 * 1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.notifications.length, 0)
  const updated = await host.ctx.subagentLite.updateSettings({ capacity_wait_reminder_ms: 10 * 60 * 1000 })
  assert.equal(updated.revision, 1)
  host.clock.advance(5 * 60 * 1000)
  await host.waitFor(() => host.notifications.length === 1)
  assert.match(notificationText(host.notifications[0]), /d-2/)
  assert.match(notificationText(host.notifications[0]), /10 minute/i)
})

test('confirming a frozen never-started request accepts no continuation message and creates no new execution', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  const oldRoot = host.projectRoot
  host.setProjectRoot('/fake/other-project')
  host.clock.advance(5 * 60 * 1000)
  await host.waitFor(() => recordOf(host, 'd-2').status === 'frozen')
  host.setProjectRoot(oldRoot)

  await expectLiteError(
    host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-2', message: 'do this instead' }, root),
    'INVALID_ARGUMENT',
    /no child session/i,
  )
  assert.equal(recordOf(host, 'd-2').status, 'frozen')
  assert.equal(recordOf(host, 'd-2').resumeQueue.length, 0)

  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-2' }, root)
  assert.equal(confirmed.status, 'waiting-capacity')
  assert.equal(recordOf(host, 'd-2').childSessionId, null, 'confirmation only re-queues; it creates no execution')
  assert.equal(host.activations.length, 1)
  host.settleActivation(0, completed('holder done'))
  await host.waitFor(() => recordOf(host, 'd-2').status === 'running')
})

test('a frozen request can be cancelled without creating a child session', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  host.setProjectRoot('/fake/other-project')
  host.clock.advance(5 * 60 * 1000)
  await host.waitFor(() => recordOf(host, 'd-2').status === 'frozen')

  const cancel = await host.callTool('AgentControl', { action: 'cancel', delegation_id: 'd-2' }, root)
  assert.equal(cancel.state, 'cancelled')
  assert.equal(cancel.cancellation, 'before-dispatch')
  const record = recordOf(host, 'd-2')
  assert.equal(record.status, 'closed')
  assert.equal(record.frozen, null)
  assert.equal(record.childSessionId, null)
  assert.equal(treeOf(host, root).queue.length, 0)
  host.settleActivation(0, completed('holder done'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.activations.length, 1)
})

test('a queued cold resume frozen by a project switch keeps its session and message, and Lead confirmation re-queues it', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  const first = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  const child = host.activations[0].child
  await host.callTool('AgentControl', { action: 'handoff', question: 'Decide.' }, child)
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => host.storage.records('delegations')[0].handoff.endedAt !== null)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'blocker' }, root)
  const queued = await host.callTool('AgentControl', { action: 'resume', delegation_id: first.delegation_id, message: 'continue later' }, root)
  assert.equal(queued.state, 'queued')
  const oldRoot = host.projectRoot

  host.setProjectRoot('/fake/other-project')
  host.clock.advance(5 * 60 * 1000)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'frozen')
  const frozen = recordOf(host, 'd-1')
  assert.equal(frozen.frozen.reason, 'project-changed')
  assert.equal(frozen.childSessionId, child.id, 'the existing child session is kept')
  assert.equal(frozen.resumeQueue.length, 1, 'the queued message payload is kept')
  assert.equal(frozen.resumeQueue[0].message, 'continue later')
  assert.equal(frozen.delivery.state, 'pending-delivery')
  assert.equal(host.messageCalls.length, 0, 'nothing was sent while frozen')

  host.setProjectRoot(oldRoot)
  host.clock.advance(1000)
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1' }, root)
  assert.equal(confirmed.action, 'resume')
  assert.equal(confirmed.state, 'queued')
  assert.equal(confirmed.status, 'waiting-capacity')
  const requeued = recordOf(host, 'd-1')
  assert.equal(requeued.frozen, null)
  assert.equal(requeued.resumeQueue.length, 1)
  assert.equal(host.messageCalls.length, 0, 'confirmation re-queues without starting an execution')
  assert.equal(treeOf(host, root).queue.length, 1)

  host.settleActivation(1, completed('blocker done'))
  await host.waitFor(() => host.messageCalls.length === 1)
  assert.equal(host.messageCalls[0].targetId, child.id)
  assert.match(host.messageCalls[0].content[0].text, /continue later/)
  assert.equal(recordOf(host, 'd-1').status, 'running')
  assert.equal(recordOf(host, 'd-1').delivery.state, 'received')
})

test('cancelling a frozen queued cold resume withdraws only the resume and keeps the child session', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  const first = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  const child = host.activations[0].child
  await host.callTool('AgentControl', { action: 'handoff', question: 'Decide.' }, child)
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => host.storage.records('delegations')[0].handoff.endedAt !== null)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'blocker' }, root)
  await host.callTool('AgentControl', { action: 'resume', delegation_id: first.delegation_id, message: 'queued message' }, root)
  host.setProjectRoot('/fake/other-project')
  host.clock.advance(5 * 60 * 1000)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'frozen')

  const cancel = await host.callTool('AgentControl', { action: 'cancel', delegation_id: 'd-1' }, root)
  assert.equal(cancel.state, 'cancelled')
  assert.equal(cancel.cancellation, 'queued-resume')
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'waiting-lead')
  assert.equal(record.childSessionId, child.id, 'the child session is kept')
  assert.equal(record.resumeQueue.length, 0)
  assert.equal(record.frozen, null)
  assert.equal(JSON.stringify(record).includes('queued message'), false, 'the extra message text is cleared')
  assert.equal(treeOf(host, root).queue.length, 0)
  assert.equal(host.messageCalls.length, 0)
})

test('confirming a frozen queued resume preserves its base status and delivery for a later cancel', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  const first = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  const child = host.activations[0].child
  await host.callTool('AgentControl', { action: 'handoff', question: 'Decide.' }, child)
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => host.storage.records('delegations')[0].handoff.endedAt !== null)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'blocker' }, root)
  await host.callTool('AgentControl', { action: 'resume', delegation_id: first.delegation_id, message: 'held message' }, root)
  const oldRoot = host.projectRoot
  host.setProjectRoot('/fake/other-project')
  host.clock.advance(5 * 60 * 1000)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'frozen')
  const frozen = recordOf(host, 'd-1')
  assert.equal(frozen.resumeBaseStatus, 'waiting-lead')
  assert.equal(frozen.resumeBaseDelivery.state, 'received')
  host.setProjectRoot(oldRoot)

  host.clock.advance(1000)
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1' }, root)
  assert.equal(confirmed.state, 'queued', 'the blocker still holds the only slot')
  const requeued = recordOf(host, 'd-1')
  assert.equal(requeued.resumeBaseStatus, 'waiting-lead', 'confirmation without a message preserves the base status')
  assert.equal(requeued.resumeBaseDelivery.state, 'received', 'confirmation without a message preserves the base delivery')
  assert.equal(requeued.resumeQueue.length, 1)

  const cancel = await host.callTool('AgentControl', { action: 'cancel', delegation_id: 'd-1' }, root)
  assert.equal(cancel.state, 'cancelled')
  assert.equal(cancel.cancellation, 'queued-resume')
  const withdrawn = recordOf(host, 'd-1')
  assert.equal(withdrawn.status, 'waiting-lead', 'cancel restores the original base status, not pending-acceptance')
  assert.equal(withdrawn.delivery.state, 'received', 'cancel restores the original delivery state, not pending-delivery')
  assert.equal(withdrawn.childSessionId, child.id)
  assert.equal(withdrawn.resumeQueue.length, 0)
  assert.equal(treeOf(host, root).queue.length, 0)
  assert.equal(host.messageCalls.length, 0)
})

test('a request frozen at dequeue is reported to the Lead once, with the next step', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const queued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  assert.equal(queued.status, 'waiting-capacity')
  const noticesBefore = host.notifications.length

  // The project changes while the request waits in the ready FIFO; dequeue
  // revalidation freezes it with no tool call in flight to carry the reason.
  host.setProjectRoot('/fake/other-project')
  host.clock.advance(5 * 60 * 1000)
  await host.waitFor(() => recordOf(host, 'd-2').status === 'frozen')
  await host.waitFor(() => host.notifications.length > noticesBefore)

  const freezeNotes = host.notifications.filter(note => /d-2/.test(notificationText(note)))
  assert.equal(freezeNotes.length, 1, 'the freeze is reported exactly once')
  const text = notificationText(freezeNotes[0])
  assert.match(text, /frozen|freeze/i)
  assert.match(text, /project-changed|project/i)
  assert.match(text, /resume|confirm/i, 'the next step names the Lead confirmation')

  // A later retry of the same frozen state never re-notifies.
  host.clock.advance(30 * 60 * 1000)
  await settle()
  assert.equal(host.notifications.filter(note => /d-2/.test(notificationText(note))).length, 1)
})
