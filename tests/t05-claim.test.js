import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, completed, expectLiteError, loadedHost, notificationText } from './support.js'

const TASK_ARGS = {
  role: 'general-purpose',
  lifetime: 'temporary',
  task: 'Work on the shared task.',
  task_id: 'task-1',
}

function recordOf(host, delegationId) {
  return host.storage.records('delegations').find(record => record.delegationId === delegationId)
}

async function expectDenied(action, code, pattern) {
  await assert.rejects(action, (error) => {
    assert.equal(error.code, code)
    if (pattern !== undefined) assert.match(error.message, pattern)
    return true
  })
}

test('an ordinary consultation never requires the Teams board', async () => {
  const host = await loadedHost()
  const receipt = await host.callTool('Agent', AGENT_ARGS, host.root)
  assert.equal(receipt.status, 'running')
  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.task.teamTaskId, null)
  assert.equal(record.taskClaim, null)
  assert.equal(host.storage.records('delegations').length, 1)
  const child = host.activations[0].child
  assert.equal(host.visibleToolNames(child).includes('team_task_update'), false)
  assert.equal((await host.callTool('read', {}, child)).ok, true)
})

test('creating or editing a task never dispatches work, even with a role name in it', async () => {
  const host = await loadedHost({ teams: true })
  host.addTask({ id: 'task-2', subject: 'code-reviewer should review this', description: 'general-purpose' })
  host.updateTask('task-2', { subject: 'code-reviewer should review this (edited)' })
  host.updateTask('task-2', { status: 'pending' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.activations.length, 0, 'no child was created from the board alone')
  assert.equal(host.storage.records('delegations').length, 0)
  assert.equal(host.notifications.length, 0)
})

test('the member claims its task natively before any business work and the snapshot follows the claim', async () => {
  const host = await loadedHost({ teams: true })
  host.setSkill('x', { content: 'X skill content' })
  const hold = host.holdNextTaskUpdate()
  const pending = host.callTool('Agent', { ...TASK_ARGS, name: 'task-worker' }, host.root)
  await host.waitFor(() => host.activations.length === 1)
  const child = host.activations[0].child

  // The child exists but its claim has not happened yet.
  assert.equal(host.getTask('task-1').ownerId ?? null, null)
  assert.equal(host.visibleToolNames(child).includes('team_task_update'), false, 'board updates stay hidden until the claim is confirmed')
  await expectDenied(host.callTool('read', {}, child), 'TASK_CLAIM_PENDING', /claim|task-1/i)
  await expectDenied(host.callTool('skill', { name: 'x' }, child), 'TASK_CLAIM_PENDING', /claim/i)
  assert.equal(host.sideEffects.businessCalls, 0, 'no business tool ran before the claim')
  const starting = recordOf(host, 'd-1')
  assert.equal(starting.status, 'starting', 'the attempt is persisted before the host call, but not yet running')
  assert.equal(starting.task.revision, 1, 'the task snapshot is not refreshed before the claim is confirmed')

  hold.release()
  const receipt = await pending
  assert.equal(receipt.status, 'running')
  assert.equal(receipt.task_id, 'task-1')
  assert.equal(receipt.task_revision, 2, 'the receipt carries the claimed revision')
  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.task.revision, 2, 'the persisted snapshot follows the native claim revision')
  assert.equal(record.task.status, 'in_progress')
  assert.equal(record.task.ownerId, receipt.child_session_id)
  assert.equal(record.taskClaim.state, 'claimed')
  assert.equal(record.taskClaim.persistence, 'confirmed')
  const task = host.getTask('task-1')
  assert.equal(task.ownerId, receipt.child_session_id, 'the child is the owner under its own identity')
  assert.equal(task.status, 'in_progress')
  assert.equal(host.taskUpdates.filter(update => update.action === 'claim').length, 1, 'exactly one native claim was attempted')
  assert.equal(host.visibleToolNames(child).includes('team_task_update'), true, 'the bound member may operate its own task')
  assert.equal((await host.callTool('read', {}, child)).ok, true, 'business work starts only after the claim is confirmed')
  assert.equal(host.sideEffects.businessCalls, 1)
})

