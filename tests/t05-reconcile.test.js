import test from 'node:test'
import assert from 'node:assert/strict'
import { expectLiteError, failed, loadedHost, notificationText } from './support.js'

const TASK_ARGS = {
  role: 'general-purpose',
  lifetime: 'temporary',
  task: 'Work on the shared task.',
  task_id: 'task-1',
}

function recordOf(host, delegationId) {
  return host.storage.records('delegations').find(record => record.delegationId === delegationId)
}

function startThirdParty(host, member, runId = 'tp-1') {
  host.emit('subagent/start', {
    runId,
    id: member.id,
    parentSessionId: host.root.id,
    provider: 'spawn',
    local: true,
  })
}

function endThirdParty(host, member, { runId = 'tp-1', stopReason = 'error' } = {}) {
  host.emit('subagent/end', {
    runId,
    id: member.id,
    parentSessionId: host.root.id,
    provider: 'spawn',
    local: true,
    stopReason,
    lastAssistantMessage: [],
  })
}

function roleFile({ name, maxSteps, tools = ['read'] }) {
  return ['---', `name: ${name}`, `description: The ${name} role.`, `tools: ${JSON.stringify(tools)}`, `max_steps: ${maxSteps}`, '---', '', 'Bounded role body.'].join('\n')
}

async function trustedRole(host, definition) {
  host.setRoleFile('project', `${definition.name}.md`, roleFile(definition))
  const receipt = await host.callTool('AgentControl', { action: 'roles' }, host.root)
  const project = receipt.roles.find(role => role.name === definition.name && role.source === 'project')
  await host.ctx.subagentLite.approveRoleTrust({ roleName: definition.name, fingerprint: project.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
}

test('a terminal failure returns provable tasks and reports reassigned and completed ones item by item', async () => {
  const host = await loadedHost({ teams: true })
  const root = host.root
  const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'bound-worker' }, root)
  const child = host.activations[0].child
  host.addTask({ id: 'task-2', subject: 'B' })
  host.addTask({ id: 'task-3', subject: 'C' })
  host.updateTask('task-2', { status: 'in_progress', ownerId: child.id })
  host.updateTask('task-3', { status: 'in_progress', ownerId: child.id })
  const other = host.addSubagent({ parent: root, name: 'other-worker' })

  // The failure snapshot is taken at the native end event. Another actor then
  // reassigns B and completes C before reconciliation writes anything.
  host.settleActivation(0, failed('provider failed after retries'))
  host.updateTask('task-2', { ownerId: other.id, status: 'in_progress' })
  host.completeTask('task-3')
  await host.waitFor(() => host.notifications.length === 1)

  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.status, 'failed')
  assert.equal(record.taskReturns.length, 3, 'every task the member held at failure is reported')
  const byId = Object.fromEntries(record.taskReturns.map(item => [item.taskId, item]))
  assert.equal(byId['task-1'].outcome, 'returned')
  assert.equal(byId['task-2'].outcome, 'reassigned')
  assert.equal(byId['task-3'].outcome, 'completed')
  assert.equal(host.getTask('task-1').status, 'pending')
  assert.equal(host.getTask('task-1').ownerId ?? null, null)
  assert.equal(host.getTask('task-1').revision, 3, 'the release is a native CAS write')
  assert.equal(host.getTask('task-2').ownerId, other.id)
  assert.equal(host.getTask('task-2').status, 'in_progress')
  assert.equal(host.getTask('task-3').status, 'completed')
  assert.equal(host.taskUpdates.filter(update => update.action === 'release' && update.ok).length, 1, 'only A was force-written, never B or C')
  assert.equal(host.taskUpdates.some(update => update.action === 'release' && update.taskId !== 'task-1'), false)

  const text = notificationText(host.notifications[0])
  assert.match(text, /Task return attempt/i)
  assert.match(text, /task-1: returned/)
  assert.match(text, /task-2: reassigned/)
  assert.match(text, /task-3: completed/)
  assert.match(text, /nothing was rerun or rolled back/i)

  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: receipt.delegation_id }, root)
  assert.equal(result.state, 'final')
  assert.equal(result.task_returns.length, 3)
  assert.equal(result.task_returns.find(item => item.taskId === 'task-2').outcome, 'reassigned')
  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: receipt.delegation_id }, root)
  assert.equal(status.delegation.task_returns.length, 3)
  assert.equal(status.delegation.task_returns.find(item => item.taskId === 'task-3').outcome, 'completed')
})

