import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, completed, loadedHost, settle } from './support.js'

/**
 * B1 follow-up: role hard constraints for SPAWN children must survive a plugin
 * unload through a Lite-owned agent preset, fail-closed. These tests pin the
 * seam the host exposes (a recorded preset id restored from its definition):
 * an unregistered derived preset must make the host refuse the cold resume
 * instead of reviving the child with wider grants.
 */

const LITE_PRESET_PREFIX = 'lite:'

function recordOf(host, delegationId) {
  return host.storage.records('delegations').find(record => record.delegationId === delegationId)
}

test('a Spawn child is created with the derived Lite preset and its session records it', async () => {
  const host = await loadedHost({ rootPreset: 'standard' })
  const receipt = await host.callTool('Agent', AGENT_ARGS, host.root)
  assert.equal(receipt.status, 'running')
  assert.equal(receipt.preset_protection, true, 'the receipt says the spawn child is preset-protected')
  assert.equal(receipt.preset_id, `${LITE_PRESET_PREFIX}standard`)

  const start = host.startCalls.at(-1)
  assert.equal(start.agentPreset, `${LITE_PRESET_PREFIX}standard`, 'startActivation carries the derived preset')
  assert.equal(host.presetOf(receipt.child_session_id), `${LITE_PRESET_PREFIX}standard`, 'the child session records it')

  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.preset.state, 'protected')
  assert.equal(record.preset.parentId, 'standard')
  assert.equal(record.preset.presetId, `${LITE_PRESET_PREFIX}standard`)

  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: receipt.delegation_id }, host.root)
  assert.equal(status.delegation.preset_protection, true)
  assert.equal(status.delegation.preset_id, `${LITE_PRESET_PREFIX}standard`)
})

test('after unload the derived preset is unregistered and a cold resume fails closed with no native start', async () => {
  const { apply } = await import('../index.js')
  const host = await loadedHost({ rootPreset: 'standard' })
  const receipt = await host.callTool('Agent', AGENT_ARGS, host.root)
  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.preset.state, 'protected')
  assert.deepEqual(host.litePresetIds(), [`${LITE_PRESET_PREFIX}standard`], 'only the derived preset is Lite-owned')
  host.settleActivation(0, completed('first pass done'))
  await host.waitFor(() => recordOf(host, receipt.delegation_id).result.version === 1)

  // Graceful plugin unload: the teardown effect unregisters the derived preset.
  await host.dispose()
  assert.deepEqual(host.litePresetIds(), [], 'unloading unregisters the Lite-owned preset')

  // A cold resume while unloaded must refuse, not revive the child wider.
  const child = [...host.agents.list()].find(agent => agent.id === receipt.child_session_id)
  assert.ok(child !== undefined, 'the child agent still exists')
  const before = host.facts()
  await assert.rejects(
    host.callNativeSendMessage(host.root, receipt.child_session_id, 'continue while unloaded'),
    (error) => {
      assert.match(error.message, /unavailable/i)
      return true
    },
  )
  const after = host.facts()
  assert.equal(after.activations, before.activations, 'no native execution started')
  assert.equal(after.messageCalls, before.messageCalls, 'no message was accepted')

  // Re-enabling registers the same derived id again, so the same child resumes.
  await apply(host.ctx)
  await settle()
  assert.deepEqual(host.litePresetIds(), [`${LITE_PRESET_PREFIX}standard`], 'the same deterministic id comes back')
  const resumed = await host.callTool('AgentControl', { action: 'resume', delegation_id: receipt.delegation_id, message: 'continue after re-enable' }, host.root)
  assert.equal(resumed.state, 'running')
  assert.equal(host.messageCalls.at(-1).targetId, receipt.child_session_id)
})

test('repeated enable/disable registers each derived preset once per lifecycle and never stacks definitions', async () => {
  const { apply } = await import('../index.js')
  const host = await loadedHost({ rootPreset: 'standard' })
  const receipt = await host.callTool('Agent', AGENT_ARGS, host.root)
  host.settleActivation(0, completed('done'))
  await host.waitFor(() => recordOf(host, receipt.delegation_id).result.version === 1)

  // Two more Spawns in the same lifecycle must not register the id again.
  await host.callTool('Agent', { ...AGENT_ARGS, task: 'second job' }, host.root)
  await host.callTool('Agent', { ...AGENT_ARGS, task: 'third job' }, host.root)
  assert.equal(host.presetRegistrationCount(`lite:standard`), 1, 'one registration for three Spawns')

  for (let cycle = 0; cycle < 4; cycle++) {
    await host.dispose()
    assert.deepEqual(host.litePresetIds(), [], `cycle ${cycle}: unload leaves no Lite preset mounted`)
    await apply(host.ctx)
    await settle()
    assert.deepEqual(host.litePresetIds(), [`lite:standard`], `cycle ${cycle}: exactly one definition comes back`)
  }
  // Five lifecycles (the first load plus four reloads), each registering once.
  assert.equal(host.presetRegistrationCount(`lite:standard`), 5, 'register ran once per lifecycle, never stacked')
  const definition = host.registeredPresets().find(entry => entry.id === 'lite:standard')
  assert.deepEqual(definition.plugins.map(row => row.id), ['tool-fs', 'tool-bash'], 'the parent rows are copied verbatim')
})

