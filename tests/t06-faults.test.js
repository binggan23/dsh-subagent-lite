import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, completed, failed, loadedHost, notificationText, restart, settle } from './support.js'

function recordOf(host, delegationId) {
  return host.storage.records('delegations').find(record => record !== null && typeof record === 'object' && record.delegationId === delegationId)
}

function restartError(code = 'HOST_DIED') {
  return Object.assign(new Error(`host call failed: ${code}`), { name: 'SubagentError', code })
}

test('an interrupted creation whose reserved child exists is adopted after item verification, never recreated', async () => {
  const host = await loadedHost()
  const root = host.root
  const hold = host.holdNextStartResult()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'recovered' }, root)
  await host.waitFor(() => host.activations.length === 1)
  const child = host.activations[0].child
  const starting = recordOf(host, 'd-1')
  assert.equal(starting.status, 'starting')
  assert.equal(starting.execution.reservedChildId, child.id, 'the reserved id was durable and passed to the host')
  assert.equal(starting.childSessionId, null, 'the reserved id is internal until the host confirms creation')
  assert.equal(Object.hasOwn((await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, root)).delegation, 'child_session_id'), false)

  // Crash while the host was creating the child: the old process must not write.
  await host.dispose()
  hold.release()
  await settle()
  assert.equal(recordOf(host, 'd-1').status, 'starting', 'the dead process recorded no outcome')
  assert.equal(recordOf(host, 'd-1').childSessionId, null)
  await restart(host)

  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, host.root)
  assert.equal(status.delegation.recovery.category, 'possibly-executed')
  assert.equal(status.delegation.recovery.state, 'needs-verification')
  assert.equal(status.delegation.recovery.requires, 'item-verification')
  const evidence = status.delegation.recovery.evidence.map(item => item.kind)
  assert.equal(evidence.includes('reserved-child'), true)
  assert.equal(evidence.includes('native-member'), true)

  await assert.rejects(
    host.callTool('AgentControl', { action: 'resume', delegation_ids: ['d-1'] }, host.root),
    (error) => {
      assert.equal(error.code, 'NOT_BATCH_CONFIRMABLE')
      return true
    },
  )
  await assert.rejects(
    host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1' }, host.root),
    (error) => {
      assert.equal(error.code, 'RECOVERY_VERIFICATION_REQUIRED')
      assert.match(error.message, /confirm:true/)
      return true
    },
  )
  assert.equal(host.startCalls.length, 1, 'neither rejection created anything')

  const before = host.facts()
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', confirm: true }, host.root)
  assert.equal(confirmed.state, 'running')
  assert.equal(confirmed.delegation_id, 'd-1')
  assert.equal(host.startCalls.length, 1, 'no second creation is attempted')
  assert.equal(host.activations.length, 1)
  assert.equal(host.facts().agentCount, before.agentCount, 'no new native member')
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'running')
  assert.equal(record.childSessionId, child.id)
  assert.equal(record.recovery.state, 'confirmed')
  assert.equal(record.recovery.disposition, 'adopted-live-run')
  assert.equal(record.delivery.state, 'received')
  assert.equal(record.execution.nativeRunId, 'run-1')
  assert.equal(record.execution.adopted, true)

  // The adopted native end settles the result once and notifies once.
  host.settleChild(child.id, completed('recovered work done'))
  await host.waitFor(() => host.notifications.length === 1)
  await host.waitFor(() => recordOf(host, 'd-1').result.version === 1)
  assert.equal(recordOf(host, 'd-1').status, 'pending-acceptance')
  assert.match(notificationText(host.notifications[0]), /recovered work done/)
  assert.equal(host.startCalls.length, 1, 'still exactly one native creation')
})

test('an adopted creation clears the pending prompt copy once the host confirmed delivery', async () => {
  const host = await loadedHost()
  const root = host.root
  const hold = host.holdNextStartResult()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'adopted-copy' }, root)
  await host.waitFor(() => host.activations.length === 1)
  const starting = recordOf(host, 'd-1')
  assert.equal(starting.task.text, 'Review the module.', 'the prompt copy exists while delivery is unconfirmed')
  await host.dispose()
  hold.release()
  await settle()
  await restart(host)

  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, root)
  assert.equal(status.delegation.recovery.category, 'possibly-executed')
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', confirm: true }, root)
  assert.equal(confirmed.status, 'running')
  const adopted = recordOf(host, 'd-1')
  assert.equal(adopted.delivery.state, 'received')
  assert.equal(adopted.task.text, null, 'an adopted creation no longer keeps a pending prompt copy')
  assert.equal(host.startCalls.length, 1, 'nothing was created again')
})