test('a third-party member terminal failure triggers the same global reconciliation', async () => {
  const host = await loadedHost({ teams: true })
  const root = host.root
  const member = host.addSubagent({ parent: root, name: 'third-party' })
  host.claimTask('task-1', member)
  host.addTask({ id: 'task-2', subject: 'B' })
  host.claimTask('task-2', member)
  startThirdParty(host, member)
  endThirdParty(host, member, { stopReason: 'error' })
  await host.waitFor(() => host.getTask('task-1').status === 'pending' && host.getTask('task-2').status === 'pending')
  await host.waitFor(() => host.notifications.length === 1)

  assert.equal(host.getTask('task-1').ownerId ?? null, null)
  assert.equal(host.getTask('task-2').ownerId ?? null, null)
  assert.equal(host.storage.records('delegations').length, 0, 'no fake Lite delegation was created for the third-party member')
  const text = notificationText(host.notifications[0])
  assert.match(text, new RegExp(member.id))
  assert.match(text, /task-1: returned/)
  assert.match(text, /task-2: returned/)
  assert.match(text, /nothing was rerun or rolled back/i)
  assert.equal(host.taskUpdates.filter(update => update.action === 'release' && update.ok).length, 2)
})

test('a concurrent third-party change prevents a force write and is reported as reassigned or conflict', async () => {
  const reassigned = await loadedHost({ teams: true })
  const reassignedMember = reassigned.addSubagent({ parent: reassigned.root, name: 'third-party' })
  reassigned.claimTask('task-1', reassignedMember)
  const other = reassigned.addSubagent({ parent: reassigned.root, name: 'new-owner' })
  startThirdParty(reassigned, reassignedMember)
  reassigned.beforeNextTaskUpdate(() => {
    reassigned.updateTask('task-1', { ownerId: other.id, status: 'in_progress' })
  })
  endThirdParty(reassigned, reassignedMember, { stopReason: 'error' })
  await reassigned.waitFor(() => reassigned.notifications.length === 1)
  assert.equal(reassigned.getTask('task-1').ownerId, other.id)
  assert.equal(reassigned.getTask('task-1').status, 'in_progress')
  assert.equal(reassigned.taskUpdates.filter(update => update.action === 'release' && update.ok).length, 0, 'the stale release was not forced')
  assert.match(notificationText(reassigned.notifications[0]), /task-1: reassigned/)
  assert.equal(reassigned.taskUpdates.filter(update => update.action === 'release').length, 1, 'no blind retry after the conflict')

  const edited = await loadedHost({ teams: true })
  const editedMember = edited.addSubagent({ parent: edited.root, name: 'third-party' })
  edited.claimTask('task-1', editedMember)
  startThirdParty(edited, editedMember)
  edited.beforeNextTaskUpdate(() => {
    edited.updateTask('task-1', { subject: 'edited concurrently' })
  })
  endThirdParty(edited, editedMember, { stopReason: 'error' })
  await edited.waitFor(() => edited.notifications.length === 1)
  const task = edited.getTask('task-1')
  assert.equal(task.ownerId, editedMember.id, 'the task is still owned by the failed member')
  assert.equal(task.status, 'in_progress')
  assert.equal(task.revision, 3, 'the concurrent edit revision is respected')
  assert.equal(edited.taskUpdates.filter(update => update.action === 'release' && update.ok).length, 0)
  assert.match(notificationText(edited.notifications[0]), /task-1: conflict/)
  assert.match(notificationText(edited.notifications[0]), /revision changed/i)
  assert.equal(edited.taskUpdates.filter(update => update.action === 'release').length, 1)
})

