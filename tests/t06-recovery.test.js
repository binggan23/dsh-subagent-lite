import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, completed, loadedHost, restart, settle } from './support.js'

function recordOf(host, delegationId) {
  return host.storage.records('delegations').find(record => record.delegationId === delegationId)
}

test('a restart does not auto-start a provably unstarted request; the Lead confirms it in a batch', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const queued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  assert.equal(queued.status, 'waiting-capacity')
  const before = host.facts()

  await restart(host)
  const freshRoot = host.root
  assert.equal(host.facts().startCalls, before.startCalls, 'startup does not dispatch')
  assert.equal(host.facts().activations, before.activations)

  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-2' }, freshRoot)
  assert.equal(status.delegation.recovery.category, 'unstarted')
  assert.equal(status.delegation.recovery.state, 'pending-confirmation')
  assert.equal(status.delegation.recovery.requires, 'lead-confirmation')
  assert.ok(Array.isArray(status.delegation.recovery.evidence), 'the Lead sees the dispatch evidence')
  assert.equal(typeof status.delegation.recovery.verify, 'string')

  // Capacity frees up: the previous process's request must still wait for the Lead.
  host.settleChild(host.activations[0].child.id, completed('holder done'))
  await settle()
  assert.equal(host.facts().startCalls, before.startCalls, 'capacity alone never re-dispatches pre-restart work')
  assert.equal(host.activations.length, 1)

  // A batch confirmation of provably-unstarted requests re-enters them with a new ready time.
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_ids: ['d-2'] }, freshRoot)
  assert.equal(confirmed.action, 'resume')
  assert.equal(confirmed.state, 'confirmed')
  assert.equal(confirmed.confirmed.length, 1)
  assert.equal(confirmed.confirmed[0].delegation_id, 'd-2')
  await host.waitFor(() => host.activations.length === 2)
  await host.waitFor(() => recordOf(host, 'd-2').status === 'running')
  assert.equal(host.activations.length, 2, 'exactly one new child was created')
  const record = recordOf(host, 'd-2')
  assert.equal(record.recovery.state, 'confirmed')
  assert.equal(record.recovery.confirmedBy, 'lead')
  assert.equal(record.recovery.category, 'unstarted')
})

test('batch confirmation refuses requests that are not provably unstarted and changes nothing', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  await restart(host)
  const freshRoot = host.root
  const before = host.facts()
  await assert.rejects(
    host.callTool('AgentControl', { action: 'resume', delegation_ids: ['d-1', 'd-2'] }, freshRoot),
    (error) => {
      assert.equal(error.code, 'NOT_BATCH_CONFIRMABLE')
      assert.match(error.message, /d-1/)
      return true
    },
  )
  assert.deepEqual(host.facts(), before, 'a rejected batch has no side effects')
  assert.equal(recordOf(host, 'd-2').recovery.state, 'pending-confirmation')
  assert.equal(recordOf(host, 'd-2').status, 'waiting-capacity')
})

test('an individually confirmed unstarted request revalidates and re-enters the queue with a new ready time', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const queued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  const oldReadyAt = queued.ready_at
  await restart(host)
  const freshRoot = host.root
  host.clock.advance(1000)
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-2' }, freshRoot)
  assert.equal(confirmed.action, 'resume')
  assert.equal(confirmed.state, 'queued')
  assert.equal(confirmed.status, 'waiting-capacity')
  const record = recordOf(host, 'd-2')
  assert.equal(record.recovery.state, 'confirmed')
  assert.equal(record.recovery.confirmedBy, 'lead')
  assert.equal(record.waitReason.readyAt > oldReadyAt, true, 'the confirmed request gets a new ready time, not its old priority')
  const tree = host.storage.records('trees')[0]
  const entry = tree.queue.find(item => item.delegationId === 'd-2')
  assert.equal(entry.readyAt, record.waitReason.readyAt)
})

test('a confirmed unstarted request whose role or project no longer validates stays frozen for the Lead', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  await restart(host)
  const freshRoot = host.root
  host.setProjectRoot('/fake/other-project')
  await assert.rejects(
    host.callTool('AgentControl', { action: 'resume', delegation_ids: ['d-2'] }, freshRoot),
    (error) => {
      assert.equal(error.code, 'PROJECT_CHANGED')
      return true
    },
  )
  const record = recordOf(host, 'd-2')
  assert.equal(record.status, 'frozen')
  assert.equal(record.frozen.reason, 'project-changed')
  assert.equal(record.recovery.state, 'pending-confirmation', 'a failed revalidation does not count as confirmation')
})

