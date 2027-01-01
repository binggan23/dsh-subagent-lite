import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, completed, loadedHost, notificationText, restart } from './support.js'

function recordOf(host, delegationId) {
  return host.storage.records('delegations').find(record => record.delegationId === delegationId)
}

async function runLeadSteps(host, count) {
  for (let index = 0; index < count; index++) {
    host.leadStep()
    await new Promise(resolve => setImmediate(resolve))
  }
}

async function startResult(host, { lifetime = 'temporary', name = 'worker' } = {}) {
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, lifetime, name }, host.root)
  const child = host.activations.at(-1).child
  host.settleChild(child.id, completed('work done'))
  await host.waitFor(() => recordOf(host, receipt.delegation_id).status === 'pending-acceptance')
  return receipt
}

test('the default retention needs 50 Lead steps after the result was returned', async () => {
  const host = await loadedHost({ manualTime: true })
  const receipt = await startResult(host)
  // 12 Lead steps: accepted now, but the retention has not elapsed.
  await runLeadSteps(host, 12)
  const accepted = await host.callTool('AgentControl', { action: 'accept', delegation_id: receipt.delegation_id, result_version: 1 }, host.root)
  assert.equal(accepted.state, 'accepted')
  assert.equal(accepted.status, 'in-retention', 'a temporary accepted result waits in retention')
  let record = recordOf(host, 'd-1')
  assert.equal(record.retention.minLeadSteps, 50, 'the threshold effective at return time is captured')
  assert.equal(record.retention.baseLeadStep, 0)
  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, host.root)
  assert.equal(status.delegation.retention.state, 'pending')
  assert.equal(status.delegation.retention.remaining_lead_steps, 38, '12 of the 50 Lead steps already elapsed')

  // Steps 13..49 still keep it visible.
  await runLeadSteps(host, 37)
  record = recordOf(host, 'd-1')
  assert.equal(record.status, 'in-retention', 'retention pending keeps the record active')
  assert.equal((await host.callTool('AgentControl', { action: 'status' }, host.root)).total, 1)

  // Step 50: both conditions hold, so it is logically reclaimed.
  await runLeadSteps(host, 1)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'reclaimed')
  record = recordOf(host, 'd-1')
  assert.equal(record.status, 'reclaimed')
  assert.equal(record.retention.reclaimedAt > 0, true)
  assert.equal(record.childSessionId, receipt.child_session_id, 'the native session reference is kept')
  assert.equal(record.result.version, 1, 'the result is not rewritten')
  assert.equal(record.acceptance.resultVersion, 1, 'the acceptance evidence is kept')

  const list = await host.callTool('AgentControl', { action: 'status' }, host.root)
  assert.equal(list.total, 0, 'a reclaimed delegation leaves the active view')
  assert.equal(list.reclaimed_total, 1)
  const single = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, host.root)
  assert.equal(single.delegation.status, 'reclaimed')
  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, host.root)
  assert.equal(result.state, 'final')
  assert.equal(result.outcome, 'success')
  assert.equal(result.child_session_id, receipt.child_session_id, 'history stays addressable')
})

test('without acceptance the retention never reclaims, even after 50 or 500 Lead steps', async () => {
  const host = await loadedHost({ manualTime: true })
  await startResult(host)
  await runLeadSteps(host, 60)
  assert.equal(recordOf(host, 'd-1').status, 'pending-acceptance', 'retention alone is not acceptance')
  await runLeadSteps(host, 440)
  assert.equal(recordOf(host, 'd-1').status, 'pending-acceptance')
  assert.equal((await host.callTool('AgentControl', { action: 'status' }, host.root)).total, 1)
})