test('a persistence-unknown release is re-read and reported truthfully, never retried', async () => {
  const host = await loadedHost({ teams: true })
  const member = host.addSubagent({ parent: host.root, name: 'third-party' })
  host.claimTask('task-1', member)
  startThirdParty(host, member)
  host.failNextTaskUpdate({ mode: 'unknown' })
  endThirdParty(host, member, { stopReason: 'error' })
  await host.waitFor(() => host.notifications.length === 1)
  const task = host.getTask('task-1')
  assert.equal(task.status, 'pending', 'the applied write is visible after the unknown outcome')
  assert.equal(task.ownerId ?? null, null)
  const text = notificationText(host.notifications[0])
  assert.match(text, /task-1: returned/)
  assert.match(text, /unknown|persistence/i)
  assert.equal(host.taskUpdates.filter(update => update.action === 'release').length, 1, 'the unknown write is not retried')
  assert.equal(host.taskUpdates.filter(update => update.action === 'release' && update.ok).length, 0, 'the failed-but-applied write was not confirmed by the fake writer')

  const stuck = await loadedHost({ teams: true })
  const stuckMember = stuck.addSubagent({ parent: stuck.root, name: 'third-party' })
  stuck.claimTask('task-1', stuckMember)
  startThirdParty(stuck, stuckMember)
  stuck.failNextTaskUpdate({ mode: 'error', code: 'TEAM_TASK_PERSISTENCE_UNCONFIRMED' })
  endThirdParty(stuck, stuckMember, { stopReason: 'error' })
  await stuck.waitFor(() => stuck.notifications.length === 1)
  assert.equal(stuck.getTask('task-1').ownerId, stuckMember.id, 'the re-read proves the task is still owned')
  assert.match(notificationText(stuck.notifications[0]), /task-1: unverified/)
  assert.match(notificationText(stuck.notifications[0]), /still shows the task in_progress|still in_progress/i)
  assert.equal(stuck.taskUpdates.filter(update => update.action === 'release').length, 1, 'no retry after the unknown outcome')
})

test('a late terminal failure skips old tasks when a newer execution started first', async () => {
  const host = await loadedHost({ teams: true })
  const member = host.addSubagent({ parent: host.root, name: 'third-party' })
  host.claimTask('task-1', member)
  startThirdParty(host, member, 'tp-1')
  startThirdParty(host, member, 'tp-2')
  endThirdParty(host, member, { runId: 'tp-1', stopReason: 'error' })
  await host.waitFor(() => host.notifications.length === 1)
  assert.equal(host.getTask('task-1').status, 'in_progress', 'the old failure does not return work that a newer execution may own')
  assert.equal(host.getTask('task-1').ownerId, member.id)
  assert.equal(host.taskUpdates.some(update => update.action === 'release'), false)
  const text = notificationText(host.notifications[0])
  assert.match(text, /task-1: skipped/)
  assert.match(text, /newer execution/i)
})

test('a project mismatch or a rejected write is skipped without force-writing', async () => {
  const moved = await loadedHost({ teams: true })
  const movedMember = moved.addSubagent({ parent: moved.root, name: 'third-party' })
  moved.claimTask('task-1', movedMember)
  startThirdParty(moved, movedMember)
  moved.setProjectRoot('/fake/other-project')
  endThirdParty(moved, movedMember, { stopReason: 'error' })
  await moved.waitFor(() => moved.notifications.length === 1)
  assert.equal(moved.getTask('task-1').ownerId, movedMember.id)
  assert.match(notificationText(moved.notifications[0]), /task-1: skipped/)
  assert.match(notificationText(moved.notifications[0]), /project/i)
  assert.equal(moved.taskUpdates.some(update => update.action === 'release'), false)

  const denied = await loadedHost({ teams: true })
  const deniedMember = denied.addSubagent({ parent: denied.root, name: 'third-party' })
  denied.claimTask('task-1', deniedMember)
  startThirdParty(denied, deniedMember)
  denied.failNextTaskUpdate({ mode: 'error', code: 'TEAM_TASK_UNAUTHORIZED' })
  endThirdParty(denied, deniedMember, { stopReason: 'error' })
  await denied.waitFor(() => denied.notifications.length === 1)
  assert.equal(denied.getTask('task-1').ownerId, deniedMember.id)
  assert.equal(denied.getTask('task-1').status, 'in_progress')
  assert.match(notificationText(denied.notifications[0]), /task-1: skipped/)
  assert.match(notificationText(denied.notifications[0]), /not permitted/i)
  assert.equal(denied.taskUpdates.filter(update => update.action === 'release').length, 1, 'a rejected write is not retried')
})

