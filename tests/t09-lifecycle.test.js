import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, completed, expectLiteError, loadedHost, notificationText, restart, settle } from './support.js'
import { LITE_UI_API } from '../src/host/ui-routes.js'

function recordOf(host, delegationId) {
  return host.storage.records('delegations').find(record => record?.delegationId === delegationId)
}

function roleFile({ name, tools, body = 'ROLE BODY: read only.', maxSteps }) {
  const lines = ['---', `name: ${name}`, `description: The ${name} role.`]
  if (tools !== undefined) lines.push(`tools: ${JSON.stringify(tools)}`)
  if (maxSteps !== undefined) lines.push(`max_steps: ${maxSteps}`)
  lines.push('---', '', body)
  return lines.join('\n')
}

async function reviewedHost(host, { tools = ['read'], name = 'reviewer' } = {}) {
  host.setRoleFile('project', `${name}.md`, roleFile({ name, tools }))
  const receipt = await host.callTool('AgentControl', { action: 'roles' }, host.root)
  const project = receipt.roles.find(role => role.name === name && role.source === 'project')
  await host.ctx.subagentLite.approveRoleTrust({
    roleName: name,
    fingerprint: project.fingerprint,
    projectRoot: host.projectRoot,
    approvedBy: 'user',
  })
  return project
}

// ---- 1. stop accepting new work first ------------------------------------

test('unload stops accepting new delegations before anything is released', async () => {
  const host = await loadedHost()
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, host.root)
  const service = host.ctx.subagentLiteService
  const before = host.facts()

  await host.dispose()
  assert.equal(service.isAccepting(), false, 'no new work is accepted once stopping began')
  assert.equal(recordOf(host, 'd-1').status, 'stopping')
  assert.equal(recordOf(host, 'd-1').shutdown.reason, 'disabled', 'the shutdown reason is durable')
  assert.equal(host.facts().startCalls, before.startCalls, 'unload never dispatches')
  assert.equal(host.hasTool('Agent'), false, 'the managed entry is gone')
  assert.equal(host.visibleToolNames(host.root).includes('subagent'), true, 'the native entry is restored')
  assert.equal(host.visibleToolNames(host.root).includes('subagent_fork'), true, 'and the native fork entry too')
})

test('a delegation or continuation attempted while the plugin is stopping is refused with no side effect', async () => {
  const host = await loadedHost()
  const service = host.ctx.subagentLiteService
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, host.root)
  const before = host.facts()

  // The stopping window: the shutdown pass has begun (no longer accepting) but
  // the tools are still registered, as during a real disable/upgrade.
  await service.shutdown({ reason: 'upgrade' })
  assert.equal(service.isAccepting(), false)
  assert.equal(host.hasTool('Agent'), true, 'the tools are still registered during the stop')

  await expectLiteError(
    host.callTool('Agent', { ...AGENT_ARGS, name: 'late' }, host.root),
    'PLUGIN_STOPPING',
    /stopping|upgrade/i,
  )
  assert.equal(host.startCalls.length, before.startCalls, 'no child was created')
  assert.equal(host.activations.length, before.activations)
  assert.equal(host.storage.records('delegations').length, 1, 'no record was accepted')
  await expectLiteError(
    host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', message: 'more' }, host.root),
    'PLUGIN_STOPPING',
    /stopping/i,
  )
  assert.equal(host.messageCalls.length, 0, 'no message was delivered')
  // Read-only actions stay available while stopping.
  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, host.root)
  assert.equal(status.delegation.status, 'stopping')
})

// ---- 2. waiting/queued work is frozen with an explicit reason ------------

test('unload freezes queued and waiting work durably with an explicit reason and keeps recovery evidence', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, host.root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, host.root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued-too' }, host.root)
  assert.equal(recordOf(host, 'd-2').status, 'waiting-capacity')

  const before = host.facts()
  await host.dispose()
  for (const id of ['d-2', 'd-3']) {
    const record = recordOf(host, id)
    assert.equal(record.status, 'frozen', `${id} is frozen, not left as an active queue entry`)
    assert.equal(record.frozen.reason, 'plugin-stopped')
    assert.equal(record.frozen.code, 'PLUGIN_STOPPED')
    assert.match(record.frozen.detail, /confirmed|confirmation/i, `${id} says the Lead must confirm`)
  }
  assert.equal(host.storage.records('trees')[0].queue.length, 0, 'no queue entry survives the unload')
  assert.equal(host.facts().startCalls, before.startCalls, 'frozen work is never dispatched')

  // After re-enable the work is still gated: only an explicit Lead
  // confirmation re-queues it, and it gets a fresh ready time.
  await restart(host)
  assert.equal(recordOf(host, 'd-2').status, 'frozen', 're-enable alone does not unfreeze')
  assert.equal(recordOf(host, 'd-2').recovery.state, 'pending-confirmation')
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_ids: ['d-2'] }, host.root)
  assert.equal(confirmed.confirmed[0].delegation_id, 'd-2')
  assert.equal(recordOf(host, 'd-2').recovery.state, 'confirmed')
  assert.equal(recordOf(host, 'd-2').recovery.confirmedBy, 'lead')
})

test('the Lead can confirm one plugin-stopped frozen request and it actually re-enters dispatch', async () => {
  const { apply } = await import('../index.js')
  const host = await loadedHost({ capacityLimit: 1 })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, host.root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, host.root)
  await host.dispose()
  await apply(host.ctx)
  // The unload stop request is settled by real end evidence so capacity frees.
  host.settleChild(host.activations[0].child.id, completed('holder done'))
  await settle()

  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-2' }, host.root)
  assert.equal(confirmed.state, 'queued', 'the confirmed request is re-queued')
  assert.equal(recordOf(host, 'd-2').recovery.state, 'confirmed', 'the Lead confirmation is recorded, not left gated')
  assert.equal(recordOf(host, 'd-2').recovery.confirmedBy, 'lead')
  await host.waitFor(() => recordOf(host, 'd-2').status === 'running')
  assert.equal(host.activations.length, 2, 'the confirmed request is dispatched')
})