test('a threshold of 0 still requires an explicit accept or close', async () => {
  const host = await loadedHost({ manualTime: true })
  const settings = await host.ctx.subagentLite.updateSettings({ retention_min_lead_steps: 0 })
  assert.equal(settings.retention_min_lead_steps, 0)
  const receipt = await startResult(host)
  assert.equal(recordOf(host, 'd-1').retention.minLeadSteps, 0)
  await runLeadSteps(host, 5)
  assert.equal(recordOf(host, 'd-1').status, 'pending-acceptance', '0 Lead steps does not accept the result for the Lead')
  const accepted = await host.callTool('AgentControl', { action: 'accept', delegation_id: receipt.delegation_id, result_version: 1 }, host.root)
  assert.equal(accepted.status, 'reclaimed', 'review plus an elapsed retention reclaims immediately')
  assert.equal(recordOf(host, 'd-1').status, 'reclaimed')
})

test('a settings change is not retroactive for a result already returned', async () => {
  const host = await loadedHost({ manualTime: true })
  await startResult(host)
  assert.equal(recordOf(host, 'd-1').retention.minLeadSteps, 50)
  await host.ctx.subagentLite.updateSettings({ retention_min_lead_steps: 5 })
  assert.equal(recordOf(host, 'd-1').retention.minLeadSteps, 50, 'the captured threshold is unchanged')
  await host.callTool('AgentControl', { action: 'accept', delegation_id: 'd-1', result_version: 1 }, host.root)
  await runLeadSteps(host, 10)
  assert.equal(recordOf(host, 'd-1').status, 'in-retention', 'the shorter new threshold does not apply retroactively')
  await runLeadSteps(host, 40)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'reclaimed')

  // A result returned after the change uses the new threshold.
  const second = await loadedHost({ manualTime: true })
  await second.ctx.subagentLite.updateSettings({ retention_min_lead_steps: 5 })
  const receipt = await startResult(second, { name: 'second-worker' })
  assert.equal(recordOf(second, 'd-1').retention.minLeadSteps, 5)
  await second.callTool('AgentControl', { action: 'accept', delegation_id: receipt.delegation_id, result_version: 1 }, second.root)
  await runLeadSteps(second, 5)
  await second.waitFor(() => recordOf(second, 'd-1').status === 'reclaimed')
})

test('a new result resets the count and needs a fresh acceptance', async () => {
  const host = await loadedHost({ manualTime: true })
  const receipt = await startResult(host)
  await host.callTool('AgentControl', { action: 'accept', delegation_id: receipt.delegation_id, result_version: 1 }, host.root)
  await runLeadSteps(host, 20)
  assert.equal(recordOf(host, 'd-1').status, 'in-retention')

  // More work: a new execution and a new result version.
  await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', message: 'one more round' }, host.root)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'running')
  const child = host.activations.at(-1).child
  host.settleChild(child.id, completed('second result'))
  await host.waitFor(() => recordOf(host, 'd-1').result.version === 2)
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'pending-acceptance', 'the old acceptance cannot accept the newer result')
  assert.equal(record.retention.baseLeadStep, 20, 'the count restarts from the new result')
  assert.equal(record.retention.minLeadSteps, 50)
  await host.waitFor(() => host.storage.records('delegations')[0].status === 'pending-acceptance')
  await runLeadSteps(host, 60)
  assert.equal(recordOf(host, 'd-1').status, 'pending-acceptance', 'a new result needs a new acceptance')
  const accepted = await host.callTool('AgentControl', { action: 'accept', delegation_id: 'd-1', result_version: 2 }, host.root)
  assert.equal(accepted.status, 'reclaimed', 'review plus the elapsed retention reclaims')
})

test('the close path also starts retention and reclaims without faking success', async () => {
  const host = await loadedHost({ manualTime: true })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'failed-worker' }, host.root)
  host.settleActivation(0, { output: [], stopReason: 'error', diagnostic: 'provider died' })
  await host.waitFor(() => recordOf(host, 'd-1').result.version === 1)
  await runLeadSteps(host, 50)
  assert.equal(recordOf(host, 'd-1').status, 'failed', 'steps alone never close or reclaim a failure')
  const closed = await host.callTool('AgentControl', { action: 'close', delegation_id: 'd-1', result_version: 1 }, host.root)
  assert.equal(closed.state, 'closed')
  assert.equal(closed.status, 'reclaimed')
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'reclaimed')
  assert.equal(record.result.outcome, 'failure', 'the real failure is preserved')
  assert.match(record.result.diagnostic, /provider died/)
  assert.equal(record.closure.childSessionId, record.childSessionId, 'the failed session reference is kept')
})

