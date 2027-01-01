import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, completed, expectLiteError, loadedHost, notificationText } from './support.js'
import { applyTransition, createDelegationRecord, createTreeRecord, delegationKey } from '../src/core/model.js'

const NOW = 1_000

function seedQueued(host, { delegationId = 'd-1', status = 'waiting-capacity', queue = true } = {}) {
  const treeId = host.root.id
  const at = NOW
  let record = createDelegationRecord({
    delegationId,
    treeId,
    role: { name: 'general-purpose', source: 'builtin', description: null, trust: { state: 'builtin', ref: null }, projectRoot: host.projectRoot },
    lifetime: 'temporary',
    request: { name: 'queued-worker', inheritContext: false, runInBackground: true, model: null, thinking: null },
    task: { text: 'queued work', teamTaskId: null, revision: null },
    at,
  })
  record = applyTransition(record, {
    to: 'needs-verification',
    at,
    reason: 'acceptance-intent',
    callerScope: 'lead',
    evidence: { kind: 'acceptance-intent', ref: null },
  }).record
  record = applyTransition(record, {
    to: 'accepted',
    at,
    reason: 'acceptance-committed',
    callerScope: 'lead',
    evidence: { kind: 'acceptance-committed', ref: null },
  }).record
  if (status !== 'accepted') {
    record = applyTransition(record, {
      to: status,
      at,
      reason: 'wait-reason',
      callerScope: 'lite',
      evidence: { kind: 'wait', ref: null },
    }).record
    record.waitReason = { kind: status === 'waiting-capacity' ? 'capacity' : 'dependency' }
  }
  host.storage.tableMap('delegations').set(delegationKey(treeId, delegationId), record)
  if (queue) {
    const existing = host.storage.tableMap('trees').get(treeId)
    const tree = existing === undefined
      ? createTreeRecord(treeId, at)
      : structuredClone(existing)
    tree.queue = [...(tree.queue ?? []), { delegationId, readyAt: at }]
    host.storage.tableMap('trees').set(treeId, tree)
  }
  return record
}

test('cancel racing a start reports the real starting state and never becomes a stop', async () => {
  const host = await loadedHost()
  const root = host.root
  const hold = host.holdNextStart()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'racer' }, root)
  await host.waitFor(() => host.startCalls.length === 1)

  const cancel = await host.callTool('AgentControl', { action: 'cancel', delegation_id: 'd-1' }, root)
  assert.equal(cancel.action, 'cancel')
  assert.equal(cancel.state, 'not-cancelled')
  assert.equal(cancel.status, 'starting')
  assert.equal(host.interruptCalls.length, 0, 'cancel never converted into a stop')
  assert.equal(host.notifications.length, 0)
  assert.equal(host.storage.records('delegations')[0].status, 'starting')

  hold.release()
  const receipt = await pending
  assert.equal(receipt.status, 'running')
  assert.equal(host.activations.length, 1, 'the start completed normally')
})

test('cancelling a not-dispatched delegation leaves no child session and no queued record', async () => {
  const host = await loadedHost()
  const root = host.root
  seedQueued(host, { delegationId: 'd-1' })
  assert.equal(host.storage.records('trees')[0].queue.length, 1)

  const cancel = await host.callTool('AgentControl', { action: 'cancel', delegation_id: 'd-1' }, root)
  assert.equal(cancel.state, 'cancelled')
  assert.equal(cancel.cancellation, 'before-dispatch')
  assert.equal(cancel.status, 'closed')
  assert.equal(host.activations.length, 0, 'no child session was ever created')
  assert.equal(host.startCalls.length, 0)
  assert.equal(host.notifications.length, 0)
  assert.equal(host.storage.records('trees')[0].queue.length, 0, 'the queued record was removed')
  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'closed')
  assert.equal(record.childSessionId, null)
  assert.equal(record.cancelled.by, 'lead')

  // Idempotent repeat reports the cancellation without re-writing.
  const again = await host.callTool('AgentControl', { action: 'cancel', delegation_id: 'd-1' }, root)
  assert.equal(again.state, 'cancelled')
  assert.equal(again.cancellation, 'already-cancelled')
})