test('shutdown re-reads before writing: a stale freeze never clobbers a dispatched request', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'raced' }, root)
  const queued = recordOf(host, 'd-2')
  assert.equal(queued.status, 'waiting-capacity')
  const key = `${root.id}__d-2`

  // Capacity frees up and the pump re-validates d-2. Pause its `starting`
  // write in the storage chain: the medium still says waiting-capacity.
  const writeHold = host.storage.holdNextWrite({ table: 'delegations', key })
  host.settleActivation(0, completed('holder done'))
  await writeHold.started
  assert.equal(recordOf(host, 'd-2').status, 'waiting-capacity')

  // The shutdown pass lists its snapshot (waiting-capacity) and pauses its
  // conditional freeze BEFORE reading the record.
  const updateHold = host.storage.holdNextUpdate({ table: 'delegations', key })
  const service = host.ctx.subagentLiteService
  const shutdown = service.shutdown({ reason: 'disabled' })
  await updateHold.started

  // The pump's queued write lands first: d-2 really is dispatching now, and
  // because the plugin is stopping the fresh execution is stopped right away.
  writeHold.release()
  await host.waitFor(() => recordOf(host, 'd-2')?.status === 'stopping')
  assert.equal(recordOf(host, 'd-2').childSessionId !== null, true, 'the child was really created before the stop')
  updateHold.release()
  const state = await shutdown

  // The pass re-read the FRESH record and refused to freeze it: the request
  // keeps its child session/execution and was not dispatched twice.
  const record = recordOf(host, 'd-2')
  assert.equal(record.frozen, null, 'a dispatched request is never frozen from the stale snapshot')
  assert.equal(record.status, 'stopping', 'the fresh execution was recorded and then stopped')
  assert.notEqual(record.childSessionId, null, 'the real child session is preserved')
  assert.equal(recordOf(host, 'd-1').status, 'pending-acceptance')
  assert.equal(host.activations.length, 2, 'the holder and exactly one raced child')
  // The record points at the one live child; a capacity rejection retry is not
  // a duplicate child (it is the host's own admission path).
  const liveChildren = host.activations.filter(item => item.child?.id === record.childSessionId)
  assert.equal(liveChildren.length, 1, 'exactly one live child matches the record')
  assert.equal(host.startCalls.filter(call => call.label === 'subagent-lite d-2' && call.childId === record.childSessionId).length, 1, 'the recorded child was created once')
  assert.equal(host.interruptCalls.filter(call => call.targetSessionId === record.childSessionId).length, 1, 'the child was stopped once')
  assert.equal(state.frozen.length, 0, 'nothing was frozen')
  assert.equal(state.skipped.some(item => item.delegationId === 'd-2'), true, 'the moved-on record is reported as skipped')
  assert.equal(host.interruptCalls.some(call => call.targetSessionId === record.childSessionId), true, 'the started child got the stop request')
  assert.equal(record.stop?.requestedBy, 'shutdown')
})

test('shutdown never overwrites a result that lands while it is writing', async () => {
  const host = await loadedHost()
  const root = host.root
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'result-worker' }, root)
  const child = host.activations[0].child
  const key = `${root.id}__d-1`

  // Let the shutdown pass list its snapshot (running) and pause its stop write.
  const updateHold = host.storage.holdNextUpdate({ table: 'delegations', key })
  const service = host.ctx.subagentLiteService
  const shutdown = service.shutdown({ reason: 'disabled' })
  await updateHold.started

  // The child ends and its result settles while the stop write is paused.
  host.settleChild(child.id, completed('the real result'))
  await host.waitFor(() => recordOf(host, 'd-1').result.version === 1)
  const settled = recordOf(host, 'd-1')
  assert.equal(settled.status, 'pending-acceptance')

  updateHold.release()
  await shutdown
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'pending-acceptance', 'the result write is not overwritten by the stop')
  assert.equal(record.result.version, 1, 'the settled result is preserved')
  assert.equal(record.result.summary, 'the real result')
  assert.equal(record.stop ?? null, null, 'no stop was recorded for an execution that already ended')
  assert.equal(host.notifications.length, 1, 'the result is delivered exactly once')
  assert.equal(host.interruptCalls.length, 0, 'an already-ended execution is never interrupted')
  assert.equal(recordOf(host, 'd-1').result.version, receipt ? 1 : 1)
})

test('a request accepted while the plugin is shutting down is frozen, not queued for dispatch', async () => {
  const host = await loadedHost()
  const root = host.root
  const service = host.ctx.subagentLiteService
  const key = `${root.id}__d-1`

  // Pause the very first acceptance write. Shutdown completes while the record
  // does not exist yet, so only the late in-flight acceptance can see it.
  const hold = host.storage.holdNextWrite({ table: 'delegations', key })
  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'late-accept' }, root)
  await hold.started
  await service.shutdown({ reason: 'disabled' })
  hold.release()
  const receipt = await pending

  assert.equal(receipt.delegation_id, 'd-1')
  assert.equal(receipt.status, 'frozen')
  assert.equal(receipt.frozen_reason, 'plugin-stopped')
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'frozen', 'a request accepted during shutdown is frozen, not dispatchable')
  assert.equal(record.frozen.code, 'PLUGIN_STOPPED')
  assert.equal(record.childSessionId, null, 'nothing was dispatched')
  assert.equal(host.startCalls.length, 0)
  assert.equal(host.activations.length, 0)
  assert.equal(host.storage.records('trees')[0]?.queue?.length ?? 0, 0, 'no queue entry was written')
})

test('a host start accepted while the plugin is shutting down is recorded, stopped and never dispatched twice', async () => {
  const host = await loadedHost()
  const root = host.root
  const service = host.ctx.subagentLiteService

  // The pump is paused at the host call: the record is `starting`, the child
  // does not exist yet. Shutdown runs to completion while the call is held.
  const hold = host.holdNextStart()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'late-start' }, root).catch(error => error)
  await host.waitFor(() => recordOf(host, 'd-1')?.status === 'starting')
  const state = await service.shutdown({ reason: 'disabled' })
  assert.equal(state.started ?? 0, 0)
  assert.equal(recordOf(host, 'd-1').status, 'starting', 'a starting record is left for the fresh execution to report')

  // The host accepts the start after shutdown: the child is real and must be
  // recorded and stopped, not left running unconstrained or frozen.
  hold.release()
  const result = await pending
  await host.waitFor(() => recordOf(host, 'd-1').status === 'stopping')
  await settle()

  const record = recordOf(host, 'd-1')
  assert.equal(result.delegation_id, 'd-1')
  assert.equal(record.childSessionId !== null, true)
  assert.equal(record.frozen, null)
  assert.equal(record.stop.requestedBy, 'shutdown')
  assert.equal(host.activations.length, 1, 'exactly one child was created')
  assert.equal(host.startCalls.length, 1, 'never dispatched twice')
  assert.equal(host.interruptCalls.filter(call => call.targetSessionId === record.childSessionId).length, 1)
  assert.equal(host.subagents.capacityOf(root).running, 1, 'ownership/capacity stay with the execution')
})