test('a host without preset support still delegates and records preset_protection false', async () => {
  const uncopyable = { id: 'standard', plugins: [{ id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', disabled: () => true }] }
  for (const [label, options] of [
    ['no agent preset registry', { rootPreset: 'standard', agentPresets: false }],
    ['no configEditor', { rootPreset: 'standard', configEditor: false }],
    ['a preset-free root', { rootPreset: null }],
    ['rows that cannot be copied verbatim', { rootPreset: 'standard', rootPresetPlugins: uncopyable.plugins }],
    ['a parent preset with no rows', { rootPreset: 'standard', rootPresetPlugins: [] }],
  ]) {
    const host = await loadedHost(options)
    const receipt = await host.callTool('Agent', AGENT_ARGS, host.root)
    assert.equal(receipt.status, 'running', `${label}: the delegation still runs`)
    assert.equal(receipt.preset_protection, false, `${label}: it is surfaced as unprotected`)
    assert.equal(receipt.preset_state, 'unprotected')
    assert.equal(typeof receipt.preset_unprotected_reason, 'string', `${label}: the reason is recorded`)
    if (label === 'rows that cannot be copied verbatim') {
      // The degrade must name the real cause, not "not declared in the profile".
      assert.match(receipt.preset_unprotected_reason, /cannot be copied verbatim/)
    }
    if (label === 'a parent preset with no rows') {
      assert.match(receipt.preset_unprotected_reason, /declares no plugin rows/)
    }
    assert.equal(host.startCalls.at(-1).agentPreset, undefined, `${label}: no preset is passed`)
    assert.equal(recordOf(host, receipt.delegation_id).preset.state, 'unprotected')
  }
})

test('a Fork is never claimed as preset-protected and carries the bounded warning', async () => {
  const host = await loadedHost({ rootPreset: 'standard' })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, inherit_context: true }, host.root)
  assert.equal(receipt.status, 'running')
  assert.equal(receipt.preset_protection, false, 'a Fork is not preset-protected')
  assert.equal(receipt.preset_state, 'fork-gap')
  assert.equal(host.startCalls.at(-1).agentPreset, undefined, 'no preset is passed to the fork provider')
  assert.equal(host.startCalls.at(-1).provider, 'fork')
  assert.equal(typeof receipt.fork_protection_warning, 'string')
  assert.match(receipt.fork_protection_warning, /cannot carry the Lite preset/)
  assert.match(receipt.fork_protection_warning, /may run wider than its role/)

  // The same warning is visible through status and result, not just the receipt.
  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: receipt.delegation_id }, host.root)
  assert.equal(status.delegation.fork_protection_warning, receipt.fork_protection_warning)
  host.settleActivation(0, completed('fork done'))
  await host.waitFor(() => recordOf(host, receipt.delegation_id).result.version === 1)
  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: receipt.delegation_id }, host.root)
  assert.equal(result.fork_protection_warning, receipt.fork_protection_warning)
})

test('the capability snapshot names preset protection as available or unavailable with a reason', async () => {
  const supported = await loadedHost({ rootPreset: 'standard' })
  const available = await supported.ctx.subagentLite.capabilities()
  assert.equal(available.mode, 'managed')
  assert.equal(available.preset_protection.available, true, 'the seam is available when the host has the registry')
  assert.equal(available.optional.find(item => item.id === 'preset-protection').ok, true)
  assert.deepEqual(available.notices.filter(notice => notice.capability === 'preset-protection'), [])

  const registryless = await loadedHost({ rootPreset: 'standard', agentPresets: false })
  const unavailable = await registryless.ctx.subagentLite.capabilities()
  assert.equal(unavailable.mode, 'managed', 'managed mode still works')
  assert.equal(unavailable.preset_protection.available, false)
  assert.match(unavailable.preset_protection.detail, /agent-preset registry/)
  const notice = unavailable.notices.find(item => item.capability === 'preset-protection')
  assert.ok(notice !== undefined, 'the gap is a notice, not a silent fact')
  assert.equal(notice.code, 'PRESET_PROTECTION_UNAVAILABLE')
  assert.equal(notice.severity, 'warning')

  const control = await registryless.callTool('AgentControl', { action: 'status' }, registryless.root)
  assert.equal(control.capabilities.preset_protection.available, false, 'AgentControl status carries it too')
})
