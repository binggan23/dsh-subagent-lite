import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, completed, failed, loadedHost, notificationText, restart, settle } from './support.js'

function recordOf(host, delegationId) {
  return host.storage.records('delegations').find(record => record.delegationId === delegationId)
}

function statusOf(host, delegationId) {
  return host.callTool('AgentControl', { action: 'status', delegation_id: delegationId }, host.root)
}

test('the four delivery states are distinguished and received is never business completion', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root

  // pending-delivery: accepted, waiting for a slot.
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const queued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  assert.equal(queued.status, 'waiting-capacity')
  const pending = await statusOf(host, 'd-2')
  assert.equal(pending.delegation.delivery_state, 'pending-delivery')

  // received: the host accepted the initial prompt; that is not completion.
  host.settleActivation(0, completed('holder done'))
  await host.waitFor(() => recordOf(host, 'd-2').status === 'running')
  const received = await statusOf(host, 'd-2')
  assert.equal(received.delegation.delivery_state, 'received')
  assert.equal(received.delegation.status, 'running')
  assert.equal(received.delegation.result_version, undefined, 'received is not a result')
  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: 'd-2' }, root)
  assert.equal(result.state, 'unfinished')

  // failed: an explicit, known pre-dispatch rejection (never retried blindly).
  // (An ambiguous host error is not a failure; see the needs-verification tests.)
  host.failNextStart(Object.assign(new Error('no subagent provider is registered'), { name: 'SubagentError', code: 'NO_PROVIDER' }))
  const rejected = await host.callTool('Agent', { ...AGENT_ARGS, name: 'rejected' }, root)
  assert.equal(rejected.status, 'failed')
  const explicit = await statusOf(host, 'd-3')
  assert.equal(explicit.delegation.delivery_state, 'failed')
  const failedRecord = recordOf(host, 'd-3')
  assert.equal(failedRecord.delivery.code, 'NO_PROVIDER', 'the explicit failure keeps its code')
  assert.equal(host.notifications.length, 1, 'only the holder result was notified; the receipt is the failure report')

  // unknown: a delivery whose acceptance cannot be proven.
  const child = host.activations.find(item => item.child.id === recordOf(host, 'd-2').childSessionId).child
  host.settleChild(child.id, completed('done'))
  await host.waitFor(() => recordOf(host, 'd-2').status === 'pending-acceptance')
  const map = host.storage.tableMap('delegations')
  const key = `${root.id}__d-2`
  const stored = structuredClone(map.get(key))
  stored.delivery = { ...stored.delivery, state: 'unknown', intentAt: null }
  map.set(key, stored)
  const unknown = await statusOf(host, 'd-2')
  assert.equal(unknown.delegation.delivery_state, 'unknown')
})

test('an explicit delivery failure is reported to the Lead with no blind retry', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  const startsBefore = host.startCalls.length
  host.failNextStart(Object.assign(new Error('the agent name is not usable'), { name: 'SubagentError', code: 'INVALID_AGENT_NAME' }))
  host.settleActivation(0, completed('holder done'))
  await host.waitFor(() => host.notifications.length === 2)
  const texts = host.notifications.map(notificationText)
  assert.match(texts[1], /d-2/)
  assert.match(texts[1], /INVALID_AGENT_NAME/)
  const record = recordOf(host, 'd-2')
  assert.equal(record.status, 'failed')
  assert.equal(record.delivery.state, 'failed')
  assert.equal(record.delivery.code, 'INVALID_AGENT_NAME')
  assert.equal(host.startCalls.length, startsBefore + 1, 'the failed delivery is never retried automatically')
  assert.equal(host.storage.records('trees')[0].queue.length, 0, 'the failed request left the ready queue')
})