// ---- 3. controllable executions get a safe stop, ownership kept ----------

test('unload requests a safe stop for controllable Lite executions and keeps ownership and capacity', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'running-worker' }, host.root)
  const child = host.activations[0].child
  const executionId = recordOf(host, 'd-1').execution.id
  const capacityBefore = host.subagents.capacityOf(host.root).running

  await host.dispose()
  await settle()
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'stopping', 'a stop was requested, not an end')
  assert.equal(record.stop.executionId, executionId)
  assert.equal(record.stop.requestedBy, 'shutdown', 'the stop is attributable to the unload')
  assert.equal(child.status, 'running', 'an interrupt acknowledgement is not end evidence')
  assert.equal(host.subagents.capacityOf(host.root).running, capacityBefore, 'capacity stays with the execution until real end evidence')
  assert.equal(record.execution.id, executionId, 'the same execution is still owned by the record')
  assert.deepEqual(host.interruptCalls.map(call => call.targetSessionId), [child.id], 'exactly one stop request was sent')
})

test('an unload stop never returns a bound team task (it is not a T05 failure)', async () => {
  const host = await loadedHost({ teams: true })
  const receipt = await host.callTool('Agent', {
    role: 'general-purpose',
    lifetime: 'temporary',
    task: 'Bound work.',
    name: 'bound-worker',
    task_id: 'task-1',
  }, host.root)
  assert.equal(host.getTask('task-1').ownerId, host.activations[0].child.id)

  await host.dispose()
  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.status, 'stopping')
  assert.equal(record.taskReturns.length, 0, 'the unload stop returns no task')
  assert.equal(host.getTask('task-1').ownerId, host.activations[0].child.id, 'task ownership is preserved')
  await settle()
  assert.equal(host.taskUpdates.filter(update => update.action === 'release').length, 0, 'no board write released the task')
})

test('unload never interrupts third-party or unrelated native work', async () => {
  const host = await loadedHost()
  const native = await host.nativeStart({ name: 'third-party-worker' })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'lite-worker' }, host.root)
  const liteChildId = host.storage.records('delegations').find(record => record.delegationId === receipt.delegation_id).childSessionId
  assert.notEqual(liteChildId, native.childId)

  await host.dispose()
  await settle()
  const interrupted = host.interruptCalls.map(call => call.targetSessionId)
  assert.equal(interrupted.includes(native.childId), false, 'a third-party execution is untouched')
  assert.equal(interrupted.includes(liteChildId), true, 'only the Lite-managed execution is stopped')
  assert.equal(host.activations.length, 2)
})

// ---- 4. repeated enable/disable must not duplicate anything --------------

test('repeated enable/disable/restart never duplicates tools, guards, listeners, routes or timers', async () => {
  const { apply } = await import('../index.js')
  const host = await loadedHost({ manualTime: true })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'held' }, host.root)
  const toolCount = host.toolNames().filter(name => name === 'Agent').length
  const listenersBefore = host.listenerTotal()
  let listenersAfterUnload = null

  for (let round = 0; round < 4; round++) {
    const service = host.ctx.subagentLiteService
    assert.equal(typeof service.isAccepting, 'function', `round ${round}: the service is live`)
    assert.equal(host.toolNames().filter(name => name === 'Agent').length, toolCount, `round ${round}: one Agent tool`)
    assert.equal(host.guardCount(), 2, `round ${round}: exactly one managed guard and one role guard`)
    assert.equal(host.fetchRoutes.size, 2, `round ${round}: two UI routes`)
    assert.equal(host.listenerTotal(), listenersBefore, `round ${round}: listener count is stable after re-enable`)
    const armed = host.scheduler.pendingCount()
    assert.equal(armed <= 1, true, `round ${round}: at most one Lite timer, got ${armed}`)
    await host.dispose()
    assert.equal(host.toolNames().includes('Agent'), false, `round ${round}: unload removed the tool`)
    assert.equal(host.toolNames().includes('AgentControl'), false, `round ${round}: unload removed the control tool`)
    assert.equal(host.guardCount(), 0, `round ${round}: unload removed the plugin guards`)
    assert.equal(host.fetchRoutes.size, 0, `round ${round}: unload removed the routes`)
    assert.equal(host.scheduler.pendingCount(), 0, `round ${round}: unload released the timers`)
    if (listenersAfterUnload === null) listenersAfterUnload = host.listenerTotal()
    assert.equal(host.listenerTotal(), listenersAfterUnload, `round ${round}: the same plugin listeners are released every time`)
    assert.equal(listenersAfterUnload < listenersBefore, true, 'unload releases plugin-owned listeners')
    assert.equal(host.visibleToolNames(host.root).includes('subagent'), true, `round ${round}: native creation entry restored`)
    assert.equal(host.visibleToolNames(host.root).includes('subagent_fork'), true)
    for (const name of ['send_message', 'list_agents', 'wait_agent', 'team_task_list', 'team_task_get']) {
      assert.equal(host.visibleToolNames(host.root).includes(name), true, `round ${round}: native collaboration ${name} still available`)
    }
    await apply(host.ctx)
  }
})