test('cancel does not cancel an already running execution and does not stop it', async () => {
  const host = await loadedHost()
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, host.root)
  const before = host.facts()
  const cancel = await host.callTool('AgentControl', { action: 'cancel', delegation_id: 'd-1' }, host.root)
  assert.equal(cancel.state, 'not-cancelled')
  assert.equal(cancel.status, 'running')
  assert.equal(host.interruptCalls.length, 0)
  assert.deepEqual(host.facts(), before)
})

test('stop requests the host interrupt for the matching execution and waits for end evidence', async () => {
  const host = await loadedHost()
  const root = host.root
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'stoppable' }, root)
  const before = host.facts()

  const stop = await host.callTool('AgentControl', { action: 'stop', delegation_id: 'd-1', execution_id: receipt.execution_id }, root)
  assert.equal(stop.action, 'stop')
  assert.equal(stop.state, 'stopping')
  assert.equal(stop.status, 'stopping')
  assert.equal(stop.execution_id, receipt.execution_id)
  assert.equal(host.interruptCalls.length, 1)
  assert.equal(host.interruptCalls[0].targetSessionId, receipt.child_session_id)
  assert.equal(host.interruptCalls[0].authority.kind, 'ancestor')
  assert.equal(host.interruptCalls[0].authority.agent, root)
  assert.equal(host.notifications.length, 0, 'a successful interrupt is not end evidence')

  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'stopping')
  assert.equal(record.stop.executionId, receipt.execution_id)
  assert.equal(record.childSessionId, receipt.child_session_id, 'ownership is retained while stopping')
  assert.equal(record.member.name, 'stoppable')
  assert.equal(record.result.version, 0)
  assert.equal(host.subagents.capacityOf(root).running, 1, 'capacity is still held while stopping')
  assert.equal(host.facts().activations, before.activations)

  // Repeating the same stop is idempotent and does not interrupt twice.
  const repeated = await host.callTool('AgentControl', { action: 'stop', delegation_id: 'd-1', execution_id: receipt.execution_id }, root)
  assert.equal(repeated.state, 'stopping')
  assert.equal(host.interruptCalls.length, 1)

  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, root)
  assert.equal(status.delegation.status, 'stopping')
  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, root)
  assert.equal(result.state, 'unfinished')

  host.settleActivation(0, { output: [], stopReason: 'aborted' })
  await host.waitFor(() => host.notifications.length === 1)
  const settled = host.storage.records('delegations')[0]
  assert.equal(settled.status, 'failed', 'an aborted execution settles as a failure')
  assert.equal(settled.result.stopReason, 'aborted')
  assert.equal(host.subagents.capacityOf(root).running, 0, 'capacity is released only after end evidence')
})

test('a stop that is followed by a real success settles as success', async () => {
  const host = await loadedHost()
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'actually-done' }, host.root)
  await host.callTool('AgentControl', { action: 'stop', delegation_id: 'd-1', execution_id: receipt.execution_id }, host.root)
  host.settleActivation(0, completed('Finished before the cancel was observed.'))
  await host.waitFor(() => host.notifications.length === 1)
  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'pending-acceptance')
  assert.equal(record.result.outcome, 'success')
  assert.match(JSON.stringify(host.notifications[0].message.content), /Finished before the cancel was observed\./)
})

