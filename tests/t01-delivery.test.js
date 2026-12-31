import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, failed, loadedHost, notificationText } from './support.js'

test('a background result is delivered to the Lead exactly once and sanitized', async () => {
  const host = await loadedHost()
  const root = host.root
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker-a' }, root)
  assert.equal(receipt.background, true)
  assert.equal(host.notifications.length, 0)

  const secret = 'sk-live-abcdef1234567890'
  host.settleActivation(0, {
    output: [
      { type: 'text', text: `Review complete. Provider key ${secret} was used.` },
      { type: 'reasoning', text: 'PRIVATE REASONING TRACE' },
      { type: 'text', text: 'No regressions found.' },
    ],
    stopReason: 'completed',
  })
  await host.waitFor(() => host.notifications.length === 1)

  const note = host.notifications[0]
  assert.equal(note.to, root.id)
  const text = notificationText(note)
  assert.match(text, /Review complete\./)
  assert.match(text, /No regressions found\./)
  assert.match(text, /d-1/)
  assert.equal(text.includes('sk-live-abcdef1234567890'), false)
  assert.equal(text.includes('PRIVATE REASONING TRACE'), false)
  assert.match(text, /redacted/i)
  assert.equal(note.message.role, 'user')
  assert.equal(note.message.source.kind, 'subagent-lite')
  assert.equal(typeof note.message.id, 'string')
  assert.ok(note.message.id.length > 0)

  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'pending-acceptance')
  assert.equal(record.result.version, 1)
  assert.equal(record.result.outcome, 'success')
  assert.equal(record.result.notification, 'received')
  assert.equal(record.result.stopReason, 'completed')
  assert.equal(record.result.summary.includes(secret), false)
  assert.equal(record.task.text, null, 'the extra prompt copy is cleared after delivery')

  // A later settlement attempt cannot create a second delivery.
  host.rejectActivation(0, new Error('late failure'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.notifications.length, 1)

  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, root)
  assert.equal(result.state, 'final')
  assert.equal(result.outcome, 'success')
  assert.equal(result.result_version, 1)
  assert.equal(result.stop_reason, 'completed')
  assert.match(result.summary, /Review complete\./)

  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, root)
  assert.equal(status.delegation.status, 'pending-acceptance')
  assert.equal(status.delegation.next_actor, 'lead')
})

test('a background failure is delivered once with an investigable, sanitized error', async () => {
  const host = await loadedHost()
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker-a' }, root)

  host.settleActivation(0, failed(
    'Subagent failure (code: RATE_LIMIT; HTTP status: 429); leaked token sk-live-abcdef1234567890',
  ))
  await host.waitFor(() => host.notifications.length === 1)

  const text = notificationText(host.notifications[0])
  assert.match(text, /fail/i)
  assert.match(text, /RATE_LIMIT/)
  assert.equal(text.includes('sk-live-abcdef1234567890'), false)

  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, root)
  assert.equal(result.state, 'final')
  assert.equal(result.outcome, 'failure')
  assert.equal(result.stop_reason, 'error')
  assert.match(result.diagnostic, /RATE_LIMIT/)
  assert.equal(result.diagnostic.includes('sk-live-abcdef1234567890'), false)

  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, root)
  assert.equal(status.delegation.status, 'failed')
  assert.equal(status.delegation.next_actor, 'lead')
  assert.equal(host.notifications.length, 1)
})

test('a rejected activation result becomes one sanitized failure delivery', async () => {
  const host = await loadedHost()
  await host.callTool('Agent', AGENT_ARGS, host.root)

  host.rejectActivation(0, Object.assign(
    new Error('socket reset; api_key=sk-live-abcdef1234567890'),
    { code: 'ECONNRESET' },
  ))
  await host.waitFor(() => host.notifications.length === 1)

  const text = notificationText(host.notifications[0])
  assert.match(text, /ECONNRESET/)
  assert.equal(text.includes('sk-live-abcdef1234567890'), false)

  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, host.root)
  assert.equal(result.state, 'final')
  assert.equal(result.outcome, 'failure')
  assert.match(result.diagnostic, /ECONNRESET/)
  assert.equal(host.notifications.length, 1)
})

test('background notification and stored summary stay bounded', async () => {
  const host = await loadedHost()
  await host.callTool('Agent', AGENT_ARGS, host.root)

  host.settleActivation(0, { output: [{ type: 'text', text: 'x'.repeat(50_000) }], stopReason: 'completed' })
  await host.waitFor(() => host.notifications.length === 1)

  const text = notificationText(host.notifications[0])
  assert.ok(text.length <= 4500, `notification length ${text.length}`)
  const record = host.storage.records('delegations')[0]
  assert.ok(record.result.summary.length <= 2000, `summary length ${record.result.summary.length}`)
  assert.ok(record.result.summary.endsWith('…'))
})

test('foreground waits are accepted and wait for the final result synchronously', async () => {
  const host = await loadedHost()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, run_in_background: false }, host.root)
  await host.waitFor(() => host.activations.length === 1)
  assert.equal(host.startCalls.length, 1)
  assert.equal(host.notifications.length, 0)
  host.settleActivation(0, { output: [{ type: 'text', text: 'Foreground done.' }], stopReason: 'completed' })
  const receipt = await pending
  assert.equal(receipt.background, false)
  assert.equal(receipt.outcome, 'success')
  assert.equal(host.notifications.length, 0)
})