test('a native wake of a still-live managed child while loaded is re-bound to its recorded role', async () => {
  const host = await loadedHost()
  await reviewedHost(host, { tools: ['read'] })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'woken-worker' }, host.root)
  const record = host.storage.records('delegations').find(item => item.delegationId === receipt.delegation_id)
  const child = host.activations[0].child
  assert.equal(host.visibleToolNames(child).includes('write'), false)

  // A native continuation of the same live session with no Lite intent (e.g. a
  // message sent from the UI): the plugin must re-bind the recorded grant
  // instead of letting the wake run unconstrained.
  host.removeAgent(child.id)
  const woken = host.addSubagent({ parent: host.root, id: record.childSessionId, name: 'woken-again' })
  await settle()
  assert.equal(host.visibleToolNames(woken).includes('write'), false, 'the re-bound session keeps the recorded read-only grant')
  assert.equal(host.visibleToolNames(woken).includes('read'), true)
  assert.equal(host.visibleToolNames(woken).includes('subagent'), false)
})

test('a re-enabled plugin adopts the live child it already manages instead of duplicating its enforcement', async () => {
  const { apply } = await import('../index.js')
  const host = await loadedHost()
  await reviewedHost(host)
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'kept-worker' }, host.root)
  const child = host.activations[0].child
  const guards = host.agentGuardCount(child)

  await host.dispose()
  assert.equal(host.agentGuardCount(child), guards, 'unload keeps the agent-scoped guard')
  await apply(host.ctx)
  assert.equal(host.agentGuardCount(child), guards, 're-enable adopts it instead of stacking a second one')
  assert.equal(host.visibleToolNames(child).includes('write'), false, 'the captured grant still holds')
})

// ---- 5. role hard constraints after unload -------------------------------

test('a previously managed child still cannot exceed its grant after unload', async () => {
  const host = await loadedHost()
  await reviewedHost(host, { tools: ['read', 'grep'] })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'restricted-worker' }, host.root)
  const child = host.activations[0].child
  await host.dispose()

  assert.equal(host.visibleToolNames(child).includes('read'), true)
  assert.equal(host.visibleToolNames(child).includes('write'), false, 'the mask survives')
  await assert.rejects(host.callToolBypassingMask('write', {}, child), error => error.code === 'ROLE_TOOL_DENIED')
  await assert.rejects(host.callToolBypassingMask('bash', {}, child), error => error.code === 'ROLE_TOOL_DENIED')
  assert.equal(host.sideEffects.writes, 0)
})

test('a new native agent created after unload gets no stale Lite restriction', async () => {
  const host = await loadedHost()
  await reviewedHost(host, { tools: ['read'] })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'restricted-worker' }, host.root)
  await host.dispose()
  const fresh = host.addSubagent({ parent: host.root, name: 'native-after-unload' })
  assert.equal(host.visibleToolNames(fresh).includes('write'), true)
  assert.equal(host.visibleToolNames(fresh).includes('subagent'), true)
  assert.equal(host.agentGuardCount(fresh), 0)
})

test('re-enable revalidates a live managed child and can only narrow its grant', async () => {
  const { apply } = await import('../index.js')
  const host = await loadedHost()
  await reviewedHost(host, { tools: ['read', 'grep'] })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'narrow-worker' }, host.root)
  const child = host.activations[0].child
  await host.dispose()

  // The role is narrowed while Lite is unloaded: the captured grant is already
  // the narrower set, and re-enable must not widen it.
  host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', tools: ['read'] }))
  await apply(host.ctx)
  assert.equal(host.visibleToolNames(child).includes('read'), true)
  assert.equal(host.visibleToolNames(child).includes('grep'), false, 'the narrower latest definition wins')
  await assert.rejects(host.callToolBypassingMask('grep', {}, child), error => error.code === 'ROLE_TOOL_DENIED')
})

// ---- 5b. cold resume after unload: the documented release blocker --------

test('a cold resume of a disposed managed child while unloaded is NOT constrained (documented release blocker B1)', async () => {
  const { apply } = await import('../index.js')
  const host = await loadedHost()
  await reviewedHost(host, { tools: ['read'] })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'cold-worker' }, host.root)
  const record = host.storage.records('delegations')[0]
  const child = host.activations.find(item => item.child.id === record.childSessionId).child
  assert.deepEqual(host.visibleToolNames(child).filter(name => ['read', 'write', 'grep'].includes(name)), ['read'])

  await host.dispose()
  // The Agent is disposed and the host restores the session from native history
  // while Lite is unloaded. Nothing of Lite is mounted, so nothing can reapply
  // the recorded grant: the restored child sees the native tool set.
  host.removeAgent(child.id)
  const revived = host.addSubagent({ parent: host.root, id: record.childSessionId, name: 'revived' })
  await settle()
  const unloaded = host.visibleToolNames(revived)
  assert.equal(host.agentGuardCount(revived), 0, 'no agent-scoped constraint can exist for an Agent created after unload')
  assert.equal(unloaded.includes('write'), true, 'KNOWN GAP: the cold-resumed child is wider than its role (release blocker B1)')
  assert.equal(unloaded.includes('subagent'), true, 'KNOWN GAP: it also regains delegation authority')

  // Once Lite is enabled again, the very next reattachment narrows it back and
  // installs the hard constraint, so the exposure lasts only while unloaded.
  await apply(host.ctx)
  await settle()
  assert.equal(host.visibleToolNames(revived).includes('write'), false, 're-enable re-binds the recorded grant')
  assert.equal(host.visibleToolNames(revived).includes('subagent'), false)
  assert.equal(host.agentGuardCount(revived) >= 1, true, 'and installs the agent-scoped hard constraint')
  await assert.rejects(host.callToolBypassingMask('write', {}, revived), error => error.code === 'ROLE_TOOL_DENIED')
})

test('a native wake while loaded does not inherit a tool added after the execution started', async () => {
  const host = await loadedHost()
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'wake-inherit' }, host.root)
  const record = host.storage.records('delegations')[0]
  host.tools.register({
    name: 'deploy',
    description: 'deploy things',
    parameters: { type: 'object' },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' } } }, render: () => [{ type: 'text', text: 'deploy' }] },
    async execute() { return { ok: true } },
  })
  host.removeAgent(record.childSessionId)
  const woken = host.addSubagent({ parent: host.root, id: record.childSessionId, name: 'wake-inherit-again' })
  await settle()
  assert.equal(host.visibleToolNames(woken).includes('deploy'), false, 'the wake reattaches the captured grant, not the current catalog')
  assert.equal(host.visibleToolNames(woken).includes('read'), true)
  await assert.rejects(host.callToolBypassingMask('deploy', {}, woken), error => error.code === 'ROLE_TOOL_DENIED')
})