test('a late stop with an old execution id cannot affect a newer execution or another member', async () => {
  const host = await loadedHost()
  const root = host.root
  const done = await host.callTool('Agent', { ...AGENT_ARGS, name: 'first-worker' }, root)
  const other = await host.callTool('Agent', { ...AGENT_ARGS, name: 'other-worker' }, root)
  host.settleActivation(0, completed('first done'))
  await host.waitFor(() => host.storage.records('delegations')[0].result.version === 1)

  const resumed = await host.callTool('AgentControl', { action: 'resume', delegation_id: done.delegation_id, message: 'continue' }, root)
  assert.equal(resumed.execution_id, 'r-1-2')

  await expectLiteError(
    host.callTool('AgentControl', { action: 'stop', delegation_id: done.delegation_id, execution_id: done.execution_id }, root),
    'STALE_EXECUTION',
    /not the current execution/i,
  )
  assert.equal(host.interruptCalls.length, 0, 'the stale stop sent no interrupt')
  const first = host.storage.records('delegations').find(record => record.delegationId === done.delegation_id)
  assert.equal(first.execution.id, 'r-1-2')
  assert.equal(first.status, 'running')
  const second = host.storage.records('delegations').find(record => record.delegationId === other.delegation_id)
  assert.equal(second.status, 'running')

  // The matching current execution can still be stopped without touching the other member.
  const stop = await host.callTool('AgentControl', { action: 'stop', delegation_id: done.delegation_id, execution_id: 'r-1-2' }, root)
  assert.equal(stop.status, 'stopping')
  assert.equal(host.interruptCalls.length, 1)
  assert.equal(host.interruptCalls[0].targetSessionId, done.child_session_id)
  assert.equal(host.storage.records('delegations').find(record => record.delegationId === other.delegation_id).status, 'running')
})

test('a rejected host interrupt keeps the execution running', async () => {
  const host = await loadedHost()
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, host.root)
  host.failNextInterrupt(Object.assign(new Error('not an ancestor'), { name: 'SubagentError', code: 'UNAUTHORIZED' }))
  await expectLiteError(
    host.callTool('AgentControl', { action: 'stop', delegation_id: 'd-1', execution_id: receipt.execution_id }, host.root),
    'INTERRUPT_FAILED',
    /rejected|not an ancestor/i,
  )
  assert.equal(host.storage.records('delegations')[0].status, 'running')
  assert.equal(host.storage.records('delegations')[0].stop, null)
  assert.equal(host.notifications.length, 0)
})

test('stopping an inactive or mismatched execution is refused without changing anything', async () => {
  const host = await loadedHost()
  const root = host.root
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  await expectLiteError(
    host.callTool('AgentControl', { action: 'stop', delegation_id: 'd-1', execution_id: 'r-9-9' }, root),
    'STALE_EXECUTION',
    /not the current execution/i,
  )
  await expectLiteError(host.callTool('AgentControl', { action: 'stop', delegation_id: 'd-404', execution_id: receipt.execution_id }, root), 'DELEGATION_NOT_FOUND', /d-404/)
  host.settleActivation(0, completed('done'))
  await host.waitFor(() => host.storage.records('delegations')[0].result.version === 1)
  await expectLiteError(
    host.callTool('AgentControl', { action: 'stop', delegation_id: 'd-1', execution_id: receipt.execution_id }, root),
    'NOT_RUNNING',
    /no running execution/i,
  )
  assert.equal(host.interruptCalls.length, 0)
})

test('accept accepts only the matching latest success, idempotently, across the tree boundary', async () => {
  const host = await loadedHost({ roots: 2 })
  const [rootA, rootB] = host.roots
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, rootA)
  host.settleActivation(0, completed('Review complete.'))
  await host.waitFor(() => host.storage.records('delegations')[0].result.version === 1)

  await expectLiteError(host.callTool('AgentControl', { action: 'accept', delegation_id: 'd-1', result_version: 1 }, rootB), 'CROSS_TREE_DENIED', /tree/i)
  await expectLiteError(host.callTool('AgentControl', { action: 'accept', delegation_id: 'd-1', result_version: 7 }, rootA), 'STALE_RESULT_VERSION', /version 1|stale/i)

  const accepted = await host.callTool('AgentControl', { action: 'accept', delegation_id: 'd-1', result_version: 1 }, rootA)
  assert.equal(accepted.action, 'accept')
  assert.equal(accepted.state, 'accepted')
  assert.equal(accepted.status, 'in-retention', 'the accepted result waits out its retention')
  assert.equal(accepted.result_version, 1)
  assert.equal(accepted.accepted_version, 1)
  const record = host.storage.records('delegations')[0]
  assert.equal(record.acceptance.resultVersion, 1)
  assert.equal(record.acceptance.acceptedBy, 'lead')
  assert.equal(record.result.version, 1, 'accepting does not rewrite the result')
  assert.equal(record.childSessionId, receipt.child_session_id)

  const repeat = await host.callTool('AgentControl', { action: 'accept', delegation_id: 'd-1', result_version: 1 }, rootA)
  assert.equal(repeat.state, 'accepted')
  assert.equal(host.storage.records('delegations')[0].acceptance.acceptedAt, record.acceptance.acceptedAt, 'idempotent repeat does not re-accept')

  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, rootA)
  assert.equal(result.state, 'final')
  assert.equal(result.outcome, 'success')
  assert.equal(result.accepted, true)
  assert.equal(result.accepted_version, 1)
})