test('a claim conflict blocks business side effects, records the native code, ends the execution and reports once', async () => {
  const host = await loadedHost({ teams: true })
  const hold = host.holdNextTaskUpdate()
  const pending = host.callTool('Agent', { ...TASK_ARGS, name: 'task-worker' }, host.root)
  await host.waitFor(() => host.activations.length === 1)
  const child = host.activations[0].child
  const other = host.addSubagent({ parent: host.root, name: 'other-worker' })
  // Another actor claims the task while the native claim is in flight.
  host.claimTask('task-1', other)
  hold.release()
  const receipt = await pending

  assert.equal(receipt.status, 'failed')
  assert.equal(receipt.error_code, 'TEAM_TASK_STALE_REVISION', 'the native CAS error code is reported')
  assert.match(receipt.message, /claim/i)
  assert.equal(host.notifications.length, 0, 'the direct tool receipt is the one report')
  assert.equal(host.interruptCalls.length, 1, 'the idle execution was asked to stop safely')
  assert.equal(host.interruptCalls[0].targetSessionId, child.id)
  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.status, 'failed')
  assert.equal(record.result.outcome, 'failure')
  assert.equal(record.result.stopReason, 'TEAM_TASK_STALE_REVISION')
  assert.equal(record.result.failureKind, 'task-claim-failed')
  assert.equal(record.taskClaim.state, 'failed')
  assert.equal(record.taskClaim.code, 'TEAM_TASK_STALE_REVISION')
  assert.equal(record.taskClaim.observed.ownerId, other.id)
  assert.equal(record.task.revision, 1, 'the accepted snapshot is kept for audit')

  // The failed claim is never retried blindly against the changed revision.
  assert.equal(host.taskUpdates.filter(update => update.action === 'claim').length, 1)
  assert.equal(host.getTask('task-1').ownerId, other.id, 'the other owner is untouched')
  assert.equal(host.getTask('task-1').revision, 2)

  // Business tools stay blocked for this execution: zero workspace side effects.
  await expectDenied(host.callTool('read', {}, child), 'TASK_CLAIM_FAILED', /claim|TEAM_TASK_STALE_REVISION/i)
  await expectDenied(host.callToolBypassingMask('write', {}, child), 'TASK_CLAIM_FAILED', /claim/i)
  assert.equal(host.sideEffects.businessCalls, 0)
  assert.equal(host.sideEffects.writes, 0)

  // The late end evidence of the ended execution changes nothing.
  host.settleActivation(0, { output: [], stopReason: 'aborted' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(recordOf(host, receipt.delegation_id).result.version, 1)
  assert.equal(host.notifications.length, 0)
})

test('a queued task-bound claim conflict notifies the Lead exactly once', async () => {
  const host = await loadedHost({ teams: true, capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const queued = await host.callTool('Agent', { ...TASK_ARGS, name: 'task-worker' }, root)
  assert.equal(queued.status, 'waiting-capacity')

  const hold = host.holdNextTaskUpdate()
  host.settleActivation(0, { output: [], stopReason: 'completed' })
  await host.waitFor(() => host.activations.length === 2)
  assert.equal(host.activations[1].child.session.header.parentSession, root.id)
  const other = host.addSubagent({ parent: root, name: 'other-worker' })
  host.claimTask('task-1', other)
  hold.release()

  await host.waitFor(() => recordOf(host, queued.delegation_id).status === 'failed')
  const record = recordOf(host, queued.delegation_id)
  assert.equal(record.status, 'failed')
  assert.equal(record.result.stopReason, 'TEAM_TASK_STALE_REVISION')
  assert.equal(record.result.notification, 'received', 'the Lead notification is the single failure report')
  assert.equal(record.result.failureKind, 'task-claim-failed')
  await host.waitFor(() => host.notifications.length === 2)
  const text = notificationText(host.notifications.at(-1))
  assert.match(text, /d-2/)
  assert.match(text, /claim/i)
  assert.match(text, /TEAM_TASK_STALE_REVISION/)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.notifications.length, 2, 'one holder result and one claim-failure report')
})

test('a claim whose write outcome is unconfirmed is confirmed by re-reading the task', async () => {
  const host = await loadedHost({ teams: true })
  host.failNextTaskUpdate({ mode: 'unknown' })
  const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'task-worker' }, host.root)
  assert.equal(receipt.status, 'running')
  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.taskClaim.state, 'claimed')
  assert.equal(record.taskClaim.persistence, 'unconfirmed')
  assert.equal(record.task.revision, 2)
  assert.equal(host.getTask('task-1').ownerId, receipt.child_session_id)
  assert.equal(host.notifications.length, 0, 'the visible claim is confirmed by reading, not reported as a failure')
  const child = host.activations[0].child
  assert.equal((await host.callTool('read', {}, child)).ok, true)
})