test('a capacity rejection that provably did not deliver waits for capacity and retries through the queue', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  const native = await host.nativeStart({ name: 'native-holder' })
  const queued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  assert.equal(queued.status, 'waiting-capacity')
  const record = recordOf(host, 'd-1')
  assert.equal(record.delivery.state, 'pending-delivery', 'full capacity is not an explicit delivery failure')
  assert.equal(host.storage.records('trees')[0].queue.length, 1)

  host.settleChild(native.childId, completed('native done'))
  await host.waitFor(() => recordOf(host, 'd-1').status === 'running')
  assert.equal(host.activations.length, 2)
  assert.equal(recordOf(host, 'd-1').delivery.state, 'received')
  assert.equal(host.notifications.length, 0, 'capacity waiting never notifies a failure')
})

test('a task claim is pending-delivery before the claim, received when confirmed, failed when rejected', async () => {
  const host = await loadedHost({ teams: true })
  const root = host.root
  const hold = host.holdNextTaskUpdate()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'task-worker', task_id: 'task-1' }, root)
  await host.waitFor(() => host.activations.length === 1)
  const pendingStatus = await statusOf(host, 'd-1')
  assert.equal(pendingStatus.delegation.task_claim.state, 'claiming')
  assert.equal(pendingStatus.delegation.task_claim.delivery, 'pending-delivery')
  hold.release()
  const receipt = await pending
  assert.equal(receipt.status, 'running')
  const claimed = await statusOf(host, 'd-1')
  assert.equal(claimed.delegation.task_claim.state, 'claimed')
  assert.equal(claimed.delegation.task_claim.delivery, 'received')

  const other = await loadedHost({ teams: true })
  const holdOther = other.holdNextTaskUpdate()
  const rejectedPending = other.callTool('Agent', { ...AGENT_ARGS, name: 'task-worker', task_id: 'task-1' }, other.root)
  await other.waitFor(() => other.activations.length === 1)
  other.claimTask('task-1', other.addSubagent({ parent: other.root, name: 'other-worker' }))
  holdOther.release()
  const rejected = await rejectedPending
  assert.equal(rejected.status, 'failed')
  const rejectedStatus = await statusOf(other, 'd-1')
  assert.equal(rejectedStatus.delegation.task_claim.state, 'failed')
  assert.equal(rejectedStatus.delegation.task_claim.delivery, 'failed')
  assert.equal(rejectedStatus.delegation.task_claim.code, 'TEAM_TASK_STALE_REVISION')
})

test('a claim whose outcome cannot be read stays delivery-unknown and is never re-claimed', async () => {
  const host = await loadedHost({ teams: true })
  host.failNextTaskUpdate({ mode: 'unknown' })
  host.beforeNextTaskUpdate(() => {
    host.failNextTaskRead({ code: 'TEAM_STATE_CORRUPT' })
  })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'task-worker', task_id: 'task-1' }, host.root)
  assert.equal(receipt.task_claim.delivery, 'unknown')
  assert.equal(receipt.task_claim.state, 'unverified')
  assert.equal(host.taskUpdates.filter(update => update.action === 'claim').length, 1, 'no blind re-claim')
})

test('a known acceptance-write failure rejects with no start at all', async () => {
  const host = await loadedHost()
  host.storage.failNextWrite({ table: 'delegations', mode: 'known' })
  const before = host.facts()
  await assert.rejects(host.callTool('Agent', AGENT_ARGS, host.root), (error) => {
    assert.equal(error.code, 'STORAGE_WRITE_FAILED')
    return true
  })
  assert.equal(host.facts().startCalls, before.startCalls)
  assert.equal(host.facts().activations, before.activations)
  assert.equal(host.storage.records('delegations').length, 0)
})

test('a notification write that cannot be acknowledged is not re-delivered after a restart', async () => {
  const host = await loadedHost()
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  const child = host.activations[0].child
  host.storage.failNextWrite({ table: 'delegations', key: `${root.id}__d-1`, mode: 'known', times: 1, skip: 1 })
  host.settleChild(child.id, completed('done'))
  await host.waitFor(() => host.notifications.length === 1)
  await settle()
  assert.equal(recordOf(host, 'd-1').result.notification, 'pending-delivery', 'the acknowledgement was not persisted')
  const countBefore = host.notifications.length
  await restart(host)
  assert.equal(recordOf(host, 'd-1').result.notification, 'unknown')
  assert.equal(host.notifications.length, countBefore, 'the Lead already has the notice; it is not repeated')
})