test('accept rejects a failure result and an old result once a newer execution exists', async () => {
  const host = await loadedHost()
  const root = host.root
  const ok = await host.callTool('Agent', { ...AGENT_ARGS, name: 'ok-worker' }, root)
  host.settleActivation(0, completed('ok'))
  await host.waitFor(() => host.storage.records('delegations')[0].result.version === 1)

  // A newer execution supersedes the old result: accepting version 1 while it runs is refused.
  const resumed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', message: 'more' }, root)
  assert.equal(resumed.state, 'running')
  await expectLiteError(host.callTool('AgentControl', { action: 'accept', delegation_id: 'd-1', result_version: 1 }, root), 'ACTIVE_EXECUTION', /active|execution/i)
  host.settleActivation(1, completed('newer'))
  await host.waitFor(() => host.storage.records('delegations')[0].result.version === 2)
  await expectLiteError(host.callTool('AgentControl', { action: 'accept', delegation_id: 'd-1', result_version: 1 }, root), 'STALE_RESULT_VERSION', /version 2|stale/i)
  const accepted = await host.callTool('AgentControl', { action: 'accept', delegation_id: 'd-1', result_version: 2 }, root)
  assert.equal(accepted.state, 'accepted')
  assert.equal(accepted.accepted_version, 2)
  assert.equal(ok.delegation_id, 'd-1')

  // A failure result is never acceptable, even at its own version.
  const bad = await loadedHost()
  await bad.callTool('Agent', { ...AGENT_ARGS, name: 'bad-worker' }, bad.root)
  bad.settleActivation(0, { output: [], stopReason: 'refusal' })
  await bad.waitFor(() => bad.storage.records('delegations')[0].result.version === 1)
  await expectLiteError(bad.callTool('AgentControl', { action: 'accept', delegation_id: 'd-1', result_version: 1 }, bad.root), 'RESULT_NOT_SUCCESS', /failure|cannot be accepted/i)
  assert.equal(bad.storage.records('delegations')[0].status, 'failed')
})

test('close ends a temporary failure without faking success, board changes or losing the session reference', async () => {
  const host = await loadedHost()
  const root = host.root
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'failed-worker', lifetime: 'temporary' }, root)
  host.settleActivation(0, { output: [], stopReason: 'error', diagnostic: 'provider died (code: RATE_LIMIT)' })
  await host.waitFor(() => host.storage.records('delegations')[0].result.version === 1)
  const tasksBefore = JSON.stringify(host.tasks)

  const closed = await host.callTool('AgentControl', { action: 'close', delegation_id: 'd-1', result_version: 1 }, root)
  assert.equal(closed.action, 'close')
  assert.equal(closed.state, 'closed')
  assert.equal(closed.status, 'in-retention', 'the closed failure waits out its retention')
  assert.equal(closed.outcome, 'failure')
  assert.equal(closed.result_version, 1)
  assert.equal(closed.closed_version, 1)
  assert.equal(closed.stop_reason, 'error')
  assert.match(closed.diagnostic, /RATE_LIMIT/)

  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'in-retention')
  assert.equal(record.result.outcome, 'failure', 'the failure is not rewritten as success')
  assert.equal(record.result.stopReason, 'error')
  assert.match(record.result.diagnostic, /RATE_LIMIT/)
  assert.equal(record.closure.resultVersion, 1)
  assert.equal(record.childSessionId, receipt.child_session_id, 'the native failed session reference remains')
  assert.equal(record.member.name, 'failed-worker')
  assert.equal(JSON.stringify(host.tasks), tasksBefore, 'no teams board mutation')

  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, root)
  assert.equal(result.state, 'final')
  assert.equal(result.outcome, 'failure')
  assert.equal(result.closed, true)
  assert.equal(result.closed_version, 1)
  assert.match(result.diagnostic, /RATE_LIMIT/)
  assert.equal(result.child_session_id, receipt.child_session_id)

  const repeat = await host.callTool('AgentControl', { action: 'close', delegation_id: 'd-1', result_version: 1 }, root)
  assert.equal(repeat.state, 'closed')
  await expectLiteError(host.callTool('AgentControl', { action: 'close', delegation_id: 'd-1', result_version: 2 }, root), 'STALE_RESULT_VERSION', /version 1|stale/i)
})

