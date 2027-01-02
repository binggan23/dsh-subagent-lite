import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, completed, expectLiteError, loadedHost, notificationText } from './support.js'

function records(host) {
  return host.storage.records('delegations')
}

test('native start and end evidence is correlated with the execution identity', async () => {
  const host = await loadedHost()
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, host.root)
  const run = host.activations[0]
  assert.equal(records(host)[0].execution.nativeRunId, run.runId)

  host.settleActivation(0, completed('done'))
  await host.waitFor(() => records(host)[0].result.version === 1)
  const record = records(host)[0]
  assert.equal(record.execution.nativeRunId, run.runId)
  assert.equal(record.execution.history.length, 1)
  assert.equal(record.execution.history[0].nativeRunId, run.runId)
  assert.equal(record.execution.history[0].executionId, receipt.execution_id)
  assert.equal(record.execution.history[0].outcome, 'success')
})

test('a stale native end from an old run cannot change a newer execution', async () => {
  const host = await loadedHost()
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, host.root)
  const oldRun = host.activations[0].runId
  host.settleActivation(0, completed('first done'))
  await host.waitFor(() => records(host)[0].result.version === 1)

  const resumed = await host.callTool('AgentControl', { action: 'resume', delegation_id: receipt.delegation_id, message: 'continue' }, host.root)
  assert.equal(resumed.execution_id, 'r-1-2')
  const currentRun = host.activations[1].runId
  assert.equal(records(host)[0].execution.nativeRunId, currentRun)

  host.emitNativeEnd({ runId: oldRun, id: receipt.child_session_id, stopReason: 'error', output: [{ type: 'text', text: 'stale failure' }] })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  const record = records(host)[0]
  assert.equal(record.status, 'running', 'the stale end did not settle the new execution')
  assert.equal(record.execution.id, 'r-1-2')
  assert.equal(record.result.version, 1, 'the newer execution produced no result from old evidence')
  assert.equal(host.notifications.length, 1, 'no notification for the stale signal')

  // The real end settles the new execution at its own version.
  host.settleActivation(1, completed('second done'))
  await host.waitFor(() => records(host)[0].result.version === 2)
  assert.equal(records(host)[0].result.summary, 'second done')
})

test('native end evidence settles a stopping execution even without an activation settlement, once', async () => {
  const host = await loadedHost()
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'stopped' }, host.root)
  const run = host.activations[0].runId
  await host.callTool('AgentControl', { action: 'stop', delegation_id: 'd-1', execution_id: receipt.execution_id }, host.root)
  assert.equal(host.notifications.length, 0)

  host.emitNativeEnd({ runId: run, id: receipt.child_session_id, stopReason: 'aborted' })
  await host.waitFor(() => host.notifications.length === 1)
  const record = records(host)[0]
  assert.equal(record.status, 'failed')
  assert.equal(record.result.stopReason, 'aborted')
  assert.equal(record.result.version, 1)

  // A late activation settlement (and another end signal) cannot double deliver.
  host.settleActivation(0, { output: [], stopReason: 'aborted' })
  host.emitNativeEnd({ runId: run, id: receipt.child_session_id, stopReason: 'aborted' })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.notifications.length, 1)
  assert.equal(records(host)[0].result.version, 1)
})

test('stopping a foreground wait returns its failure once and leaves background members untouched', async () => {
  const host = await loadedHost()
  const root = host.root
  const background = await host.callTool('Agent', { ...AGENT_ARGS, name: 'background-worker' }, root)
  let foregroundSettled = false
  const foreground = host.callTool('Agent', { ...AGENT_ARGS, name: 'foreground-worker', run_in_background: false }, root)
    .then(receipt => { foregroundSettled = true; return receipt })
  await host.waitFor(() => host.activations.length === 2)
  const foregroundChild = host.activations[1].child

  const stop = await host.callTool('AgentControl', { action: 'stop', delegation_id: 'd-2', execution_id: 'r-2-1' }, root)
  assert.equal(stop.status, 'stopping')
  assert.equal(foregroundSettled, false, 'the foreground wait keeps waiting while stopping')
  assert.equal(host.interruptCalls.length, 1)
  assert.equal(host.interruptCalls[0].targetSessionId, foregroundChild.id)
  assert.equal(records(host).find(record => record.delegationId === 'd-1').status, 'running', 'the background member is not stopped')

  host.settleActivation(1, { output: [], stopReason: 'aborted' })
  const receipt = await foreground
  assert.equal(receipt.status, 'failed')
  assert.equal(receipt.outcome, 'failure')
  assert.equal(receipt.stop_reason, 'aborted')
  assert.equal(host.notifications.length, 0, 'the foreground tool return is the one terminal delivery')
  assert.equal(records(host).find(record => record.delegationId === 'd-1').status, 'running')

  host.settleActivation(0, completed('background done'))
  await host.waitFor(() => host.notifications.length === 1)
  assert.match(notificationText(host.notifications[0]), /background done/)
  assert.equal(background.delegation_id, 'd-1')
})

test('handoff releases capacity only after the host confirms the execution ended', async () => {
  const host = await loadedHost()
  const root = host.root
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  const child = host.activations[0].child
  await host.callTool('AgentControl', { action: 'handoff', question: 'Need a decision.' }, child)
  assert.equal(host.subagents.capacityOf(root).running, 1, 'capacity is still held after the handoff tool returned')
  assert.equal(records(host)[0].execution.endedAt, null)

  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => typeof records(host)[0].handoff.endedAt === 'number')
  assert.equal(host.subagents.capacityOf(root).running, 0, 'the host end evidence released the slot')
  const record = records(host)[0]
  assert.equal(record.status, 'waiting-lead')
  assert.equal(record.result.version, 0)
  assert.equal(record.execution.history[0].outcome, 'handoff')
  assert.equal(record.execution.history[0].executionId, receipt.execution_id)
  assert.equal(receipt.delegation_id, 'd-1')
})

