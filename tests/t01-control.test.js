import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, expectLiteError, loadedHost } from './support.js'

test('roles lists bounded built-in role metadata without role instructions', async () => {
  const host = await loadedHost()
  const receipt = await host.callTool('AgentControl', { action: 'roles' }, host.root)

  assert.equal(receipt.action, 'roles')
  assert.equal(receipt.state, 'ok')
  assert.equal(receipt.roles.length, 1)
  const role = receipt.roles[0]
  assert.equal(role.name, 'general-purpose')
  assert.equal(role.source, 'builtin')
  assert.equal(role.available, true)
  assert.ok(typeof role.description === 'string' && role.description.length > 0)
  assert.ok(role.description.length <= 240)
  assert.equal(Object.hasOwn(role, 'instructions'), false)
  assert.equal(host.storage.records('delegations').length, 0)
  assert.equal(host.startCalls.length, 0)
})

test('status reports the real state and next actor for a running delegation', async () => {
  const host = await loadedHost()
  const root = host.root
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker-a' }, root)

  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: receipt.delegation_id }, root)

  assert.equal(status.action, 'status')
  assert.equal(status.state, 'ok')
  const item = status.delegation
  assert.equal(item.delegation_id, 'd-1')
  assert.equal(item.role, 'general-purpose')
  assert.equal(item.lifetime, 'temporary')
  assert.equal(item.status, 'running')
  assert.equal(item.next_actor, 'subagent')
  assert.equal(item.member_name, 'worker-a')
  assert.equal(item.child_session_id, receipt.child_session_id)
  assert.equal(item.execution_id, receipt.execution_id)
  assert.ok(typeof item.next_step === 'string' && item.next_step.length > 0)

  const list = await host.callTool('AgentControl', { action: 'status' }, root)
  assert.equal(list.delegations.length, 1)
  assert.equal(list.delegations[0].delegation_id, 'd-1')
  assert.equal(list.truncated, false)
  assert.equal(list.total, 1)
})

test('status list output is bounded while totals stay truthful', async () => {
  const host = await loadedHost({ capacityLimit: 100 })
  const root = host.root
  for (let index = 1; index <= 23; index++) {
    await host.callTool('Agent', { ...AGENT_ARGS, name: `worker-${index}` }, root)
  }
  const list = await host.callTool('AgentControl', { action: 'status' }, root)
  assert.equal(list.delegations.length, 20)
  assert.equal(list.truncated, true)
  assert.equal(list.total, 23)
  const ids = new Set(list.delegations.map(item => item.delegation_id))
  assert.equal(ids.size, 20)
  for (const item of list.delegations) {
    assert.equal(typeof item.status, 'string')
    assert.equal(typeof item.next_actor, 'string')
  }
})

test('status and result for a delegation in another tree are denied', async () => {
  const host = await loadedHost({ roots: 2, capacityLimit: 100 })
  const [rootA, rootB] = host.roots
  const a = await host.callTool('Agent', AGENT_ARGS, rootA)

  for (const action of ['status', 'result']) {
    await expectLiteError(
      host.callTool('AgentControl', { action, delegation_id: a.delegation_id }, rootB),
      'CROSS_TREE_DENIED',
      /tree/i,
    )
  }

  // Delegation ids are tree-local; the other tree starts at d-1 again.
  const b = await host.callTool('Agent', AGENT_ARGS, rootB)
  assert.equal(b.delegation_id, 'd-1')
  assert.notEqual(b.child_session_id, a.child_session_id)

  const again = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, rootA)
  assert.equal(again.delegation.child_session_id, a.child_session_id)
})