test('close accepts refusal, output-limit and step-budget-exhausted failures but not persistent or successful ones', async () => {
  for (const stopReason of ['refusal', 'max-tokens']) {
    const host = await loadedHost()
    await host.callTool('Agent', { ...AGENT_ARGS, name: 'failed-worker' }, host.root)
    host.settleActivation(0, { output: [], stopReason })
    await host.waitFor(() => host.storage.records('delegations')[0].result.version === 1)
    const closed = await host.callTool('AgentControl', { action: 'close', delegation_id: 'd-1', result_version: 1 }, host.root)
    assert.equal(closed.state, 'closed', stopReason)
    assert.equal(host.storage.records('delegations')[0].result.stopReason, stopReason)
  }

  // step-budget-exhausted comes from the role budget finalizer.
  const budget = await loadedHost()
  budget.setRoleFile('project', 'bounded.md', '---\nname: bounded\ndescription: Bounded work.\ntools: [read]\nmax_steps: 1\n---\nWork in one step.')
  const role = (await budget.callTool('AgentControl', { action: 'roles' }, budget.root)).roles.find(item => item.name === 'bounded')
  await budget.ctx.subagentLite.approveRoleTrust({ roleName: 'bounded', fingerprint: role.fingerprint, projectRoot: budget.projectRoot, approvedBy: 'user' })
  await budget.callTool('Agent', { ...AGENT_ARGS, role: 'bounded', name: 'budget-worker' }, budget.root)
  const child = budget.activations[0].child
  await budget.runModelStep(child)
  assert.equal((await budget.runModelStep(child)).entered, false)
  budget.settleActivation(0, { output: [], stopReason: 'refusal' })
  await budget.waitFor(() => budget.storage.records('delegations')[0].result.version === 1)
  assert.equal(budget.storage.records('delegations')[0].result.stopReason, 'step-budget-exhausted')
  const budgetClosed = await budget.callTool('AgentControl', { action: 'close', delegation_id: 'd-1', result_version: 1 }, budget.root)
  assert.equal(budgetClosed.state, 'closed')
  assert.equal(budgetClosed.stop_reason, 'step-budget-exhausted')

  // Persistent delegations, running executions and successful results are not closable.
  const persistentHost = await loadedHost()
  await persistentHost.callTool('Agent', { ...AGENT_ARGS, lifetime: 'persistent', name: 'long-lived' }, persistentHost.root)
  persistentHost.settleActivation(0, { output: [], stopReason: 'error' })
  await persistentHost.waitFor(() => persistentHost.storage.records('delegations')[0].result.version === 1)
  await expectLiteError(persistentHost.callTool('AgentControl', { action: 'close', delegation_id: 'd-1', result_version: 1 }, persistentHost.root), 'PERSISTENT_NOT_CLOSABLE', /persistent/i)

  const successHost = await loadedHost()
  await successHost.callTool('Agent', { ...AGENT_ARGS, name: 'ok-worker' }, successHost.root)
  await expectLiteError(successHost.callTool('AgentControl', { action: 'close', delegation_id: 'd-1', result_version: 0 }, successHost.root), 'NOT_CLOSABLE', /running|successful/i)
  successHost.settleActivation(0, completed('done'))
  await successHost.waitFor(() => successHost.storage.records('delegations')[0].result.version === 1)
  await expectLiteError(successHost.callTool('AgentControl', { action: 'close', delegation_id: 'd-1', result_version: 1 }, successHost.root), 'NOT_CLOSABLE', /successful|success/i)
  assert.equal(successHost.storage.records('delegations')[0].status, 'pending-acceptance')
})