test('a late native message waking a failed member is blocked and never reclaims the returned task', async () => {
  const host = await loadedHost({ teams: true })
  const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'bound-worker' }, host.root)
  const child = host.activations[0].child
  host.settleActivation(0, failed('provider failed after retries'))
  await host.waitFor(() => recordOf(host, receipt.delegation_id).status === 'failed' && host.getTask('task-1').status === 'pending')
  assert.equal(host.notifications.length, 1)
  assert.equal(host.getTask('task-1').ownerId ?? null, null)

  // The old member is woken by a native message, not by AgentControl resume.
  const messageId = await host.subagents.sendMessage(host.root, child.id, [{ type: 'text', text: 'continue the old work' }], { signal: host.signal })
  assert.match(messageId, /^msg-send-/)
  assert.equal(host.messageCalls.length, 1)
  assert.equal(host.messageCalls[0].coldResume, true)
  assert.equal(host.activations.length, 2, 'the native message started a new execution')

  await assert.rejects(host.callTool('read', {}, child), error => error.code === 'TASK_AUTHORIZATION_LOST')
  await assert.rejects(host.callToolBypassingMask('write', {}, child), error => error.code === 'TASK_AUTHORIZATION_LOST')
  await host.waitFor(() => host.notifications.length === 2)
  const text = notificationText(host.notifications[1])
  assert.match(text, /Blocked old work/i)
  assert.match(text, /task-1/)
  assert.match(text, /not reclaimed/i)
  assert.match(text, /inbox/i)
  assert.equal(host.sideEffects.businessCalls, 0, 'no business work ran after the old wake')
  assert.equal(host.sideEffects.writes, 0)
  assert.equal(host.getTask('task-1').ownerId ?? null, null, 'the old wake did not reclaim the task')
  assert.equal(host.getTask('task-1').status, 'pending')
  assert.equal(host.taskUpdates.filter(update => update.action === 'claim').length, 1, 'no new claim was granted to the old wake')
  assert.equal(recordOf(host, receipt.delegation_id).taskBlocks.length, 1)
  assert.equal(host.messageCalls.length, 1, 'the native message was not cleared from the inbox')
})