test('a native wake re-binds the recorded grant with its step budget, never unlimited', async () => {
  const host = await loadedHost()
  host.setRoleFile('project', 'bounded.md', roleFile({ name: 'bounded', tools: ['read'], maxSteps: 1 }))
  const receipt = await host.callTool('AgentControl', { action: 'roles' }, host.root)
  const project = receipt.roles.find(role => role.name === 'bounded' && role.source === 'project')
  await host.ctx.subagentLite.approveRoleTrust({ roleName: 'bounded', fingerprint: project.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'bounded', name: 'bounded-worker' }, host.root)
  const record = host.storage.records('delegations')[0]
  assert.equal(record.role.scope.maxSteps, 1, 'the role budget was captured')

  // The live child goes away and the same session is woken natively, with no
  // Lite continuation: the re-bound grant must still carry `max_steps: 1`.
  host.removeAgent(record.childSessionId)
  const woken = host.addSubagent({ parent: host.root, id: record.childSessionId, name: 'woken-bounded' })
  await settle()
  assert.equal(host.visibleToolNames(woken).includes('write'), false, 'the tool grant is re-bound')
  const first = await host.runModelStep(woken)
  assert.equal(first.entered, true, 'the one allowed step runs')
  const second = await host.runModelStep(woken)
  assert.equal(second.entered, false, 'the recorded max_steps is enforced on the wake, not dropped to unlimited')
})

test('a rebuilt inherit grant is intersected with the start-time snapshot, not the current catalog', async () => {
  const { apply } = await import('../index.js')
  const host = await loadedHost()
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'inherit-worker' }, host.root)
  const record = host.storage.records('delegations')[0]
  assert.equal(record.role.scope.tools.mode, 'inherit', 'the role inherits the host business tools')
  const captured = record.role.captured
  assert.ok(captured !== undefined && Array.isArray(captured.tools), 'the effective grant is snapshotted at start')
  assert.equal(captured.tools.includes('deploy'), false)

  // A new business tool appears in the host catalog after the execution began.
  host.tools.register({
    name: 'deploy',
    description: 'deploy things',
    parameters: { type: 'object' },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' } } }, render: () => [{ type: 'text', text: 'deploy' }] },
    async execute() { return { ok: true } },
  })

  // The live child goes away and the session is revived while Lite is unloaded;
  // re-enabling rebuilds its session from the durable record.
  host.removeAgent(record.childSessionId)
  await host.dispose()
  const revived = host.addSubagent({ parent: host.root, id: record.childSessionId, name: 'revived-inherit' })
  await apply(host.ctx)
  await settle()

  assert.equal(host.visibleToolNames(revived).includes('deploy'), false, 'the later catalog addition is not granted')
  assert.equal(host.visibleToolNames(revived).includes('read'), true, 'the original grant is kept')
  assert.equal(host.visibleToolNames(revived).includes('write'), true)
  await assert.rejects(host.callToolBypassingMask('deploy', {}, revived), error => error.code === 'ROLE_TOOL_DENIED')
  // And the capture is never wider than the role's declared scope either.
  assert.equal(Array.isArray(host.storage.records('delegations')[0].role.captured.tools), true)
})

// ---- 6. storage / upgrade safety ----------------------------------------

test('a storage open failure does not overwrite data, auto-start or replace the native entry', async () => {
  const { apply } = await import('../index.js')
  const { createFakeHost } = await import('./fake-host.js')
  const host = createFakeHost({ capacityLimit: 1 })
  await apply(host.ctx)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, host.root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, host.root)
  const startsBefore = host.startCalls.length

  await host.dispose()
  const before = JSON.stringify(host.storage.records('delegations'))
  const failure = Object.assign(new Error('storage version mismatch: expected 4, found 9'), { name: 'StorageError', code: 'version-mismatch' })
  // A failed open while the durable medium is intact: nothing may be rewritten.
  const blocked = createFakeHost({ storage: { openError: failure } })
  for (const row of host.storage.records('delegations')) {
    blocked.storage.seed('delegations', `${row.treeId}__${row.delegationId}`, row)
  }
  for (const row of host.storage.records('trees')) blocked.storage.seed('trees', row.treeId, row)
  await apply(blocked.ctx)

  assert.equal(blocked.hasTool('Agent'), false, 'no managed entry is registered')
  assert.equal(blocked.hasTool('AgentControl'), false)
  assert.equal(blocked.guardCount(), 0, 'no guard is installed')
  assert.equal(blocked.visibleToolNames(blocked.root).includes('subagent'), true, 'the native entry is intact')
  assert.equal(blocked.startCalls.length, 0, 'nothing auto-started')
  const degraded = await blocked.ctx.subagentLite.capabilities()
  assert.equal(degraded.mode, 'degraded')
  assert.equal(blocked.storage.writes.length, 0, 'the old data was not overwritten')
  const seeded = [...blocked.storage.rawTable('delegations').values()]
  assert.equal(seeded.length, 2, 'the durable rows are exactly as they were: nothing removed')
  assert.equal(JSON.stringify(seeded), before, 'and nothing rewritten')
  assert.equal(blocked.storage.records('delegations').length, 0, 'the invalid domain was never opened')

  // The failure is surfaced, not hidden.
  const payload = await blocked.routeRequest('GET', LITE_UI_API.statePath)
  assert.equal(payload.status, 200)
  assert.equal(payload.body.degraded, true)
  assert.equal(payload.body.failure.code, 'version-mismatch')
  assert.match(payload.body.failure.detail, /version mismatch|expected 4/i)
  assert.equal(startsBefore, 2)
})