test('a claim write unknown plus a failed follow-up read is reconciled without retrying the claim', async () => {
  const host = await loadedHost({ teams: true })
  host.failNextTaskUpdate({ mode: 'unknown' })
  // Arm the read fault inside the native update, so the claim pre-check and
  // the later reconciliation read can succeed while only the immediate
  // follow-up re-read of the uncertain claim fails.
  host.beforeNextTaskUpdate(() => {
    host.failNextTaskRead({ code: 'TEAM_STATE_CORRUPT' })
  })
  const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'task-worker' }, host.root)

  assert.equal(receipt.status, 'failed')
  assert.equal(receipt.error_code, 'TEAM_TASK_PERSISTENCE_UNCONFIRMED')
  assert.equal(receipt.task_claim.state, 'unverified')
  assert.equal(receipt.task_claim.uncertain, true)
  assert.equal(receipt.task_returns.length, 1)
  assert.equal(receipt.task_returns[0].taskId, 'task-1')
  assert.equal(receipt.task_returns[0].outcome, 'returned')

  const task = host.getTask('task-1')
  assert.equal(task.status, 'pending', 'ownership acquired by the unknown claim was returned safely')
  assert.equal(task.ownerId ?? null, null)
  assert.equal(task.revision, 3)
  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.taskClaim.state, 'unverified')
  assert.equal(record.taskClaim.uncertain, true)
  assert.equal(record.taskClaim.returnPending, false)
  assert.equal(record.taskReturns.length, 1)
  assert.equal(record.taskReturns[0].outcome, 'returned')
  assert.equal(record.result.failureKind, 'task-claim-failed')
  assert.equal(host.taskUpdates.filter(update => update.action === 'claim').length, 1, 'the claim is never retried blindly')
  assert.equal(host.taskUpdates.filter(update => update.action === 'release' && update.ok).length, 1, 'the safe return released the task')
  assert.equal(host.interruptCalls.length, 1, 'the idle execution was asked to stop')
  assert.equal(host.notifications.length, 0, 'the direct receipt is the one report')
  const child = host.activations[0].child
  await expectDenied(host.callTool('read', {}, child), 'TASK_CLAIM_FAILED', /claim|TEAM_TASK_PERSISTENCE_UNCONFIRMED/i)
  assert.equal(host.sideEffects.businessCalls, 0)

  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: receipt.delegation_id }, host.root)
  assert.equal(result.state, 'final')
  assert.equal(result.task_claim.state, 'unverified')
  assert.equal(result.task_returns.length, 1)
  assert.equal(result.task_returns[0].outcome, 'returned')
})

test('a task changed before the native claim read is not claimed over', async () => {
  const host = await loadedHost({ teams: true })
  // Claim reads the current task right before updateTask; the hook mutates it first.
  host.beforeNextTaskUpdate(() => {
    host.updateTask('task-1', { ownerId: 'other-session', status: 'in_progress' })
  })
  const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'task-worker' }, host.root)
  assert.equal(receipt.status, 'failed')
  assert.equal(receipt.error_code, 'TEAM_TASK_STALE_REVISION')
  assert.equal(host.getTask('task-1').ownerId, 'other-session')
  assert.equal(host.taskUpdates.filter(update => update.action === 'claim' && update.ok).length, 0, 'no successful claim was written')
})