test('T07 can trigger reconciliation for a Watchdog-confirmed stop, and duplicate triggers are deduped', async () => {
  const host = await loadedHost({ teams: true })
  const service = host.ctx.subagentLiteService
  const member = host.addSubagent({ parent: host.root, name: 'third-party' })
  host.claimTask('task-1', member)
  startThirdParty(host, member, 'tp-1')
  endThirdParty(host, member, { runId: 'tp-1', stopReason: 'aborted' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.getTask('task-1').status, 'in_progress', 'an aborted end alone does not return the task')
  assert.equal(host.notifications.length, 0)

  const report = await service.triggerTerminalFailure({
    treeId: host.root.id,
    memberSessionId: member.id,
    runId: 'tp-1',
    failureKind: 'watchdog-stop-confirmed',
    stopReason: 'watchdog-stop-confirmed',
    source: 'watchdog',
  })
  assert.equal(report.triggered, true)
  assert.equal(report.report.items.length, 1)
  assert.equal(report.report.items[0].taskId, 'task-1')
  assert.equal(report.report.items[0].outcome, 'returned')
  assert.equal(host.getTask('task-1').status, 'pending')
  assert.equal(host.getTask('task-1').ownerId ?? null, null)
  assert.equal(host.notifications.length, 1)
  assert.match(notificationText(host.notifications[0]), /watchdog-stop-confirmed/)

  const again = await service.triggerTerminalFailure({
    treeId: host.root.id,
    memberSessionId: member.id,
    runId: 'tp-1',
    failureKind: 'watchdog-stop-confirmed',
    stopReason: 'watchdog-stop-confirmed',
  })
  assert.equal(again.triggered, false)
  assert.equal(again.deduped, true)
  assert.equal(host.notifications.length, 1)

  const notTerminal = await service.triggerTerminalFailure({
    treeId: host.root.id,
    memberSessionId: member.id,
    runId: 'tp-1',
    failureKind: 'aborted',
    stopReason: 'aborted',
  })
  assert.equal(notTerminal.triggered, false)
  assert.equal(notTerminal.reason, 'not-a-terminal-failure-kind')
  await expectLiteError(
    service.triggerTerminalFailure({ treeId: host.root.id, memberSessionId: member.id, failureKind: 'error' }),
    'INVALID_ARGUMENT',
    /runId or executionId/i,
  )
})

test('a third-party normal end still owning a task only reminds the Lead once', async () => {
  const host = await loadedHost({ teams: true })
  const member = host.addSubagent({ parent: host.root, name: 'third-party' })
  host.claimTask('task-1', member)
  startThirdParty(host, member, 'tp-1')
  endThirdParty(host, member, { runId: 'tp-1', stopReason: 'completed' })
  await host.waitFor(() => host.notifications.length === 1)
  const text = notificationText(host.notifications[0])
  assert.match(text, /ended normally/i)
  assert.match(text, /task-1/)
  assert.match(text, /auto-completed or returned/i)
  assert.equal(host.getTask('task-1').status, 'in_progress')
  assert.equal(host.getTask('task-1').ownerId, member.id)
  assert.equal(host.taskUpdates.some(update => update.action === 'release'), false)
  // A duplicate end for the same run does not remind twice.
  endThirdParty(host, member, { runId: 'tp-1', stopReason: 'completed' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.notifications.length, 1)
})

test('stopReason mapping returns only for clearly terminal failures', async () => {
  for (const stopReason of ['error', 'refusal', 'max-tokens']) {
    const host = await loadedHost({ teams: true })
    const member = host.addSubagent({ parent: host.root, name: 'third-party' })
    host.claimTask('task-1', member)
    startThirdParty(host, member)
    endThirdParty(host, member, { stopReason })
    await host.waitFor(() => host.notifications.length === 1)
    assert.equal(host.getTask('task-1').status, 'pending', `${stopReason} returns the task`)
    assert.equal(host.getTask('task-1').ownerId ?? null, null)
  }
  for (const stopReason of ['aborted', 'completed']) {
    const host = await loadedHost({ teams: true })
    const member = host.addSubagent({ parent: host.root, name: 'third-party' })
    host.claimTask('task-1', member)
    startThirdParty(host, member)
    endThirdParty(host, member, { stopReason })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(host.getTask('task-1').status, 'in_progress', `${stopReason} does not return the task`)
    assert.equal(host.getTask('task-1').ownerId, member.id)
    assert.equal(host.taskUpdates.some(update => update.action === 'release'), false)
  }
})

test('a Lite-recorded step-budget-exhausted failure returns the bound task and reports the real reason', async () => {
  const host = await loadedHost({ teams: true })
  await trustedRole(host, { name: 'bounded', maxSteps: 1 })
  const receipt = await host.callTool('Agent', {
    role: 'bounded',
    lifetime: 'temporary',
    task_id: 'task-1',
    task: 'Bounded work.',
    name: 'bounded-worker',
  }, host.root)
  assert.equal(receipt.status, 'running')
  const child = host.activations[0].child
  assert.equal((await host.runModelStep(child)).entered, true)
  assert.equal((await host.runModelStep(child)).entered, false, 'the next step is rejected by the budget')
  // The model refused at the budget; enforcement finalizes the execution as
  // step-budget-exhausted because another step was still required.
  host.settleActivation(0, { output: [{ type: 'text', text: 'Need another step.' }], stopReason: 'refusal' })
  await host.waitFor(() => recordOf(host, receipt.delegation_id)?.status === 'failed' && host.notifications.length === 1)
  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.result.stopReason, 'step-budget-exhausted')
  assert.equal(record.result.failureKind, 'step-budget-exhausted')
  assert.equal(record.taskReturns.length, 1)
  assert.equal(record.taskReturns[0].taskId, 'task-1')
  assert.equal(record.taskReturns[0].outcome, 'returned')
  assert.equal(host.getTask('task-1').status, 'pending')
  assert.equal(host.getTask('task-1').ownerId ?? null, null)
  const text = notificationText(host.notifications[0])
  assert.match(text, /step-budget-exhausted/)
  assert.match(text, /task-1: returned/)
})

test('an old delegation cannot be resumed back into a returned task', async () => {
  const host = await loadedHost({ teams: true })
  const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'bound-worker' }, host.root)
  host.settleActivation(0, failed('provider failed after retries'))
  await host.waitFor(() => recordOf(host, receipt.delegation_id).status === 'failed' && host.getTask('task-1').status === 'pending')
  assert.equal(host.notifications.length, 1)
  const before = {
    task: JSON.stringify(host.getTask('task-1')),
    updates: host.taskUpdates.length,
    activations: host.activations.length,
    messages: host.messageCalls.length,
  }
  await expectLiteError(
    host.callTool('AgentControl', { action: 'resume', delegation_id: receipt.delegation_id, message: 'retry the old work' }, host.root),
    'TASK_CHANGED',
    /task|changed|claim/i,
  )
  assert.equal(JSON.stringify(host.getTask('task-1')), before.task, 'the task is never taken back by a resume')
  assert.equal(host.taskUpdates.length, before.updates, 'resume performs no board write')
  assert.equal(host.activations.length, before.activations, 'no new execution was started')
  assert.equal(host.messageCalls.length, before.messages, 'no native message was delivered')
  assert.equal(recordOf(host, receipt.delegation_id).status, 'failed')
  assert.equal(host.notifications.length, 1, 'the rejected resume adds no notification')
})