test('the Lead step counter and the retention baseline survive a restart', async () => {
  const host = await loadedHost({ manualTime: true })
  const receipt = await startResult(host)
  await runLeadSteps(host, 30)
  assert.equal(host.storage.records('counters')[0].leadSteps, 30)
  await restart(host)
  assert.equal(host.storage.records('counters')[0].leadSteps, 30, 'the counter is durable')
  await host.callTool('AgentControl', { action: 'accept', delegation_id: receipt.delegation_id, result_version: 1 }, host.root)
  await runLeadSteps(host, 19)
  assert.equal(recordOf(host, 'd-1').status, 'in-retention', 'the restored baseline is not restart-doubled')
  await runLeadSteps(host, 1)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'reclaimed')
})

test('a persistent agent occupies no slot and stays resumable after acceptance', async () => {
  const host = await loadedHost({ manualTime: true, capacityLimit: 1 })
  const receipt = await startResult(host, { lifetime: 'persistent', name: 'keeper' })
  assert.equal(host.subagents.capacityOf(host.root).running, 0, 'a settled execution holds no capacity')
  await host.callTool('AgentControl', { action: 'accept', delegation_id: receipt.delegation_id, result_version: 1 }, host.root)
  await runLeadSteps(host, 80)
  assert.equal(recordOf(host, 'd-1').status, 'accepted-result', 'a persistent agent is never auto-reclaimed')
  // The slot is free for new work and the persistent agent can be resumed.
  const second = await host.callTool('Agent', { ...AGENT_ARGS, name: 'other-worker' }, host.root)
  assert.equal(second.status, 'running')
  const resumed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', message: 'next round' }, host.root)
  assert.equal(resumed.status, 'waiting-capacity', 'the resume queues instead of dropping the work')
  assert.equal(resumed.delegation_id, 'd-1')
})

test('a handoff is not a result and never starts retention', async () => {
  const host = await loadedHost({ manualTime: true })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'questioning-worker' }, host.root)
  const child = host.activations[0].child
  const handoff = await host.callTool('AgentControl', { action: 'handoff', question: 'A or B?' }, child)
  assert.equal(handoff.state, 'waiting-lead')
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => recordOf(host, 'd-1').execution.endedAt !== null)
  await runLeadSteps(host, 120)
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'waiting-lead', 'a handoff waits for the Lead and is never reclaimed')
  assert.equal(record.retention.resultReturnedAt, null)
  assert.equal(record.result.version, 0)
  assert.equal(record.retention.reclaimedAt ?? null, null)
})

test('a reclaimed delegation keeps its native history and failure evidence addressable', async () => {
  const host = await loadedHost({ manualTime: true })
  await host.ctx.subagentLite.updateSettings({ retention_min_lead_steps: 0 })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'failed-worker' }, host.root)
  host.settleActivation(0, { output: [], stopReason: 'error', diagnostic: 'provider exploded' })
  await host.waitFor(() => recordOf(host, 'd-1').result.version === 1)
  const childSessionId = recordOf(host, 'd-1').childSessionId
  const closed = await host.callTool('AgentControl', { action: 'close', delegation_id: 'd-1', result_version: 1 }, host.root)
  assert.equal(closed.status, 'reclaimed')

  // The native child session is not deleted or hidden by Lite.
  const child = host.agents.get(childSessionId)
  assert.notEqual(child, undefined, 'the native child session still exists')
  const record = recordOf(host, 'd-1')
  assert.equal(record.childSessionId, childSessionId)
  assert.equal(host.executedTools.some(tool => tool.agentId === childSessionId), false)
  assert.equal(record.taskReturns.length, 0)

  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, host.root)
  assert.equal(result.state, 'final')
  assert.equal(result.outcome, 'failure')
  assert.match(result.diagnostic, /provider exploded/)
  assert.equal(result.closed, true)
  assert.equal(result.child_session_id, childSessionId)
  assert.equal(result.retention.state, 'reclaimed')

  const list = await host.callTool('AgentControl', { action: 'status' }, host.root)
  assert.equal(list.total, 0)
  assert.equal(list.reclaimed_total, 1)
})