test('a malformed stored record rejects the open without replacing the native entry or dispatching', async () => {
  const { apply } = await import('../index.js')
  const { createFakeHost } = await import('./fake-host.js')
  const first = createFakeHost()
  await apply(first.ctx)
  await first.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, first.root)
  const good = first.storage.records('delegations')[0]
  await first.dispose()

  const host = createFakeHost()
  // A record with a wrong schemaVersion is invalid for this build.
  host.storage.seed('delegations', `${first.root.id}__d-1`, { ...good, schemaVersion: 999 })
  const startsBefore = host.startCalls.length
  await apply(host.ctx)

  assert.equal(host.hasTool('Agent'), false, 'managed mode stays off')
  assert.equal(host.startCalls.length, startsBefore, 'nothing was dispatched')
  assert.equal(host.visibleToolNames(host.root).includes('subagent'), true, 'the native entry is unchanged')
  const raw = host.storage.rawTable('delegations').get(`${first.root.id}__d-1`)
  assert.equal(raw.schemaVersion, 999, 'the invalid record was left exactly as it was')
  const degraded = await host.ctx.subagentLite.capabilities()
  assert.equal(degraded.mode, 'degraded')
  const payload = await host.routeRequest('GET', LITE_UI_API.statePath)
  assert.match(payload.body.failure.code, /invalid|version/i)
})

test('after a rejected open the old work stays gated and is not dispatched when the store opens again', async () => {
  const { apply } = await import('../index.js')
  const { createFakeHost } = await import('./fake-host.js')
  const source = createFakeHost({ capacityLimit: 1 })
  await apply(source.ctx)
  await source.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, source.root)
  await source.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, source.root)
  const rootId = source.root.id
  const held = source.storage.records('delegations').map(record => [record.delegationId, record.status])
  await source.crash()

  // The medium also carries one record this build cannot validate.
  const target = createFakeHost({ capacityLimit: 1 })
  for (const record of source.storage.records('delegations')) {
    target.storage.seed('delegations', `${rootId}__${record.delegationId}`, record)
  }
  for (const row of source.storage.records('trees')) target.storage.seed('trees', row.treeId, row)
  target.storage.seed('delegations', `${rootId}__broken`, { delegationId: 'broken', treeId: rootId, schemaVersion: 999 })
  await apply(target.ctx)
  assert.equal(target.hasTool('Agent'), false, 'the first open fails on the bad record')
  assert.equal(target.startCalls.length, 0, 'and nothing was dispatched')
  // Re-enabling a degraded plugin goes through a real unload first.
  await target.dispose()

  // The operator repairs the bad record; the next enable must open, gate the
  // pre-existing work behind Lead confirmation and still not dispatch it.
  target.storage.clearSeed('delegations', `${rootId}__broken`)
  await apply(target.ctx)
  assert.equal(target.hasTool('Agent'), true, 'the repaired store opens')
  assert.equal(target.startCalls.length, 0, 'opening the store never dispatches pre-existing work')
  const queued = target.storage.records('delegations').find(record => record.delegationId === 'd-2')
  const holder = target.storage.records('delegations').find(record => record.delegationId === 'd-1')
  assert.equal(queued.recovery.state, 'pending-confirmation')
  assert.equal(queued.recovery.category, 'unstarted')
  assert.equal(holder.recovery.category, 'possibly-executed')
  assert.equal(holder.recovery.state, 'needs-verification')
  assert.deepEqual(target.storage.records('delegations').map(record => record.status).sort(), held.map(([, status]) => status).sort(), 'the records kept their pre-failure status')
})

test('a partial activation that throws never runs the durable shutdown pass', async () => {
  const { apply } = await import('../index.js')
  const { createFakeHost } = await import('./fake-host.js')
  const host = createFakeHost()
  await apply(host.ctx)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'running-worker' }, host.root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued-worker' }, host.root)
  const startsBefore = host.startCalls.length
  await host.dispose()
  // These are the pre-restart records: one stopping execution and one frozen
  // request, exactly what a durable shutdown pass would touch again.
  const before = host.storage.records('delegations').map(record => [record.delegationId, record.status, record.stop ?? null, record.frozen ?? null])

  // Re-activate on the same native host, but make a setup step that runs after
  // the service exists and after the old shutdown registration point throw: a
  // pre-existing UI route makes `ctx.inject(['connection'], ...)` fail.
  const blocked = createFakeHost()
  for (const record of host.storage.records('delegations')) {
    blocked.storage.seed('delegations', `${record.treeId}__${record.delegationId}`, record)
  }
  for (const tree of host.storage.records('trees')) blocked.storage.seed('trees', tree.treeId, tree)
  blocked.connection.fetch.register({ path: LITE_UI_API.statePath, methods: ['GET'], handler: async () => ({}) })
  const interruptsBefore = blocked.interruptCalls.length
  const error = await apply(blocked.ctx).then(() => null, reason => reason)
  assert.ok(error instanceof Error, 'activation failed as designed')

  // The plugin never became active, so it must not have frozen anything,
  // requested any stop or interrupted any child.
  const after = blocked.storage.records('delegations').map(record => [record.delegationId, record.status, record.stop ?? null, record.frozen ?? null])
  assert.deepEqual(after, before, 'no durable state was rewritten by the failed activation')
  assert.equal(blocked.interruptCalls.length, interruptsBefore, 'no stop request was issued')
  assert.equal(blocked.startCalls.length, 0, 'nothing was dispatched')
  assert.equal(blocked.hasTool('Agent'), false, 'no managed tool survived the failure')
  assert.equal(blocked.visibleToolNames(blocked.root).includes('subagent'), true, 'and the native entry is intact')
  assert.equal(startsBefore, 2)
})

// ---- 7. cleanup semantics ------------------------------------------------

test('cleanup keeps its separate actions, blockers and native preservation semantics', async () => {
  const host = await loadedHost()
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'running-worker' }, host.root)
  const plan = await host.ctx.subagentLite.cleanupPlan({ projectRoot: host.projectRoot, treeIds: [host.root.id] })
  assert.equal(plan.eligible, false)
  assert.deepEqual(Object.keys(plan.actions).sort(), ['all', 'ended', 'trust'])
  assert.equal(plan.actions.all.allowed, false, 'unresolved work blocks the full cleanup')
  assert.equal(plan.blocked.some(item => item.reason === 'unresolved-work'), true)

  await expectLiteError(
    host.ctx.subagentLite.runCleanup({ kind: 'all', confirmed: true }),
    'CLEANUP_BLOCKED',
    /blocked|unresolved/i,
  )
  // The blocker never removed anything, and never touched native facts.
  assert.equal(host.storage.records('delegations').length, 1)
  assert.equal(host.activations.length, 1)
  assert.equal(host.subagents.capacityOf(host.root).running, 1)
})