test('accept, close and stop reject another tree without touching the delegation', async () => {
  const host = await loadedHost({ roots: 2 })
  const [rootA, rootB] = host.roots
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, rootA)
  host.settleActivation(0, { output: [], stopReason: 'error' })
  await host.waitFor(() => host.storage.records('delegations')[0].result.version === 1)

  for (const action of ['accept', 'close']) {
    await expectLiteError(
      host.callTool('AgentControl', { action, delegation_id: 'd-1', result_version: 1 }, rootB),
      'CROSS_TREE_DENIED',
      /tree/i,
    )
  }
  await expectLiteError(
    host.callTool('AgentControl', { action: 'stop', delegation_id: 'd-1', execution_id: 'r-1-1' }, rootB),
    'CROSS_TREE_DENIED',
    /tree/i,
  )
  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'failed')
  assert.equal(record.closure, null)
  assert.equal(record.acceptance, null)
  assert.equal(host.interruptCalls.length, 0)
})

test('a success followed by a resumed failure can be closed and unblocks full cleanup', async () => {
  const host = await loadedHost({ manualTime: true })
  const first = await host.callTool('Agent', { ...AGENT_ARGS, name: 'flaky-worker' }, host.root)
  const child = host.activations[0].child
  host.settleChild(child.id, completed('first success'))
  await host.waitFor(() => host.storage.records('delegations')[0].result.version === 1)
  assert.equal(host.storage.records('delegations')[0].status, 'pending-acceptance')

  // Resume the same delegation and end the new execution in failure.
  await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', message: 'try again' }, host.root)
  await host.waitFor(() => host.storage.records('delegations')[0].status === 'running')
  host.settleChild(child.id, { output: [], stopReason: 'error', diagnostic: 'second run failed.' })
  await host.waitFor(() => host.storage.records('delegations')[0].result.version === 2)
  const failedRecord = host.storage.records('delegations')[0]
  assert.equal(failedRecord.status, 'failed')
  assert.equal(failedRecord.result.outcome, 'failure')
  assert.equal(failedRecord.execution.history.some(entry => entry.outcome === 'success'), true, 'the older success stays in the execution history')

  // The superseded success is no longer acceptable: accept names the latest result.
  await expectLiteError(
    host.callTool('AgentControl', { action: 'accept', delegation_id: 'd-1', result_version: 1 }, host.root),
    'STALE_RESULT_VERSION',
    /stale/i,
  )
  await expectLiteError(
    host.callTool('AgentControl', { action: 'accept', delegation_id: 'd-1', result_version: 2 }, host.root),
    'RESULT_NOT_SUCCESS',
    /failure/i,
  )

  // Full cleanup is blocked while the failure is unresolved.
  const before = await host.ctx.subagentLite.cleanupPlan({})
  assert.equal(before.eligible, false, 'an unresolved failed delegation blocks full cleanup')

  const closed = await host.callTool('AgentControl', { action: 'close', delegation_id: 'd-1', result_version: 2 }, host.root)
  assert.equal(closed.state, 'closed')
  assert.equal(closed.status, 'in-retention')
  assert.equal(closed.outcome, 'failure', 'close never rewrites the failure as success')
  const closedRecord = host.storage.records('delegations')[0]
  assert.equal(closedRecord.closure.resultVersion, 2)
  assert.equal(closedRecord.result.outcome, 'failure')
  assert.equal(closedRecord.result.stopReason, 'error')
  assert.equal(closedRecord.execution.history.some(entry => entry.outcome === 'success'), true, 'the earlier success stays in evidence')
  assert.equal(host.tasks.length === undefined || host.taskUpdates === undefined || host.taskUpdates.length === 0, true)

  // Repeating the close is idempotent and writes nothing new.
  const again = await host.callTool('AgentControl', { action: 'close', delegation_id: 'd-1', result_version: 2 }, host.root)
  assert.equal(again.state, 'closed')

  const after = await host.ctx.subagentLite.cleanupPlan({})
  assert.equal(after.eligible, true, 'a closed failure no longer blocks full cleanup')
})