test('a reclaimed delegation cannot be resumed into the active view', async () => {
  const host = await loadedHost({ manualTime: true })
  await host.ctx.subagentLite.updateSettings({ retention_min_lead_steps: 0 })
  const receipt = await startResult(host)
  await host.callTool('AgentControl', { action: 'accept', delegation_id: receipt.delegation_id, result_version: 1 }, host.root)
  assert.equal(recordOf(host, 'd-1').status, 'reclaimed')
  await assert.rejects(
    host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', message: 'again' }, host.root),
    error => error.code === 'NOT_RESUMABLE' && /reclaimed/.test(error.message),
  )
  assert.equal(recordOf(host, 'd-1').status, 'reclaimed')
  assert.equal(host.startCalls.length, 1, 'nothing was started')
})

test('accepting a stale result after a newer result stays rejected even when reviewed', async () => {
  const host = await loadedHost({ manualTime: true })
  const receipt = await startResult(host)
  await host.callTool('AgentControl', { action: 'accept', delegation_id: receipt.delegation_id, result_version: 1 }, host.root)
  await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', message: 'more' }, host.root)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'running')
  const child = host.activations.at(-1).child
  host.settleChild(child.id, completed('newer work'))
  await host.waitFor(() => recordOf(host, 'd-1').result.version === 2)
  await assert.rejects(
    host.callTool('AgentControl', { action: 'accept', delegation_id: 'd-1', result_version: 1 }, host.root),
    error => error.code === 'STALE_RESULT_VERSION',
  )
  assert.equal(recordOf(host, 'd-1').status, 'pending-acceptance')
})

test('an already-accepted, reclaimed result can never be closed', async () => {
  const host = await loadedHost({ manualTime: true })
  await host.ctx.subagentLite.updateSettings({ retention_min_lead_steps: 0 })
  const receipt = await startResult(host)
  await host.callTool('AgentControl', { action: 'accept', delegation_id: receipt.delegation_id, result_version: 1 }, host.root)
  assert.equal(recordOf(host, 'd-1').status, 'reclaimed')
  // A reviewed success stays a success: close is still refused, and the
  // closure rules cannot be used to relabel an accepted result.
  await assert.rejects(
    host.callTool('AgentControl', { action: 'close', delegation_id: 'd-1', result_version: 1 }, host.root),
    error => error.code === 'PERSISTENT_NOT_CLOSABLE' || error.code === 'NOT_CLOSABLE' || error.code === 'STALE_RESULT_VERSION',
  )
  assert.equal(recordOf(host, 'd-1').status, 'reclaimed')
})

test('a reviewed record without a captured threshold (pre-T07) gets a fresh baseline', async () => {
  const host = await loadedHost({ manualTime: true })
  const receipt = await startResult(host)
  await host.callTool('AgentControl', { action: 'accept', delegation_id: receipt.delegation_id, result_version: 1 }, host.root)
  // Simulate a record accepted before T07: the baseline was never captured.
  const map = host.storage.tableMap('delegations')
  const key = `${host.root.id}__d-1`
  const stored = structuredClone(map.get(key))
  stored.retention.baseLeadStep = null
  stored.retention.minLeadSteps = null
  map.set(key, stored)

  await runLeadSteps(host, 10)
  await new Promise(resolve => setImmediate(resolve))
  const stamped = recordOf(host, 'd-1')
  assert.equal(stamped.status, 'in-retention', 'no retroactive reclaim from an uncaptured threshold')
  assert.equal(stamped.retention.minLeadSteps, 50, 'the current threshold is captured from now')
  assert.equal(stamped.retention.baseLeadStep, 1, 'the baseline starts at the first Lead step after the upgrade')
  await runLeadSteps(host, 41)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'reclaimed')
})