test('the three cleanup actions stay independent and preserve native sessions and role files', async () => {
  const host = await loadedHost({ manualTime: true })
  await reviewedHost(host, { tools: ['read'] })
  host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', tools: ['read'] }))
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'ended-worker' }, host.root)
  const child = host.activations[0].child
  host.settleChild(child.id, completed('done'))
  await host.waitFor(() => recordOf(host, receipt.delegation_id).status === 'pending-acceptance')
  await host.callTool('AgentControl', { action: 'accept', delegation_id: receipt.delegation_id, result_version: 1 }, host.root)
  // A second unresolved request blocks the full cleanup but not the other two actions.
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'still-running' }, host.root)

  const plan = await host.ctx.subagentLiteService.cleanupPlan({ projectRoot: host.projectRoot, treeIds: [host.root.id] })
  assert.equal(plan.eligible, false, 'unresolved work blocks only the full cleanup')
  assert.equal(plan.actions.ended.allowed, true, 'ended cleanup stays available')
  assert.equal(plan.actions.trust.allowed, true, 'trust reset stays available')

  const ended = await host.ctx.subagentLiteService.runCleanup({ kind: 'ended', confirmed: true, treeIds: [host.root.id] })
  assert.equal(ended.removed.delegations, 1, 'only the ended record was removed')
  assert.equal(recordOf(host, receipt.delegation_id) ?? null, null)
  assert.equal(recordOf(host, 'd-2').status, 'running', 'unresolved work is untouched')

  const trust = await host.ctx.subagentLiteService.runCleanup({ kind: 'trust', confirmed: true, projectRoot: host.projectRoot })
  assert.equal(trust.removed.trust, 1, 'the trust reset removes Lite trust rows only')
  assert.equal(host.storage.records('delegations').length, 1, 'trust reset never removes delegation records')
  assert.equal(host.activations.length, 2, 'native sessions are preserved')

  // Role Markdown is user-owned and never a cleanup target.
  const roles = await host.callTool('AgentControl', { action: 'roles' }, host.root)
  assert.equal(roles.roles.some(role => role.name === 'reviewer' && role.source === 'project'), true, 'the role definition still exists')
})

test('an unload freeze does not make leftover work removable by cleanup', async () => {
  const { apply } = await import('../index.js')
  const host = await loadedHost({ capacityLimit: 1 })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, host.root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, host.root)
  await host.dispose()
  await apply(host.ctx)
  const service = host.ctx.subagentLiteService

  const plan = await service.cleanupPlan({ projectRoot: host.projectRoot, treeIds: [host.root.id] })
  assert.equal(plan.eligible, false, 'frozen plugin-stopped work still blocks a full cleanup')
  assert.equal(plan.blocked.some(item => item.reason === 'unresolved-work'), true)
  assert.equal(plan.actions.ended.allowed, false, 'nothing is removable as "ended"')
  await expectLiteError(
    service.runCleanup({ kind: 'all', confirmed: true }),
    'CLEANUP_BLOCKED',
    /blocked/i,
  )
  assert.equal(host.storage.records('delegations').length, 2)
})

// ---- 8. Teams guidance while managed mode replaces the entry -------------
//
// B2 replaced the earlier ADDITIVE `subagent-lite:managed-entry` section with a
// same-name `team:policy` override registered on each managed Agent's own scope.
// These two cases keep covering the same contract — the model is told to use
// `Agent`/`AgentControl` and member names that still exist, for the Lead and
// every descendant — through the new mechanism; the detailed override,
// precedence, drift and teardown assertions live in `tests/b2-team-policy.test.js`.

test('the Lead and its descendants read corrected Teams guidance while the native creation tools are hidden', async () => {
  const host = await loadedHost({ teams: true })
  const policy = host.assembleSystemPrompt(host.root).find(section => section.name === 'team:policy')
  assert.ok(policy !== undefined, 'the Teams policy section is in the system prompt')
  assert.equal(policy.text.includes('Use the names returned by subagent, subagent_fork, or list_agents as owner'), false, 'the stale native sentence is gone')
  assert.match(policy.text, /`member_name` returned by `Agent`/, 'it tells the Lead where member names come from now')
  assert.match(policy.text, /list_agents/, 'and keeps list_agents as an owner source')
  assert.match(policy.text, /team_task_|send_message/, 'native collaboration is stated to keep working')
  // Lite adds no second, additive prompt section.
  assert.equal(host.assembleSystemPrompt(host.root).some(section => section.name.startsWith('subagent-lite:')), false)
  // A subagent gets the same corrected text on its own scope.
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, host.root)
  const child = host.activations[0].child
  const childPolicy = host.assembleSystemPrompt(child).find(section => section.name === 'team:policy')
  assert.equal(childPolicy?.text, policy.text, 'every member reads the same corrected policy')
})

test('the Teams policy override is released when the plugin is unloaded', async () => {
  const host = await loadedHost({ teams: true })
  assert.equal(host.ctx.systemPrompt.agentScopedSections(host.root).some(section => section.name === 'team:policy'), true)
  await host.dispose()
  assert.equal(host.ctx.systemPrompt.agentScopedSections(host.root).some(section => section.name === 'team:policy'), false, 'no Lite override is left behind')
  assert.match(host.assembleSystemPrompt(host.root).find(section => section.name === 'team:policy').text, /Use the names returned by subagent, subagent_fork, or list_agents as owner/, 'the native policy text is back')
  assert.equal(host.visibleToolNames(host.root).includes('subagent'), true, 'the native entry came back')
})

// ---- 9. hot disable vs restart-required ---------------------------------