test('a cold old-member wake without a Lite continuation is blocked and reported, never authorized', async () => {
  const host = await loadedHost({ teams: true })
  const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'bound-worker' }, host.root)
  const child = host.activations[0].child
  host.settleActivation(0, failed('provider failed after retries'))
  await host.waitFor(() => recordOf(host, receipt.delegation_id).status === 'failed' && host.getTask('task-1').status === 'pending')
  assert.equal(host.notifications.length, 1)

  // The old execution/session is gone; a late native message wakes the member.
  host.emit('agent/disposed', { agent: child })
  await host.subagents.sendMessage(host.root, child.id, [{ type: 'text', text: 'continue the old work' }], { signal: host.signal })
  await host.waitFor(() => host.notifications.length === 2)
  assert.equal(host.visibleToolNames(child).includes('read'), false, 'the old wake gets no business tools')
  await assert.rejects(host.callToolBypassingMask('write', {}, child), error => error.code === 'TASK_AUTHORIZATION_LOST')
  assert.equal(host.sideEffects.businessCalls, 0)
  assert.equal(host.sideEffects.writes, 0)
  assert.equal(host.getTask('task-1').ownerId ?? null, null)
  assert.equal(host.getTask('task-1').status, 'pending')
  assert.equal(host.taskUpdates.filter(update => update.action === 'claim').length, 1, 'the cold wake received no task claim')
  const text = notificationText(host.notifications[1])
  assert.match(text, /Blocked old work/i)
  assert.match(text, /task-1/)
  assert.match(text, /not reclaimed/i)
})