test('a resume at full capacity is queued as waiting-capacity, keeps its child session and drains on capacity release', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  const first = await host.callTool('Agent', { ...AGENT_ARGS, name: 'first-worker' }, root)
  const firstChild = host.activations[0].child
  await host.callTool('AgentControl', { action: 'handoff', question: 'Decide.' }, firstChild)
  host.settleChild(firstChild.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => typeof records(host)[0].handoff.endedAt === 'number')
  assert.equal(host.subagents.capacityOf(root).running, 0)

  const blocker = await host.callTool('Agent', { ...AGENT_ARGS, name: 'blocker' }, root)
  assert.equal(blocker.status, 'running')
  assert.equal(host.subagents.capacityOf(root).running, 1)

  const queued = await host.callTool('AgentControl', { action: 'resume', delegation_id: first.delegation_id, message: 'Go ahead.' }, root)
  assert.equal(queued.state, 'queued')
  assert.equal(queued.status, 'waiting-capacity')
  assert.equal(queued.wait_reason, 'capacity')
  assert.equal(host.messageCalls.length, 0, 'no message was sent while the tree is at capacity')
  const waiting = records(host).find(record => record.delegationId === first.delegation_id)
  assert.equal(waiting.status, 'waiting-capacity')
  assert.equal(waiting.resumeQueue.length, 1)
  assert.equal(waiting.execution.id, first.execution_id, 'no new execution id until it actually starts')
  assert.equal(waiting.delivery.state, 'pending-delivery', 'queued is not received')
  assert.equal(waiting.resumeQueue[0].message, 'Go ahead.', 'the queued message text is kept while pending')

  // A queued resume can be withdrawn without closing the delegation or losing
  // the child session and its waiting-lead state; the extra message text is cleared.
  const cancel = await host.callTool('AgentControl', { action: 'cancel', delegation_id: first.delegation_id }, root)
  assert.equal(cancel.state, 'cancelled')
  assert.equal(cancel.cancellation, 'queued-resume')
  const withdrawn = records(host).find(record => record.delegationId === first.delegation_id)
  assert.equal(withdrawn.status, 'waiting-lead')
  assert.equal(withdrawn.resumeQueue.length, 0)
  assert.equal(withdrawn.childSessionId, firstChild.id)
  assert.equal(withdrawn.delivery.state, 'received', 'the previous delivery state is restored')

  // Queue it again; freeing the slot pumps the ready FIFO and sends the message
  // to the existing child session (cold resume through sendMessage).
  const again = await host.callTool('AgentControl', { action: 'resume', delegation_id: first.delegation_id, message: 'Now go.' }, root)
  assert.equal(again.state, 'queued')
  host.settleActivation(1, completed('blocker done'))
  await host.waitFor(() => records(host).find(record => record.delegationId === 'd-2').result.version === 1)
  await host.waitFor(() => host.messageCalls.length === 1)
  const sent = host.messageCalls[0]
  assert.equal(sent.targetId, firstChild.id)
  assert.equal(sent.coldResume, true)
  assert.match(sent.content[0].text, /Now go\./)
  const running = records(host).find(record => record.delegationId === first.delegation_id)
  assert.equal(running.status, 'running')
  assert.equal(running.execution.attempt, 2)
  assert.equal(running.resumeQueue.length, 0)
  assert.equal(running.delivery.state, 'received')
  assert.equal(running.delivery.messageId, sent.messageId)
  assert.equal(JSON.stringify(running).includes('Now go.'), false, 'the extra stored message text is cleared after acceptance')
  assert.equal(running.execution.nativeRunId, host.activations[2].runId, 'the new native run is correlated')
})

test('resume revalidates the model authorization and rejects an unauthorized route', async () => {
  const host = await loadedHost()
  host.setModelAllowlist([{ provider: 'fake-provider', model: 'fake-model' }, { provider: 'fake-provider', model: 'fast-model' }])
  host.setRoleFile('project', 'reviewer.md', '---\nname: reviewer\ndescription: Reviews work.\ntools: [read]\nmodel: fake-provider/fast-model\n---\nReview carefully.')
  const role = (await host.callTool('AgentControl', { action: 'roles' }, host.root)).roles.find(item => item.name === 'reviewer')
  await host.ctx.subagentLite.approveRoleTrust({ roleName: 'reviewer', fingerprint: role.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'reviewer-a' }, host.root)
  const child = host.activations[0].child
  await host.callTool('AgentControl', { action: 'handoff', question: 'Continue?' }, child)
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => typeof records(host)[0].handoff.endedAt === 'number')

  host.setModelAllowlist([{ provider: 'fake-provider', model: 'fake-model' }])
  const before = host.facts()
  await expectLiteError(
    host.callTool('AgentControl', { action: 'resume', delegation_id: receipt.delegation_id, message: 'yes' }, host.root),
    'MODEL_NOT_ALLOWED',
    /allowed/i,
  )
  assert.equal(host.startCalls.length, 1, 'the unauthorized model route did not start a new execution')
  assert.equal(host.facts().notifications, before.notifications)
  assert.equal(records(host)[0].status, 'waiting-lead')
})