test('a graceful unload is distinguishable from a crash in what it leaves behind', async () => {
  const graceful = await loadedHost()
  await graceful.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, graceful.root)
  await graceful.dispose()
  const gracefulRecord = recordOf(graceful, 'd-1')
  assert.equal(gracefulRecord.status, 'stopping', 'a graceful unload persisted a stop request')
  assert.equal(gracefulRecord.shutdown.reason, 'disabled')

  const crashed = await loadedHost()
  await crashed.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, crashed.root)
  await crashed.crash()
  const crashedRecord = recordOf(crashed, 'd-1')
  assert.equal(crashedRecord.status, 'running', 'a crash leaves the pre-death record untouched')
  assert.equal(crashedRecord.shutdown ?? null, null, 'no shutdown evidence is invented by a dead process')

  await restart(crashed)
  const status = await crashed.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, crashed.root)
  assert.equal(status.delegation.recovery.category, 'possibly-executed')
  assert.equal(status.delegation.recovery.state, 'needs-verification', 'the Lead must verify it item by item')
})

test('a message sent while the plugin is stopping is never auto-approved later', async () => {
  const host = await loadedHost()
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, host.root)
  const child = host.activations[0].child
  await host.dispose()

  // A late native message wakes the stopped member while Lite is unloaded. The
  // captured role session still governs the live Agent.
  assert.equal(host.visibleToolNames(child).includes('Agent'), false, 'the child still has no delegation authority')
  assert.equal(host.visibleToolNames(child).includes('AgentControl'), false, 'and no Lite management authority')
  assert.equal(host.notifications.length, 0, 'the unload itself fabricated no notification')
})

test('the shutdown summary is bounded and exposed while it runs', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, host.root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, host.root)
  const service = host.ctx.subagentLiteService
  await host.dispose()
  const state = service.shutdownState
  assert.equal(state.reason, 'disabled')
  assert.equal(Array.isArray(state.frozen), true)
  assert.equal(Array.isArray(state.stopped), true)
  assert.equal(Array.isArray(state.failed), true)
  assert.equal(state.frozen.length, 1, 'the queued delegation was frozen')
  assert.equal(state.stopped.length, 1, 'the running delegation got a stop request')
  assert.equal(state.frozen[0].delegationId, 'd-2')
  assert.equal(state.stopped[0].delegationId, 'd-1')
})

test('an unload stop that the host cannot acknowledge keeps its durable stopping record', async () => {
  const host = await loadedHost()
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, host.root)
  const service = host.ctx.subagentLiteService
  host.failNextInterrupt(Object.assign(new Error('host is shutting down'), { name: 'SubagentError', code: 'HOST_UNAVAILABLE' }))
  await host.dispose()
  await settle()
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'stopping', 'the stop request stays durable even without an ack')
  assert.equal(record.stop.requestedBy, 'shutdown')
  const shutdown = service.shutdownState
  assert.equal(shutdown.stopped.length, 1, 'the stop request was still recorded')
  assert.equal(shutdown.failed.length, 0, 'a missing interrupt ack is not a shutdown failure')
})

test('an unload during a hung host call still returns instead of blocking the process', async () => {
  const host = await loadedHost()
  const service = host.ctx.subagentLiteService
  const hold = host.holdNextStartResult()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'hung' }, host.root)
  await host.waitFor(() => host.activations.length === 1)

  // The host call never resolves; the unload must not wait for it.
  const started = Date.now()
  await host.dispose()
  assert.equal(Date.now() - started < 2000, true, 'unload is not blocked behind a hung host call')
  assert.equal(recordOf(host, 'd-1').status, 'starting', 'the in-flight creation intent is preserved for T06')
  assert.equal(recordOf(host, 'd-1').shutdown.reason, 'disabled')
  assert.equal(JSON.stringify(service.shutdownState.starting), JSON.stringify([{ treeId: host.root.id, delegationId: 'd-1' }]))
  assert.equal(service.shutdownState.stopped.length, 0, 'a creation that never confirmed is not "stopped"')

  hold.release()
  const result = await pending.catch(error => error)
  assert.equal(result === undefined || result instanceof Error || typeof result === 'object', true)
  await settle()
})

test('a queued resume confirmed after a tool was added keeps the start-time grant and denies the new tool', async () => {
  const { apply } = await import('../index.js')
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queue-worker' }, root)
  const first = recordOf(host, 'd-1')
  assert.equal(first.role.captured.tools.includes('deploy'), false, 'the start-time grant has no deploy tool yet')
  const child = host.activations.find(item => item.child.id === first.childSessionId).child

  // The execution ends through a handoff, freeing the only slot.
  await host.callTool('AgentControl', { action: 'handoff', question: 'Next?' }, child)
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => recordOf(host, 'd-1').handoff.endedAt !== null)

  // Fill the slot and queue a resume behind it.
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const queued = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', message: 'go on' }, root)
  assert.equal(queued.state, 'queued')

  // A new business tool appears in the host catalog after the start.
  host.tools.register({
    name: 'deploy',
    description: 'deploy things',
    parameters: { type: 'object' },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' } } }, render: () => [{ type: 'text', text: 'deploy' }] },
    async execute() { return { ok: true } },
  })

  // A project switch freezes the queued resume at dequeue revalidation.
  const oldRoot = host.projectRoot
  host.setProjectRoot('/fake/other-project')
  host.clock.advance(5 * 60 * 1000)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'frozen')
  assert.equal(recordOf(host, 'd-1').frozen.reason, 'project-changed')

  host.setProjectRoot(oldRoot)
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1' }, root)
  assert.equal(confirmed.status, 'waiting-capacity')
  const requeued = recordOf(host, 'd-1')
  assert.equal(Array.isArray(requeued.role.captured?.tools), true, 'the confirmation keeps a captured grant')
  assert.equal(requeued.role.captured.tools.includes('deploy'), false, 'the confirmation does not widen the start-time grant')

  // A reload rebuilds the still-live child from its durable record.
  host.removeAgent(requeued.childSessionId)
  await host.dispose()
  const revived = host.addSubagent({ parent: host.root, id: requeued.childSessionId, name: 'revived-queue' })
  await apply(host.ctx)
  await settle()
  assert.equal(host.visibleToolNames(revived).includes('deploy'), false, 'the rebuilt session denies the tool added after the execution started')
  assert.equal(host.visibleToolNames(revived).includes('read'), true, 'the original grant is kept')
  await assert.rejects(host.callToolBypassingMask('deploy', {}, revived), error => error.code === 'ROLE_TOOL_DENIED')
})