test('a notification that fails explicitly is recorded as failed and never retried', async () => {
  const host = await loadedHost()
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  const child = host.activations[0].child
  host.failNextNotification(Object.assign(new Error('root agent is gone'), { name: 'Error', code: 'NOTIFY_UNAVAILABLE' }))
  host.settleChild(child.id, completed('done'))
  await host.waitFor(() => recordOf(host, 'd-1').result.notification === 'failed')
  assert.equal(recordOf(host, 'd-1').status, 'pending-acceptance', 'the result itself is still persisted')
  assert.equal(host.notifications.length, 0)
  await settle()
  assert.equal(host.notifications.length, 0, 'no automatic re-notification')
  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, root)
  assert.equal(result.state, 'final')
  assert.equal(result.outcome, 'success', 'the Lead can still read the persisted result')
})

test('a known acceptance-commit write failure is reported as a failure and leaves no needs-verification record', async () => {
  const host = await loadedHost()
  // The first delegation write is the acceptance intent; the second is the
  // commit. Fail the commit with a known outcome (the write did not happen).
  host.storage.failNextWrite({ table: 'delegations', mode: 'known', skip: 1 })
  const before = host.facts()
  await assert.rejects(host.callTool('Agent', AGENT_ARGS, host.root), (error) => {
    assert.equal(error.name, 'LiteError')
    assert.equal(error.code, 'STORAGE_WRITE_FAILED')
    return true
  })
  assert.equal(host.facts().startCalls, before.startCalls, 'nothing was started')
  assert.equal(host.activations.length, 0)
  assert.equal(host.notifications.length, 0)
  const records = host.storage.records('delegations')
  assert.equal(records.some(record => record.status === 'needs-verification'), false, 'a known failure is never left as an unknown outcome')
  assert.equal(records.length, 0, 'the interim acceptance-intent record is withdrawn; nothing was accepted')
})

test('a known start-intent write failure rejects with nothing started and no needs-verification record', async () => {
  const host = await loadedHost()
  // Writes: acceptance intent, acceptance commit, then the dispatch intent.
  host.storage.failNextWrite({ table: 'delegations', mode: 'known', skip: 2 })
  const before = host.facts()
  await assert.rejects(host.callTool('Agent', AGENT_ARGS, host.root), (error) => {
    assert.equal(error.name, 'LiteError')
    assert.equal(error.code, 'STORAGE_WRITE_FAILED')
    return true
  })
  assert.equal(host.facts().startCalls, before.startCalls, 'the host was never asked to create a child')
  assert.equal(host.activations.length, 0)
  assert.equal(host.notifications.length, 0)
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'accepted', 'the durable record keeps its accepted state, not an unknown outcome')
  assert.equal(record.result.outcome, null, 'no result was invented')
  assert.equal(record.childSessionId, null, 'no child was created')
})

test('an ambiguous start error (DUPLICATE_CHILD) keeps the intent and records needs-verification', async () => {
  const host = await loadedHost()
  host.failNextStart(Object.assign(new Error('subagent "reserved" already exists'), { name: 'SubagentError', code: 'DUPLICATE_CHILD' }))
  const receipt = await host.callTool('Agent', AGENT_ARGS, host.root)
  assert.equal(receipt.delegation_id, 'd-1')
  assert.equal(receipt.status, 'needs-verification', 'a child with that durable id may exist, so it is not a terminal failure')
  assert.equal(receipt.next_actor, 'lead')
  assert.match(receipt.message, /verif/i)
  assert.equal(host.notifications.length, 0, 'no terminal failure notice is sent')
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'needs-verification')
  assert.equal(record.result.outcome, null, 'no failure result is invented')
  assert.equal(record.result.version, 0)
  assert.equal(typeof record.execution.reservedChildId, 'string', 'the reserved child id is kept for verification')
  assert.equal(record.delivery.state, 'unknown')
  assert.equal(record.recovery.category, 'possibly-executed')
  assert.equal(record.recovery.state, 'needs-verification')
  assert.equal(record.recovery.evidence.some(item => item.kind === 'host-error' && item.ref === 'DUPLICATE_CHILD'), true)
})