test('a frozen delegation still requires Lead confirmation after a restart and revalidates', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  host.setProjectRoot('/fake/other-project')
  host.clock.advance(5 * 60 * 1000)
  await host.waitFor(() => recordOf(host, 'd-2').status === 'frozen')
  assert.equal(recordOf(host, 'd-2').frozen.reason, 'project-changed')

  await restart(host)
  const freshRoot = host.root
  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-2' }, freshRoot)
  assert.equal(status.delegation.status, 'frozen')
  assert.equal(status.delegation.recovery.category, 'unstarted')
  assert.equal(status.delegation.recovery.state, 'pending-confirmation')
  assert.equal(host.facts().startCalls, 2, 'the restart does not start the frozen request')

  // The condition still holds: confirmation is refused and it stays frozen.
  await assert.rejects(
    host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-2' }, freshRoot),
    (error) => {
      assert.equal(error.code, 'PROJECT_CHANGED')
      return true
    },
  )
  assert.equal(recordOf(host, 'd-2').status, 'frozen', 'a failed revalidation stays frozen')
  assert.equal(recordOf(host, 'd-2').recovery.state, 'pending-confirmation')

  host.setProjectRoot('/fake/project')
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-2' }, freshRoot)
  assert.equal(confirmed.status, 'waiting-capacity', 'capacity is still held, so it queues with a new ready time')
  assert.equal(recordOf(host, 'd-2').recovery.state, 'confirmed')
})

test('a cleared pending payload is reported and never reconstructed or dispatched', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  await restart(host)
  const freshRoot = host.root
  // Simulate a lost pending payload copy (task text gone, no task id).
  const map = host.storage.tableMap('delegations')
  const key = `${freshRoot.id}__d-2`
  const stored = structuredClone(map.get(key))
  stored.task.text = null
  map.set(key, stored)
  const before = host.facts()

  await assert.rejects(
    host.callTool('AgentControl', { action: 'resume', delegation_ids: ['d-2'] }, freshRoot),
    (error) => {
      assert.equal(error.code, 'PAYLOAD_UNAVAILABLE')
      assert.match(error.message, /not be reconstructed|not be guessed|cleared/i)
      return true
    },
  )
  assert.deepEqual(host.facts(), before, 'nothing was created or changed')
  assert.equal(recordOf(host, 'd-2').status, 'waiting-capacity')
  assert.equal(recordOf(host, 'd-2').recovery.state, 'pending-confirmation')
})

test('repeated restarts neither notify nor duplicate listeners and keep work gated', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  const notificationsBefore = host.notifications.length
  const toolsBefore = host.toolNames().sort()
  for (let round = 0; round < 3; round++) {
    await restart(host)
    assert.equal(recordOf(host, 'd-2').recovery.state, 'pending-confirmation', `round ${round}: still gated`)
  }
  assert.equal(host.notifications.length, notificationsBefore, 'no recovery notice or duplicate result was sent')
  assert.equal(host.scheduler.pendingCount(), 0, 'no timer is armed for gated work at startup')
  assert.deepEqual(host.toolNames().sort(), toolsBefore, 'tool registrations are not duplicated')
  assert.equal(host.guardCount(), 2, 'guards are not duplicated')
  assert.equal(host.startCalls.length, 2, 'no restart dispatched pending work')
  assert.equal(host.activations.length, 1, 'the holder is the only native child')
})

test('gated pre-restart work does not block new delegations', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  await restart(host)
  const freshRoot = host.root
  // The holder was running; its native end settles it after the restart.
  host.settleChild(host.activations[0].child.id, completed('holder done'))
  await host.waitFor(() => recordOf(host, 'd-1').status === 'pending-acceptance')
  const fresh = await host.callTool('Agent', { ...AGENT_ARGS, name: 'new-work' }, freshRoot)
  assert.equal(fresh.status, 'running', 'new work is not blocked by a gated pre-restart request')
  assert.equal(recordOf(host, 'd-2').status, 'waiting-capacity', 'the gated request is still waiting for the Lead')
  assert.equal(recordOf(host, 'd-2').recovery.state, 'pending-confirmation')
  assert.equal(host.activations.length, 2)
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_ids: ['d-2'] }, freshRoot)
  assert.equal(confirmed.confirmed[0].delegation_id, 'd-2')
  assert.equal(recordOf(host, 'd-2').status, 'waiting-capacity', 'capacity is held by the new work')
})

test('a waiting handoff after a restart resumes normally with a Lead message', async () => {
  const host = await loadedHost()
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  const child = host.activations[0].child
  await host.callTool('AgentControl', { action: 'handoff', question: 'Which API?' }, child)
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => recordOf(host, 'd-1').handoff.endedAt !== null)
  await restart(host)
  const freshRoot = host.root
  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, freshRoot)
  assert.equal(status.delegation.status, 'waiting-lead')
  assert.equal(status.delegation.recovery.category, 'possibly-executed')
  assert.equal(status.delegation.recovery.state, 'not-required')
  assert.equal(status.delegation.recovery.requires, 'none')
  assert.equal(host.notifications.length, 1, 'the handoff question is not re-notified')
  const resumed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', message: 'Keep the public API.' }, freshRoot)
  assert.equal(resumed.state, 'running')
  assert.equal(host.startCalls.length, 1, 'the same child session continues; no new child')
  assert.equal(host.messageCalls.length, 1)
  assert.match(host.messageCalls[0].content[0].text, /Keep the public API\./)
  assert.equal(recordOf(host, 'd-1').status, 'running')
  assert.equal(recordOf(host, 'd-1').childSessionId, child.id)
})