test('a reclaimed delegation keeps its acceptance and does not re-alert or re-deliver', async () => {
  const host = await loadedHost({ manualTime: true, manualTime2: true })
  await host.ctx.subagentLite.updateSettings({ retention_min_lead_steps: 1 })
  const receipt = await startResult(host)
  await host.callTool('AgentControl', { action: 'accept', delegation_id: receipt.delegation_id, result_version: 1 }, host.root)
  await runLeadSteps(host, 1)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'reclaimed')
  const notifications = host.notifications.length
  await runLeadSteps(host, 10)
  await host.waitFor(() => false, { attempts: 8 }).catch(() => {})
  assert.equal(host.notifications.length, notifications, 'reclaim itself sends no notification')
  assert.equal(recordOf(host, 'd-1').status, 'reclaimed')
})

test('accept moves through in-retention and only then reclaimed, and the UI groups it as retained', async () => {
  const host = await loadedHost({ manualTime: true })
  const receipt = await startResult(host)
  await runLeadSteps(host, 12)
  const accepted = await host.callTool('AgentControl', { action: 'accept', delegation_id: receipt.delegation_id, result_version: 1 }, host.root)
  assert.equal(accepted.state, 'accepted')
  assert.equal(accepted.status, 'in-retention', 'accept expresses the spec retention state, not accepted-result')
  let record = recordOf(host, 'd-1')
  assert.equal(record.status, 'in-retention')
  assert.equal(record.acceptance.resultVersion, 1, 'the acceptance evidence is kept')
  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, host.root)
  assert.equal(status.delegation.status, 'in-retention')
  assert.equal(status.delegation.retention.state, 'pending')
  assert.equal(status.delegation.retention.remaining_lead_steps, 38)

  // The panel groups the record as handled/retained (not lost or pending review).
  const view = await host.callTool('AgentControl', { action: 'status' }, host.root)
  assert.equal(view.total, 1, 'in-retention stays in the active view until reclaimed')

  await runLeadSteps(host, 37)
  assert.equal(recordOf(host, 'd-1').status, 'in-retention')
  await runLeadSteps(host, 1)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'reclaimed')
  record = recordOf(host, 'd-1')
  assert.equal(record.status, 'reclaimed')
  assert.equal(record.acceptance.resultVersion, 1, 'the acceptance evidence survives the reclaim')
})

test('close moves through in-retention and keeps the real failure until reclaimed', async () => {
  const host = await loadedHost({ manualTime: true })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'failed-worker' }, host.root)
  const child = host.activations.at(-1).child
  host.settleChild(child.id, { output: [], stopReason: 'error', diagnostic: 'boom' })
  await host.waitFor(() => recordOf(host, 'd-1').result.version === 1)
  const closed = await host.callTool('AgentControl', { action: 'close', delegation_id: receipt.delegation_id, result_version: 1 }, host.root)
  assert.equal(closed.state, 'closed')
  assert.equal(closed.status, 'in-retention', 'close expresses the retention state while the failure is retained')
  assert.equal(closed.outcome, 'failure')
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'in-retention')
  assert.equal(record.result.outcome, 'failure', 'the failure is never rewritten as success')
  assert.equal(record.closure.resultVersion, 1)
  await runLeadSteps(host, 50)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'reclaimed')
  assert.equal(recordOf(host, 'd-1').result.outcome, 'failure')
  assert.equal(recordOf(host, 'd-1').closure.resultVersion, 1)
})
