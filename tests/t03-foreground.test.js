import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, completed, expectLiteError, loadedHost, notificationText } from './support.js'

test('foreground delegation returns the final result synchronously and is not notified again', async () => {
  const host = await loadedHost()
  const root = host.root

  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'foreground-worker', run_in_background: false }, root)
  await host.waitFor(() => host.activations.length === 1)
  assert.equal(host.notifications.length, 0)

  host.settleActivation(0, completed('All reviewed.'))
  const receipt = await pending

  assert.equal(receipt.delegation_id, 'd-1')
  assert.equal(receipt.status, 'pending-acceptance')
  assert.equal(receipt.background, false)
  assert.equal(receipt.outcome, 'success')
  assert.equal(receipt.result_version, 1)
  assert.equal(receipt.stop_reason, 'completed')
  assert.match(receipt.summary, /All reviewed\./)
  assert.equal(receipt.member_name, 'foreground-worker')
  assert.equal(receipt.child_session_id, host.activations[0].child.id)
  assert.equal(receipt.next_actor, 'lead')

  // The tool return is the one terminal delivery; nothing is also notified.
  assert.equal(host.notifications.length, 0)
  const record = host.storage.records('delegations')[0]
  assert.equal(record.request.runInBackground, false)
  assert.equal(record.result.version, 1)
  assert.equal(record.result.notification, 'received')

  // A duplicate settlement cannot deliver or rewrite a second result.
  host.rejectActivation(0, new Error('late signal'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.notifications.length, 0)
  assert.equal(host.storage.records('delegations')[0].result.version, 1)
})

test('a foreground wait is not interrupted by progress messages', async () => {
  const host = await loadedHost()
  const root = host.root
  let settled = false
  const pending = host.callTool('Agent', { ...AGENT_ARGS, run_in_background: false }, root)
    .then(receipt => { settled = true; return receipt })

  await host.waitFor(() => host.activations.length === 1)
  const child = host.activations[0].child
  await host.subagents.sendMessage(child, root.id, [{ type: 'text', text: 'progress: half done' }], { signal: host.signal })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(settled, false, 'a progress message does not end the foreground wait')
  assert.equal(host.notifications.length, 0)
  assert.equal(root.steers.length, 1, 'the progress message still reached the Lead inbox')
  assert.equal(host.storage.records('delegations')[0].status, 'running')

  host.settleActivation(0, completed('Finished after progress.'))
  const receipt = await pending
  assert.equal(settled, true)
  assert.equal(receipt.outcome, 'success')
  assert.match(receipt.summary, /Finished after progress\./)
  assert.equal(host.notifications.length, 0)
})

test('a foreground failure returns the real diagnostic once without a notification', async () => {
  const host = await loadedHost()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, run_in_background: false }, host.root)
  await host.waitFor(() => host.activations.length === 1)
  host.settleActivation(0, { output: [], stopReason: 'error', diagnostic: 'provider failed (code: RATE_LIMIT)' })

  const receipt = await pending
  assert.equal(receipt.status, 'failed')
  assert.equal(receipt.outcome, 'failure')
  assert.equal(receipt.stop_reason, 'error')
  assert.match(receipt.diagnostic, /RATE_LIMIT/)
  assert.equal(host.notifications.length, 0)
  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, host.root)
  assert.equal(result.state, 'final')
  assert.equal(result.outcome, 'failure')
})

test('foreground delegation at capacity returns an immediate background conversion receipt', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  const background = await host.callTool('Agent', { ...AGENT_ARGS, name: 'slot-holder' }, root)
  assert.equal(background.status, 'running')

  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'blocked-foreground', run_in_background: false }, root)
  assert.equal(receipt.delegation_id, 'd-2')
  assert.equal(receipt.status, 'waiting-capacity')
  assert.equal(receipt.background, true)
  assert.equal(receipt.converted_to_background, true)
  assert.equal(receipt.queue_reason, 'waiting-capacity')
  assert.equal(receipt.next_actor, 'lite')
  assert.match(receipt.message, /converted to background/i)
  assert.equal(receipt.member_name, undefined)
  assert.equal(host.activations.length, 1, 'no second child is created while the tree is full')
  assert.equal(host.notifications.length, 0, 'the conversion itself is not a result notification')
  const queued = host.storage.records('delegations').find(record => record.delegationId === 'd-2')
  assert.equal(queued.status, 'waiting-capacity')
  assert.equal(queued.request.foregroundConverted.reason, 'waiting-capacity')

  // The converted request later runs and delivers its result once as a
  // background notification (there is no foreground waiter left).
  host.settleActivation(0, completed('slot-holder done'))
  await host.waitFor(() => host.activations.length === 2)
  host.settleActivation(1, completed('converted work done'))
  await host.waitFor(() => host.notifications.length === 2)
  assert.match(notificationText(host.notifications[1]), /converted work done/)
})

test('background results are still delivered exactly once when a foreground delegation is also present', async () => {
  const host = await loadedHost()
  const root = host.root
  const background = await host.callTool('Agent', { ...AGENT_ARGS, name: 'background-worker' }, root)
  assert.equal(background.background, true)

  host.settleActivation(0, completed('Background done.'))
  await host.waitFor(() => host.notifications.length === 1)
  assert.match(notificationText(host.notifications[0]), /Background done\./)

  const foreground = host.callTool('Agent', { ...AGENT_ARGS, name: 'foreground-worker', run_in_background: false }, root)
  await host.waitFor(() => host.activations.length === 2)
  host.settleActivation(1, completed('Foreground done.'))
  const receipt = await foreground

  assert.equal(receipt.outcome, 'success')
  assert.equal(host.notifications.length, 1, 'only the background delegation notified the Lead')
  assert.equal(notificationText(host.notifications[0]).includes('Foreground done.'), false)
})

test('a task-bound request without the Teams board is rejected without side effects', async () => {
  const host = await loadedHost()
  const before = host.facts()
  await expectLiteError(
    host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-1', run_in_background: false }, host.root),
    'TEAMS_UNAVAILABLE',
    /team|board/i,
  )
  assert.deepEqual(host.facts(), before)
  assert.deepEqual(host.storage.records('delegations'), [])
})