test('an unverified claim return stays pending until a later T07 trigger can re-read and return it', async () => {
  const host = await loadedHost({ teams: true })
  host.failNextTaskUpdate({ mode: 'unknown' })
  host.beforeNextTaskUpdate(() => {
    // The claim follow-up read and the first reconciliation task read both fail.
    host.failNextTaskRead({ code: 'TEAM_STATE_CORRUPT', times: 2 })
  })
  const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'task-worker' }, host.root)
  assert.equal(receipt.status, 'failed')
  assert.equal(receipt.task_claim.state, 'unverified')
  assert.equal(receipt.task_returns.length, 1)
  assert.equal(receipt.task_returns[0].outcome, 'unverified')
  const firstRecord = recordOf(host, receipt.delegation_id)
  assert.equal(firstRecord.taskClaim.returnPending, true)
  assert.equal(host.getTask('task-1').status, 'in_progress', 'the unverified ownership is not force-written')
  assert.equal(host.getTask('task-1').ownerId, receipt.child_session_id)
  assert.equal(host.taskUpdates.filter(update => update.action === 'claim').length, 1)

  const report = await host.ctx.subagentLiteService.triggerTerminalFailure({
    treeId: host.root.id,
    memberSessionId: receipt.child_session_id,
    runId: host.activations[0].runId,
    failureKind: 'watchdog-stop-confirmed',
    stopReason: 'watchdog-stop-confirmed',
    source: 'watchdog',
  })
  assert.equal(report.triggered, true)
  assert.equal(report.report.items.some(item => item.outcome === 'returned'), true)
  const task = host.getTask('task-1')
  assert.equal(task.status, 'pending', 'the retry returned the orphaned ownership once the board was readable')
  assert.equal(task.ownerId ?? null, null)
  assert.equal(task.revision, 3)
  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.taskClaim.returnPending, false)
  assert.equal(record.taskReturns.at(-1).outcome, 'returned')
  assert.equal(host.taskUpdates.filter(update => update.action === 'claim').length, 1, 'the retry never claims again')
  assert.equal(host.taskUpdates.filter(update => update.action === 'release' && update.ok).length, 1)
  await host.waitFor(() => host.notifications.length === 1)
  assert.match(notificationText(host.notifications[0]), /task-1: returned/)
})

test('task_id only locates a task on this tree board, and task text is supplementary', async () => {
  const host = await loadedHost({ teams: true, roots: 2 })
  const [first, second] = host.roots
  host.addTask({ id: 'task-9', subject: 'second tree task' }, { root: second })
  await expectLiteError(
    host.callTool('Agent', { ...TASK_ARGS, task_id: 'task-1' }, second),
    'TASK_NOT_FOUND',
    /task-1/,
  )
  assert.equal(host.storage.records('delegations').length, 0)
  assert.equal(host.activations.length, 0)

  const receipt = await host.callTool('Agent', { ...TASK_ARGS, task_id: 'task-9', task: 'Tree two detailed work.' }, second)
  assert.equal(receipt.status, 'running')
  const prompt = host.startCalls[0].prompt.map(block => block.text).join('\n')
  assert.match(prompt, /Tree two detailed work\./, 'task text is carried as a supplement')
  assert.match(prompt, /task-9/, 'the task id comes from the native board, not from the text')
  assert.equal(host.getTask('task-1', { root: first }).status, 'pending', 'the other tree board is untouched')
  assert.equal(host.getTask('task-9', { root: second }).ownerId, receipt.child_session_id)
})

test('a claimed task snapshot lets a later continuation revalidate instead of freezing on a false change', async () => {
  const host = await loadedHost({ teams: true })
  const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'task-worker' }, host.root)
  assert.equal(recordOf(host, receipt.delegation_id).task.revision, 2)
  host.settleActivation(0, completed('first pass done, task still open'))
  await host.waitFor(() => recordOf(host, receipt.delegation_id).status === 'pending-acceptance' && host.notifications.length === 1)

  const resumed = await host.callTool('AgentControl', {
    action: 'resume',
    delegation_id: receipt.delegation_id,
    message: 'continue the open task',
  }, host.root)
  assert.equal(resumed.state, 'running')
  assert.equal(resumed.status, 'running')
  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.status, 'running')
  assert.equal(record.frozen, null)
  assert.equal(record.task.revision, 2, 'the refreshed claim revision is the comparison baseline')
  assert.equal(record.task.ownerId, record.childSessionId)
  const child = host.activations[0].child
  assert.equal((await host.callTool('read', {}, child)).ok, true, 'the resumed execution still owns its task')
  assert.equal(host.getTask('task-1').ownerId, receipt.child_session_id, 'resuming never claims the task back')
})