test('an interrupted creation whose host call never created the child is provably unstarted and batch-confirmable', async () => {
  const host = await loadedHost()
  const root = host.root
  const hold = host.holdNextStart()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'never-created' }, root).catch(error => error)
  await host.waitFor(() => recordOf(host, 'd-1')?.status === 'starting')
  assert.equal(recordOf(host, 'd-1').execution.reservedChildId.length > 0, true)

  // Crash while the host call was outstanding, then the host reports an error
  // (no child). The dead process must not record a failure.
  await host.dispose()
  host.failNextStart(restartError('PROCESS_LOST'))
  hold.release()
  await settle()
  assert.equal(recordOf(host, 'd-1').status, 'starting')
  assert.equal(recordOf(host, 'd-1').childSessionId, null)
  await restart(host)

  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, host.root)
  assert.equal(status.delegation.recovery.category, 'unstarted')
  assert.equal(status.delegation.recovery.state, 'pending-confirmation')
  assert.equal(status.delegation.recovery.evidence.some(item => item.kind === 'native-absence'), true)

  const before = host.facts()
  assert.equal(host.startCalls.length, 1, 'no creation is attempted before the Lead confirms')
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_ids: ['d-1'] }, host.root)
  assert.equal(confirmed.state, 'confirmed')
  assert.equal(confirmed.confirmed[0].delegation_id, 'd-1')
  await host.waitFor(() => host.activations.length === 1)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'running')
  assert.equal(host.startCalls.length, 2, 'one interrupted call plus the confirmed start')
  assert.equal(host.activations.length, 1, 'exactly one child was created')
  assert.equal(before.activations, 0)
  const record = recordOf(host, 'd-1')
  assert.equal(record.recovery.state, 'confirmed')
  assert.equal(record.execution.attempt, 2, 'the confirmed retry is a new execution attempt')
  assert.equal(record.execution.reservedChildId, null, 'the confirmed creation consumed its reservation')
})

test('a native run that ended while Lite was down is restored from host evidence without restarting', async () => {
  const host = await loadedHost()
  const root = host.root
  const hold = host.holdNextStartResult()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'late' }, root)
  await host.waitFor(() => host.activations.length === 1)
  const child = host.activations[0].child
  await host.dispose()
  hold.release()
  await settle()
  // The host finished the run while Lite was dead.
  host.settleChild(child.id, completed('finished while down'))
  await settle()

  await restart(host)
  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, host.root)
  assert.equal(status.delegation.recovery.category, 'possibly-executed')
  assert.equal(status.delegation.recovery.evidence.some(item => item.kind === 'native-run' && /ended \(completed\)/.test(item.detail)), true)

  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', confirm: true }, host.root)
  assert.equal(confirmed.status, 'pending-acceptance')
  assert.equal(confirmed.result_version, 1)
  assert.equal(host.startCalls.length, 1, 'the ended run is not restarted')
  assert.equal(host.activations.length, 1)
  const record = recordOf(host, 'd-1')
  assert.equal(record.result.outcome, 'success')
  assert.equal(record.result.summary, 'finished while down')
  assert.equal(record.result.notification, 'received')
  assert.equal(host.notifications.length, 1, 'the restored result is notified once')
  assert.match(notificationText(host.notifications[0]), /finished while down/)
  assert.equal(record.recovery.state, 'confirmed')
  assert.equal(record.recovery.disposition, 'recovered-native-result')
  assert.equal(record.delivery.state, 'received')
})