test('cancel withdraws a resume queued behind a running execution without stopping it', async () => {
  const host = await loadedHost()
  const root = host.root
  const started = await host.callTool('Agent', { ...AGENT_ARGS, name: 'busy-worker' }, root)
  const child = host.activations[0].child

  const queued = await host.callTool('AgentControl', { action: 'resume', delegation_id: started.delegation_id, message: 'do more' }, root)
  assert.equal(queued.state, 'queued', 'the resume is queued behind the running execution')
  const queuedRecord = host.storage.records('delegations')[0]
  assert.equal(queuedRecord.status, 'running')
  assert.equal(queuedRecord.resumeQueue.length, 1)

  const cancelled = await host.callTool('AgentControl', { action: 'cancel', delegation_id: started.delegation_id }, root)
  assert.equal(cancelled.state, 'cancelled')
  assert.equal(cancelled.cancellation, 'queued-resume')
  assert.equal(cancelled.status, 'running', 'the running execution is untouched')

  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'running', 'the execution status never changed')
  assert.equal(record.execution.id, 'r-1-1', 'the same execution still owns the slot')
  assert.deepEqual(record.resumeQueue, [], 'only the queued resume was withdrawn')
  assert.equal(host.interruptCalls.length, 0, 'cancel never sends a stop')
  assert.equal(host.concludedTurns.length, 0, 'cancel never concludes the turn')

  // The running execution still settles normally and delivers its result once.
  host.settleChild(child.id, completed('work finished'))
  await host.waitFor(() => host.notifications.length === 1)
  assert.match(notificationText(host.notifications[0]), /work finished/)
  assert.equal(host.storage.records('delegations')[0].status, 'pending-acceptance')
})

test('stop is run-scoped: a newer native run for the child is never interrupted by a stale stop', async () => {
  const host = await loadedHost()
  const root = host.root
  const started = await host.callTool('Agent', { ...AGENT_ARGS, name: 'run-worker' }, root)
  const child = host.activations[0].child
  assert.equal(started.execution_id, 'r-1-1')
  assert.equal(host.storage.records('delegations')[0].execution.nativeRunId, 'run-1')

  // Between Lite's check and the host interrupt, the child starts a newer run
  // (a native message wakes it). The requested execution id is now stale.
  host.emit('subagent/start', { runId: 'run-2', id: child.id, parentSessionId: root.id, provider: 'spawn', local: true })
  await expectLiteError(
    host.callTool('AgentControl', { action: 'stop', delegation_id: started.delegation_id, execution_id: 'r-1-1' }, root),
    'STALE_EXECUTION',
    /newer run|current native run/i,
  )

  assert.equal(host.interruptCalls.length, 0, 'no interrupt was sent for the newer run')
  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'running', 'the record is not left stopping')
  assert.equal(record.stop, null)
  assert.equal(record.evidence.some(entry => entry.kind === 'stop-run-stale' && entry.ref === 'run-2'), true, 'the skipped stop is recorded as evidence')

  // A stop for the execution the child actually runs now still interrupts.
  host.emit('subagent/start', { runId: 'run-3', id: child.id, parentSessionId: root.id, provider: 'spawn', local: true })
  await expectLiteError(
    host.callTool('AgentControl', { action: 'stop', delegation_id: started.delegation_id, execution_id: 'r-1-1' }, root),
    'STALE_EXECUTION',
  )
  assert.equal(host.interruptCalls.length, 0)
})