test('an opaque start error becomes needs-verification with the reserved id preserved', async () => {
  const host = await loadedHost()
  host.failNextStart(Object.assign(new Error('the provider conversation was lost'), { name: 'SubagentError', code: 'PROVIDER_REJECTED' }))
  const receipt = await host.callTool('Agent', AGENT_ARGS, host.root)
  assert.equal(receipt.status, 'needs-verification')
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'needs-verification')
  assert.equal(record.result.outcome, null)
  assert.equal(typeof record.execution.reservedChildId, 'string')
  assert.equal(record.task.text !== null, true, 'the stored prompt copy is kept until delivery is proven')
  assert.equal(record.recovery.category, 'possibly-executed')
  assert.equal(record.recovery.requires, 'item-verification')
  assert.equal(host.notifications.length, 0)
})

test('a provably pre-dispatch start error is still a definite failure', async () => {
  const host = await loadedHost()
  host.failNextStart(Object.assign(new Error('agent name "bad" is invalid'), { name: 'SubagentError', code: 'INVALID_AGENT_NAME' }))
  const receipt = await host.callTool('Agent', AGENT_ARGS, host.root)
  assert.equal(receipt.status, 'failed')
  assert.equal(receipt.error_code, 'INVALID_AGENT_NAME')
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'failed')
  assert.equal(record.execution.reservedChildId, null, 'a provable non-creation clears the reservation')
  assert.equal(record.delivery.state, 'failed')
  assert.equal(record.result.outcome, 'failure')
  assert.equal(host.notifications.length, 0, 'the receipt is the single failure report')
})

test('an ambiguous continuation send error keeps the queued message and needs verification', async () => {
  const host = await loadedHost()
  const started = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, host.root)
  const child = host.activations[0].child
  await host.callTool('AgentControl', { action: 'handoff', question: 'Continue?' }, child)
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => recordOf(host, 'd-1').handoff.endedAt !== null)
  const noticesBefore = host.notifications.length
  host.subagents.failNextSend(Object.assign(new Error('the inbox state could not be read'), { name: 'SubagentError', code: 'INBOX_UNAVAILABLE' }))
  const receipt = await host.callTool('AgentControl', { action: 'resume', delegation_id: started.delegation_id, message: 'carry on' }, host.root)
  assert.equal(receipt.state, 'needs-verification')
  assert.notEqual(receipt.state, 'failed')
  const record = recordOf(host, started.delegation_id)
  assert.equal(record.status, 'needs-verification')
  assert.equal(record.result.outcome, null)
  assert.equal(record.resumeQueue.length, 1, 'the queued message is preserved for verification')
  assert.equal(record.resumeQueue[0].message, 'carry on')
  assert.equal(record.delivery.state, 'unknown')
  assert.equal(record.recovery.category, 'possibly-executed')
  assert.equal(record.recovery.state, 'needs-verification')
  assert.equal(record.execution.priorRunId, 'run-1', 'the pre-send run baseline is kept')
  assert.equal(host.notifications.length, noticesBefore, 'a handoff answer is not a terminal failure notice')
})

test('a provably pre-dispatch continuation send error is still a definite failure', async () => {
  const host = await loadedHost()
  const started = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, host.root)
  const child = host.activations[0].child
  await host.callTool('AgentControl', { action: 'handoff', question: 'Continue?' }, child)
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => recordOf(host, 'd-1').handoff.endedAt !== null)
  host.subagents.failNextSend(Object.assign(new Error('no member'), { name: 'SubagentError', code: 'UNAUTHORIZED' }))
  const receipt = await host.callTool('AgentControl', { action: 'resume', delegation_id: started.delegation_id, message: 'carry on' }, host.root)
  assert.equal(receipt.state, 'failed')
  const record = recordOf(host, started.delegation_id)
  assert.equal(record.status, 'failed')
  assert.equal(record.resumeQueue.length, 0, 'a provable non-delivery clears the queued message')
  assert.equal(record.result.outcome, 'failure')
})