test('an interrupted continuation whose message started a run is adopted, never resent', async () => {
  const host = await loadedHost()
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  const child = host.activations[0].child
  host.settleChild(child.id, completed('first round'))
  await host.waitFor(() => recordOf(host, 'd-1').result.version === 1)

  const hold = host.holdNextSendResult()
  const pending = host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', message: 'second round' }, root).catch(error => error)
  await host.waitFor(() => host.messageCalls.length === 1)
  assert.equal(host.messageCalls[0].content[0].text.includes('second round'), true)
  const starting = recordOf(host, 'd-1')
  assert.equal(starting.status, 'starting')
  assert.equal(starting.delivery.state, 'pending-delivery')
  assert.equal(starting.execution.priorRunId, 'run-1', 'the run baseline was persisted before the send')
  assert.equal(starting.resumeQueue.length, 1, 'the pending message text is kept until acceptance is proven')

  await host.dispose()
  hold.release()
  await settle()
  await restart(host)

  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, host.root)
  assert.equal(status.delegation.recovery.category, 'possibly-executed')
  assert.equal(status.delegation.delivery_state, 'received', 'the new run proves inbox acceptance')
  const messagesBefore = host.messageCalls.length
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', confirm: true }, host.root)
  assert.equal(confirmed.state, 'running')
  assert.equal(host.messageCalls.length, messagesBefore, 'the message is never resent')
  const record = recordOf(host, 'd-1')
  assert.equal(record.resumeQueue.length, 0, 'the accepted queued message copy is removed')
  assert.equal(record.execution.nativeRunId, 'run-2', 'the new run is bound as evidence')
  assert.equal(record.status, 'running')
  assert.equal(record.recovery.disposition, 'adopted-live-run')

  host.settleChild(child.id, completed('second round done'))
  await host.waitFor(() => host.notifications.length === 2)
  assert.match(notificationText(host.notifications[1]), /second round done/)
})

test('an interrupted continuation whose message was never accepted stays delivery-unknown and is never resent', async () => {
  const host = await loadedHost()
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  const child = host.activations[0].child
  host.settleChild(child.id, completed('first round'))
  await host.waitFor(() => recordOf(host, 'd-1').result.version === 1)

  const hold = host.holdNextSend()
  const pending = host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', message: 'second round' }, root).catch(error => error)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'starting' && recordOf(host, 'd-1').execution.intentAt !== null)
  assert.equal(host.messageCalls.length, 0, 'the host never accepted the message')

  await host.dispose()
  // The in-flight host call never accepted the message (it is abandoned).
  await settle()
  await restart(host)

  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, host.root)
  assert.equal(status.delegation.recovery.category, 'possibly-executed')
  assert.equal(status.delegation.delivery_state, 'unknown')

  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', confirm: true }, host.root)
  assert.equal(confirmed.state, 'needs-verification')
  assert.equal(host.messageCalls.length, 0, 'the unproven message is not resent')
  assert.equal(host.activations.length, 1, 'no new execution was forced')
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'needs-verification')
  assert.equal(record.delivery.state, 'unknown')
  assert.equal(record.resumeQueue.length, 0, 'the unproven queued copy is cleared, not reconstructed')
  assert.equal(record.recovery.state, 'confirmed')
  assert.equal(record.recovery.disposition, 'delivery-unknown')
  assert.equal(record.recovery.evidence.some(item => item.kind === 'payload-cleared'), true)

  // A new, explicit Lead instruction after the check is allowed; the old
  // message is not replayed.
  const next = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', message: 'fresh instruction' }, host.root)
  assert.equal(next.state, 'running')
  assert.equal(host.messageCalls.length, 1)
  assert.match(host.messageCalls[0].content[0].text, /fresh instruction/)
  assert.equal(host.messageCalls[0].content[0].text.includes('second round'), false)
  // Clean up the abandoned host call so the test ends without a pending timer.
  hold.release()
  await settle()
})

test('an interrupted bound-task claim is reconciled from the task owner and revision without re-claiming', async () => {
  const host = await loadedHost({ teams: true })
  const root = host.root
  const args = { ...AGENT_ARGS, name: 'task-worker', task_id: 'task-1' }
  const hold = host.holdNextTaskUpdate()
  const pending = host.callTool('Agent', args, root).catch(error => error)
  await host.waitFor(() => host.activations.length === 1)
  const child = host.activations[0].child
  assert.equal(recordOf(host, 'd-1').status, 'starting')
  assert.equal(recordOf(host, 'd-1').taskClaim.state, 'claiming')
  assert.equal(host.getTask('task-1').ownerId ?? null, null)

  // Crash while the claim CAS is in flight; the host then finishes the claim.
  await host.dispose()
  hold.release()
  await settle()
  assert.equal(host.getTask('task-1').ownerId, child.id, 'the host claim landed after Lite died')
  assert.equal(host.getTask('task-1').revision, 2)
  await restart(host)

  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, host.root)
  assert.equal(status.delegation.recovery.category, 'possibly-executed')
  assert.equal(status.delegation.recovery.evidence.some(item => item.kind === 'task' && /owner .*revision 2/.test(item.detail)), true)
  const claimsBefore = host.taskUpdates.filter(update => update.action === 'claim').length
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', confirm: true }, host.root)
  assert.equal(confirmed.state, 'running')
  assert.equal(host.taskUpdates.filter(update => update.action === 'claim').length, claimsBefore, 'no claim is retried')
  assert.equal(host.startCalls.length, 1, 'no second creation')
  const record = recordOf(host, 'd-1')
  assert.equal(record.taskClaim.state, 'claimed', 'ownership is reconciled from the native board')
  assert.equal(record.taskClaim.revision, 2)
  assert.equal(record.taskClaim.persistence, 'observed')
  assert.equal(record.task.ownerId, child.id)
  assert.equal(record.status, 'running')
})

