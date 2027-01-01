import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, completed, loadedHost, notificationText, restart, settle } from './support.js'

function recordOf(host, delegationId) {
  return host.storage.records('delegations').find(record => record.delegationId === delegationId)
}

async function capabilitiesOf(host) {
  const api = host.ctx.subagentLite
  assert.ok(api !== undefined, 'the host-side user API is provided')
  return api.capabilities()
}

test('a managed host publishes a bounded capability snapshot with no notices', async () => {
  const host = await loadedHost({ teams: true })
  const snapshot = await capabilitiesOf(host)
  assert.equal(snapshot.mode, 'managed')
  assert.equal(snapshot.critical.every(item => item.ok === true), true)
  assert.equal(snapshot.optional.find(item => item.id === 'teams').ok, true)
  assert.deepEqual(snapshot.notices, [])
  assert.equal(snapshot.auto_stop_allowed, true)
  const status = await host.callTool('AgentControl', { action: 'status' }, host.root)
  assert.equal(status.capabilities.mode, 'managed')
  assert.deepEqual(status.notices, [])
})

test('missing critical capabilities keep the native entry and surface explicit notices', async () => {
  const cases = [
    ['no subagents service', { subagents: false }, 'subagents'],
    ['no continuable spawn provider', { provider: { name: 'spawn', continuable: false, inheritsParentContext: false, capabilities: { agentOptions: false, agentPreset: false, depthLimit: false } } }, 'subagents'],
    ['storage open failure', { storage: { openError: Object.assign(new Error('backend unavailable'), { name: 'StorageError', code: 'backend-not-found' }) } }, 'storage'],
  ]
  for (const [label, options, capability] of cases) {
    const host = await loadedHost(options)
    assert.equal(host.hasTool('Agent'), false, `${label}: no managed tools`)
    assert.equal(host.hasTool('AgentControl'), false, `${label}: no managed control tool`)
    const snapshot = await host.ctx.subagentLite.capabilities()
    assert.equal(snapshot.mode, 'degraded', `${label}: degraded mode is reported`)
    assert.equal(snapshot.critical.find(item => item.id === capability).ok, false, `${label}: the missing capability is named`)
    assert.equal(snapshot.notices.some(notice => notice.capability === capability), true, `${label}: a notice names the missing capability`)
    assert.equal(snapshot.auto_stop_allowed, false, `${label}: no auto-stop without critical capabilities`)
    if (host.subagents !== undefined) {
      assert.equal(host.visibleToolNames(host.root).includes('subagent'), true, `${label}: native creation stays available`)
    }
  }
})

test('a missing Teams board disables only task binding and says so', async () => {
  const host = await loadedHost({ teams: false })
  const snapshot = await capabilitiesOf(host)
  assert.equal(snapshot.mode, 'managed', 'ordinary delegation still works')
  assert.equal(snapshot.optional.find(item => item.id === 'teams').ok, false)
  assert.equal(snapshot.notices.some(notice => notice.code === 'TEAMS_UNAVAILABLE'), true)
  const ordinary = await host.callTool('Agent', AGENT_ARGS, host.root)
  assert.equal(ordinary.status, 'running')
  await assert.rejects(
    host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-1' }, host.root),
    (error) => {
      assert.equal(error.code, 'TEAMS_UNAVAILABLE')
      return true
    },
  )
})

test('insufficient monitoring signals disable auto-stop without disabling delegation', async () => {
  const host = await loadedHost({ optionalCapabilities: { monitoring: false } })
  const snapshot = await capabilitiesOf(host)
  assert.equal(snapshot.mode, 'managed')
  assert.equal(snapshot.auto_stop_allowed, false, 'T07 must not enable auto-stop')
  assert.equal(snapshot.notices.some(notice => notice.code === 'MONITORING_SIGNALS_INSUFFICIENT'), true)
  const receipt = await host.callTool('Agent', AGENT_ARGS, host.root)
  assert.equal(receipt.status, 'running')
})

test('missing UI slots only disable the panel enhancement', async () => {
  const host = await loadedHost({ optionalCapabilities: { uiSlots: false } })
  const snapshot = await capabilitiesOf(host)
  assert.equal(snapshot.mode, 'managed')
  assert.equal(snapshot.optional.find(item => item.id === 'ui-slots').ok, false)
  assert.equal(snapshot.notices.some(notice => notice.code === 'UI_SLOTS_UNAVAILABLE'), true)
  const receipt = await host.callTool('Agent', AGENT_ARGS, host.root)
  assert.equal(receipt.status, 'running')
})

test('losing the spawn provider at runtime freezes accepted waiting work and never falls back to native execution', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  assert.equal(recordOf(host, 'd-2').status, 'waiting-capacity')
  const notificationsBefore = host.notifications.length

  host.setProvider(null)
  await host.waitFor(() => recordOf(host, 'd-2').status === 'frozen')
  const frozen = recordOf(host, 'd-2')
  assert.equal(frozen.frozen.reason, 'capability-lost')
  assert.equal(frozen.frozen.code, 'CAPABILITY_SUBAGENTS_UNAVAILABLE')
  assert.equal(host.storage.records('trees')[0].queue.length, 0, 'the frozen request leaves the ready FIFO')
  await host.waitFor(() => host.notifications.length === notificationsBefore + 1)
  const text = notificationText(host.notifications.at(-1))
  assert.match(text, /critical host capability/i)
  assert.match(text, /subagents/)
  assert.match(text, /native/i)

  // A new delegation is rejected; nothing silently becomes a native call.
  const before = host.facts()
  await assert.rejects(host.callTool('Agent', AGENT_ARGS, root), (error) => {
    assert.equal(error.code, 'CAPABILITY_UNAVAILABLE')
    return true
  })
  assert.equal(host.facts().activations, before.activations)
  assert.equal(host.visibleToolNames(root).includes('subagent'), false, 'managed mode still hides native creation')

  // Restoring the capability still requires the Lead to confirm the frozen work.
  host.setProvider({
    name: 'spawn',
    continuable: true,
    inheritsParentContext: false,
    capabilities: { agentOptions: true, agentPreset: true, depthLimit: true },
  })
  await settle()
  assert.equal(recordOf(host, 'd-2').status, 'frozen', 'recovery of the capability does not auto-unfreeze')
  host.settleActivation(0, completed('holder done'))
  await settle()
  assert.equal(host.activations.length, 1, 'the frozen request is not dispatched')

  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-2' }, root)
  assert.equal(confirmed.status, 'running')
  assert.equal(host.activations.length, 2)
})

test('a capability snapshot survives a restart without duplicating listeners or timers', async () => {
  const host = await loadedHost({ teams: true, manualTime: true })
  await capabilitiesOf(host)
  const listenersBefore = host.scheduler.pendingCount()
  await restart(host)
  const snapshot = await capabilitiesOf(host)
  assert.equal(snapshot.mode, 'managed')
  assert.equal(host.guardCount(), 2, 'one managed-mode guard and one role guard, never duplicated after re-enable')
  assert.equal(host.toolNames().filter(name => name === 'Agent').length, 1)
  assert.equal(host.toolNames().filter(name => name === 'AgentControl').length, 1)
  assert.equal(host.scheduler.pendingCount(), listenersBefore, 'no duplicated timers after re-enable')
  host.setProvider(null)
  await settle()
  const degradedSnapshot = await capabilitiesOf(host)
  assert.equal(degradedSnapshot.critical.find(item => item.id === 'subagents').ok, false)
  assert.equal(degradedSnapshot.auto_stop_allowed, false)
})