test('result distinguishes unfinished, unavailable, unknown and final outcomes', async () => {
  const unfinishedHost = await loadedHost()
  await unfinishedHost.callTool('Agent', AGENT_ARGS, unfinishedHost.root)
  const unfinished = await unfinishedHost.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, unfinishedHost.root)
  assert.equal(unfinished.state, 'unfinished')
  assert.equal(unfinished.next_actor, 'subagent')
  assert.match(unfinished.message, /not.*final|unfinished/i)

  const missing = await unfinishedHost.callTool('AgentControl', { action: 'result', delegation_id: 'd-99' }, unfinishedHost.root)
  assert.equal(missing.state, 'unavailable')
  assert.match(missing.message, /not found|no delegation/i)

  const unknownHost = await loadedHost()
  unknownHost.storage.failNextWrite({ table: 'delegations', mode: 'unknown', apply: true })
  await unknownHost.callTool('Agent', AGENT_ARGS, unknownHost.root)
  const unknown = await unknownHost.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, unknownHost.root)
  assert.equal(unknown.state, 'unknown')
  assert.equal(unknown.next_actor, 'lead')

  const finalHost = await loadedHost()
  await finalHost.callTool('Agent', AGENT_ARGS, finalHost.root)
  finalHost.settleActivation(0, { output: [{ type: 'text', text: 'All reviewed.' }], stopReason: 'completed' })
  await finalHost.waitFor(() => finalHost.notifications.length === 1)
  const final = await finalHost.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, finalHost.root)
  assert.equal(final.state, 'final')
  assert.equal(final.outcome, 'success')
  assert.equal(final.result_version, 1)
  assert.equal(final.stop_reason, 'completed')
  assert.match(final.summary, /All reviewed\./)
})

test('AgentControl management actions validate their required fields and change nothing on misuse', async () => {
  const host = await loadedHost()
  const root = host.root
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker-a' }, root)

  const before = host.facts()
  await expectLiteError(host.callTool('AgentControl', { action: 'stop', delegation_id: receipt.delegation_id }, root), 'INVALID_ARGUMENT', /execution_id/)
  await expectLiteError(host.callTool('AgentControl', { action: 'accept', delegation_id: receipt.delegation_id }, root), 'INVALID_ARGUMENT', /result_version/)
  await expectLiteError(host.callTool('AgentControl', { action: 'close', delegation_id: receipt.delegation_id }, root), 'NOT_CLOSABLE', /running|successful|closable/i)
  await expectLiteError(host.callTool('AgentControl', { action: 'handoff', delegation_id: receipt.delegation_id, question: 'x' }, root), 'SUBAGENT_ONLY', /subagent/i)
  await expectLiteError(host.callTool('AgentControl', { action: 'stop', delegation_id: receipt.delegation_id, execution_id: 'r-9-9' }, root), 'STALE_EXECUTION', /execution/i)
  assert.deepEqual(host.facts(), before, 'misused management actions have no side effects')
  assert.equal(host.storage.records('delegations').length, 1)
  assert.equal(host.interruptCalls.length, 0)

  const cancel = await host.callTool('AgentControl', { action: 'cancel', delegation_id: receipt.delegation_id }, root)
  assert.equal(cancel.state, 'not-cancelled')
  assert.equal(cancel.status, 'running')
  assert.equal(host.interruptCalls.length, 0, 'cancel never becomes a stop')
  assert.deepEqual(host.facts(), before, 'a cancel race changes nothing')

  await expectLiteError(host.callTool('AgentControl', { action: 'explode' }, root), 'INVALID_ACTION', /explode/)
  await expectLiteError(host.callTool('AgentControl', {}, root), 'INVALID_ARGUMENT', /action/i)
  await expectLiteError(host.callTool('AgentControl', { action: 'result' }, root), 'INVALID_ARGUMENT', /delegation_id/i)
  await expectLiteError(host.callTool('AgentControl', { action: 'status', delegation_id: 'd-404' }, root), 'DELEGATION_NOT_FOUND', /d-404/)
})

test('a subagent cannot use AgentControl management or queries', async () => {
  const host = await loadedHost()
  const child = host.addSubagent({ parent: host.root, name: 'worker-a' })
  for (const action of ['roles', 'status', 'result']) {
    await expectLiteError(
      host.callTool('AgentControl', { action, delegation_id: 'd-1' }, child),
      'LEAD_ONLY',
      /tree root|Lead/i,
    )
  }
  assert.equal(host.storage.records('delegations').length, 0)
})