test('a claim that was never observed stays unverified and is not retried', async () => {
  const host = await loadedHost({ teams: true })
  const root = host.root
  const args = { ...AGENT_ARGS, name: 'task-worker', task_id: 'task-1' }
  const hold = host.holdNextTaskUpdate()
  const pending = host.callTool('Agent', args, root).catch(error => error)
  await host.waitFor(() => host.activations.length === 1)
  await host.dispose()
  await settle()
  await restart(host)

  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', confirm: true }, host.root)
  assert.equal(confirmed.state, 'running')
  assert.equal(host.taskUpdates.filter(update => update.action === 'claim').length, 0, 'no claim is attempted by recovery')
  const record = recordOf(host, 'd-1')
  assert.equal(record.taskClaim.state, 'unverified')
  assert.equal(record.taskClaim.code, 'TASK_CLAIM_UNVERIFIED')
  assert.equal(host.getTask('task-1').ownerId ?? null, null, 'the task is not claimed over')
  // The abandoned host call is never released: it is a dead process's call.
})

test('a result write that fails records an unknown marker and sends no notification; recovery restores it from native evidence', async () => {
  const host = await loadedHost()
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  const child = host.activations[0].child
  const key = `${root.id}__d-1`
  host.storage.failNextWrite({ table: 'delegations', key, mode: 'known', times: 1 })
  host.settleChild(child.id, completed('done before the write failed'))
  await host.waitFor(() => recordOf(host, 'd-1').status === 'needs-verification')
  const blocked = recordOf(host, 'd-1')
  assert.equal(blocked.result.version, 0, 'no result was persisted')
  assert.equal(host.notifications.length, 0, 'no notification is sent from an unpersisted result')
  assert.equal(blocked.evidence.some(item => item.kind === 'result-write-failed'), true)

  await restart(host)
  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, host.root)
  assert.equal(status.delegation.recovery.category, 'possibly-executed')
  assert.equal(status.delegation.recovery.state, 'needs-verification')
  assert.equal(host.notifications.length, 0, 'the restart does not notify from the unknown state')

  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', confirm: true }, host.root)
  assert.equal(confirmed.status, 'pending-acceptance')
  assert.equal(confirmed.result_version, 1)
  assert.equal(host.notifications.length, 1)
  assert.match(notificationText(host.notifications[0]), /done before the write failed/)
  assert.equal(host.startCalls.length, 1, 'recovery did not start the work again')
})

test('terminal results, task returns, acceptance and retention are restored without re-dispatch, re-return or re-accept', async () => {
  const host = await loadedHost({ teams: true })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'failing', task_id: 'task-1' }, root)
  const child = host.activations[0].child
  host.settleChild(child.id, failed('boom'))
  await host.waitFor(() => recordOf(host, 'd-1').status === 'failed')
  await host.waitFor(() => recordOf(host, 'd-1').taskReturns.length === 1)
  const before = recordOf(host, 'd-1')
  assert.equal(before.taskReturns[0].outcome, 'returned')
  assert.equal(host.notifications.length, 1)
  const releasesBefore = host.taskUpdates.filter(update => update.action === 'release').length
  const boardBefore = JSON.stringify(host.tasks)
  const notificationsBefore = host.notifications.length
  const historyBefore = before.execution.history.length

  await restart(host)
  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, host.root)
  assert.equal(status.delegation.recovery.category, 'terminal')
  assert.equal(status.delegation.recovery.state, 'restored')
  const after = recordOf(host, 'd-1')
  assert.equal(after.status, 'failed')
  assert.equal(after.result.version, before.result.version)
  assert.equal(after.result.outcome, 'failure')
  assert.equal(after.result.diagnostic, before.result.diagnostic)
  assert.deepEqual(after.taskReturns, before.taskReturns)
  assert.deepEqual(after.retention, before.retention)
  assert.equal(after.execution.history.length, historyBefore)
  assert.equal(host.taskUpdates.filter(update => update.action === 'release').length, releasesBefore, 'no task is returned twice')
  assert.equal(JSON.stringify(host.tasks), boardBefore)
  assert.equal(host.notifications.length, notificationsBefore, 'no notification is resent')
  assert.equal(host.startCalls.length, 1)
  assert.equal(host.activations.length, 1)
  assert.equal(host.storage.records('delegations')[0].result.notification, 'received')
})

test('a pending result notification across a restart becomes delivery-unknown and is never resent', async () => {
  const host = await loadedHost()
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  const child = host.activations[0].child
  host.settleChild(child.id, completed('done'))
  await host.waitFor(() => host.notifications.length === 1)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'pending-acceptance')
  // Simulate a crash between persisting the result (notification still
  // pending-delivery) and acknowledging the notification.
  const map = host.storage.tableMap('delegations')
  const key = `${root.id}__d-1`
  const stored = structuredClone(map.get(key))
  stored.result.notification = 'pending-delivery'
  stored.result.notifiedAt = null
  map.set(key, stored)
  const countBefore = host.notifications.length

  await restart(host)
  const after = recordOf(host, 'd-1')
  assert.equal(after.recovery.category, 'terminal')
  assert.equal(after.result.notification, 'unknown', 'unproven delivery is not treated as received')
  assert.equal(host.notifications.length, countBefore, 'the result notification is not resent')
  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, host.root)
  assert.equal(result.state, 'final')
  assert.equal(result.outcome, 'success')
})

test('an accepted foreground receipt is restored as final without re-execution', async () => {
  const host = await loadedHost()
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  const child = host.activations[0].child
  host.settleChild(child.id, completed('accepted work'))
  await host.waitFor(() => recordOf(host, 'd-1').status === 'pending-acceptance')
  const accepted = await host.callTool('AgentControl', { action: 'accept', delegation_id: 'd-1', result_version: 1 }, root)
  assert.equal(accepted.status, 'accepted-result')
  const before = recordOf(host, 'd-1')
  await restart(host)
  const after = recordOf(host, 'd-1')
  assert.equal(after.status, 'accepted-result')
  assert.deepEqual(after.acceptance, before.acceptance)
  assert.deepEqual(after.retention, before.retention)
  assert.equal(after.recovery.category, 'terminal')
  assert.equal(after.recovery.state, 'restored')
  assert.equal(host.startCalls.length, 1)
  assert.equal(host.notifications.length, 1)
})

test('a record whose run is still live is not resumed over by recovery', async () => {
  const host = await loadedHost()
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  const hold = host.holdNextStartResult()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'second' }, root)
  await host.waitFor(() => host.activations.length === 2)
  await host.dispose()
  hold.release()
  await settle()
  await restart(host)
  const second = host.activations[1].child
  assert.equal(second.status, 'running')
  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-2' }, host.root)
  assert.equal(status.delegation.recovery.category, 'possibly-executed')
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-2', confirm: true }, host.root)
  assert.equal(confirmed.state, 'running', 'the live run is adopted, not started again')
  assert.equal(host.startCalls.length, 2, 'no creation is retried')
  assert.equal(recordOf(host, 'd-2').execution.adopted, true)
  assert.equal(recordOf(host, 'd-2').status, 'running')
})

test('an unreadable native catalog is never treated as proof that nothing was created', async () => {
  const host = await loadedHost()
  const root = host.root
  const hold = host.holdNextStart()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'maybe-created' }, root).catch(error => error)
  await host.waitFor(() => recordOf(host, 'd-1')?.status === 'starting')
  await host.dispose()
  host.failNextStart(restartError('PROCESS_LOST'))
  hold.release()
  await settle()
  assert.equal(recordOf(host, 'd-1').status, 'starting')

  // Native descendant catalog unreadable during startup classification and the
  // first item verification.
  host.failNextListDescendants(new Error('catalog unavailable'), 2)
  await restart(host)
  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, host.root)
  assert.equal(status.delegation.recovery.category, 'possibly-executed', 'absence was not proven without the catalog')
  assert.equal(status.delegation.recovery.state, 'needs-verification')

  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', confirm: true }, host.root)
  assert.equal(confirmed.state, 'needs-verification')
  assert.equal(confirmed.status, 'needs-verification')
  const blocked = recordOf(host, 'd-1')
  assert.equal(blocked.recovery.state, 'confirmed')
  assert.equal(blocked.recovery.disposition, 'native-facts-unavailable')
  assert.equal(blocked.recovery.resumeAllowed, false)
  assert.equal(blocked.status, 'needs-verification', 'the record stays unverified, not requeued')
  assert.equal(blocked.delivery.state, 'pending-delivery', 'delivery was not guessed')
  assert.equal(host.startCalls.length, 1, 'no creation was attempted from unreadable facts')
  assert.equal(host.activations.length, 0)
  assert.match(confirmed.message, /unreadable|not proven|needs-verification/i)

  // Once the catalog is readable, the Lead retries the verification: absence is
  // now proven, so it revalidates and queues a fresh attempt (reserved id kept).
  host.clearListDescendantsFailure()
  const retried = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', confirm: true }, host.root)
  await host.waitFor(() => host.activations.length === 1)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'running')
  assert.equal(retried.state, 'running')
  assert.equal(host.startCalls.length, 2, 'one interrupted call plus the verified retry')
  const record = recordOf(host, 'd-1')
  assert.equal(record.recovery.disposition, 'requeued')
  assert.equal(record.execution.attempt, 2)
})

test('an adopted live child is bound to a role session after a real process restart', async () => {
  const host = await loadedHost()
  host.setRoleFile('project', 'bounded.md', '---\nname: bounded\ndescription: Bounded work.\ntools: [read, write]\nmax_steps: 1\n---\nBounded body.')
  const role = (await host.callTool('AgentControl', { action: 'roles' }, host.root)).roles.find(item => item.name === 'bounded')
  await host.ctx.subagentLite.approveRoleTrust({ roleName: 'bounded', fingerprint: role.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })

  // Interrupt the creation: the child exists natively, the record only has the
  // reserved child id.
  const hold = host.holdNextStartResult()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, role: 'bounded', name: 'bounded-worker' }, host.root).catch(() => {})
  await host.waitFor(() => host.activations.length === 1)
  const child = host.activations[0].child
  await host.dispose()
  hold.release()
  await pending
  await settle()
  assert.equal(recordOf(host, 'd-1').status, 'starting')
  assert.equal(recordOf(host, 'd-1').childSessionId, null)
  assert.equal(recordOf(host, 'd-1').execution.reservedChildId, child.id)

  // A real process restart drops every in-memory role session and the scope
  // Lite installed on the Agent; only native host facts survive.
  host.resetSessionRegistry()
  assert.equal(host.agentGuardCount(child), 0, 'the simulated restart removed the agent-scoped role guard')
  await restart(host)
  assert.equal(recordOf(host, 'd-1').status, 'starting', 'the interrupted creation is still unconfirmed')

  // Startup reattach now covers the interrupted creation through its reserved id.
  assert.equal(host.agentGuardCount(child) >= 1, true, 'the live child is bound to a role session at startup')
  assert.equal(host.visibleToolNames(child).includes('read'), true)
  assert.equal(host.visibleToolNames(child).includes('write'), true)
  assert.equal(host.visibleToolNames(child).includes('bash'), false, 'the role grant bounds the adopted child')
  await assert.rejects(host.callToolBypassingMask('bash', {}, child), error => error.code === 'ROLE_TOOL_DENIED')

  // Lead confirmation adopts the live run and binds the same role session.
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', confirm: true }, host.root)
  assert.equal(confirmed.state, 'running')
  const record = recordOf(host, 'd-1')
  assert.equal(record.childSessionId, child.id)
  assert.equal(record.recovery.disposition, 'adopted-live-run')
  assert.equal(host.agentGuardCount(child) >= 1, true, 'the adopted child keeps its agent-scoped guard')
  assert.equal(host.visibleToolNames(child).includes('bash'), false)

  // Revalidated on its next tool call: narrowing the role drops write at once.
  host.setRoleFile('project', 'bounded.md', '---\nname: bounded\ndescription: Bounded work.\ntools: [read]\nmax_steps: 1\n---\nBounded body.')
  await assert.rejects(host.callToolBypassingMask('write', {}, child), error => error.code === 'ROLE_TOOL_DENIED')
  assert.equal(host.visibleToolNames(child).includes('write'), false)

  // The recorded step budget is enforced from step 0 for the adopted run.
  const first = await host.runModelStep(child)
  assert.equal(first.entered, true)
  const second = await host.runModelStep(child)
  assert.equal(second.entered, false, 'max_steps bounds the adopted run')
})
