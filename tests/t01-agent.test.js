import test from 'node:test'
import assert from 'node:assert/strict'
import { createFakeHost, NATIVE_TOOL_NAMES } from './fake-host.js'
import { AGENT_ARGS, expectLiteError, loadedHost } from './support.js'

test('two independent delegations of the same role get different ids and child sessions', async () => {
  const host = await loadedHost()
  const root = host.root

  const first = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker-one' }, root)
  const second = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker-two' }, root)

  assert.equal(first.delegation_id, 'd-1')
  assert.equal(second.delegation_id, 'd-2')
  assert.equal(first.status, 'running')
  assert.equal(second.status, 'running')
  assert.equal(first.background, true)
  assert.equal(second.background, true)
  assert.notEqual(first.child_session_id, second.child_session_id)
  assert.notEqual(first.execution_id, second.execution_id)
  assert.equal(first.member_name, 'worker-one')
  assert.equal(second.member_name, 'worker-two')
  assert.equal(first.child_session_id, host.activations[0].child.id)
  assert.equal(second.child_session_id, host.activations[1].child.id)

  assert.equal(host.startCalls.length, 2)
  for (const call of host.startCalls) {
    assert.equal(call.provider, 'spawn')
    assert.equal(call.delivery, 'caller')
    assert.equal(call.parent, root)
    assert.equal(call.prompt[0].type, 'text')
    assert.match(call.prompt[0].text, /Review the module\./)
    assert.match(call.label, /d-/)
  }
})

test('acceptance is persisted before dispatch and no native identity is shown before creation', async () => {
  const host = await loadedHost()
  const root = host.root
  const hold = host.holdNextStart()
  const pending = host.callTool('Agent', { ...AGENT_ARGS }, root)

  await host.waitFor(() => host.storage.records('delegations').some(record => record.status === 'starting'))
  const starting = host.storage.records('delegations').find(record => record.status === 'starting')
  assert.equal(starting.delegationId, 'd-1')
  assert.equal(starting.member.name, null)
  assert.equal(starting.childSessionId, null)
  assert.equal(starting.execution.startedAt, null)
  // Acceptance was committed and the start attempt recorded before the host
  // was asked to create anything.
  assert.deepEqual(starting.transitions.map(item => item.to), ['needs-verification', 'accepted', 'starting'])
  assert.equal(host.startCalls.length, 1)
  assert.equal(host.startWriteSnapshots[0] >= 3, true)
  assert.equal(host.activations.length, 0)

  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, root)
  assert.equal(status.delegation.status, 'starting')
  assert.equal(status.delegation.next_actor, 'lite')
  assert.equal(Object.hasOwn(status.delegation, 'member_name'), false)
  assert.equal(Object.hasOwn(status.delegation, 'child_session_id'), false)

  hold.release()
  const receipt = await pending
  assert.equal(receipt.status, 'running')
  assert.equal(receipt.member_name, 'agent-1')
  // T06: creation reserves the child session id before the host call and
  // passes it as `startActivation({childId})`; the host confirms that same id.
  assert.equal(receipt.child_session_id, host.activations[0].child.id)
  assert.equal(starting.execution.reservedChildId, receipt.child_session_id)
  assert.equal(host.startCalls[0].childId, receipt.child_session_id)
})

test('omitted name lets the host assign the member name', async () => {
  const host = await loadedHost()
  const root = host.root

  const first = await host.callTool('Agent', { ...AGENT_ARGS }, root)
  const second = await host.callTool('Agent', { ...AGENT_ARGS }, root)
  const named = await host.callTool('Agent', { ...AGENT_ARGS, name: 'reviewer' }, root)

  assert.equal(host.startCalls[0].name, undefined)
  assert.equal(host.startCalls[1].name, undefined)
  assert.equal(host.startCalls[2].name, 'reviewer')
  assert.equal(first.member_name, 'agent-1')
  assert.equal(second.member_name, 'agent-2')
  assert.equal(named.member_name, 'reviewer')
})

test('invalid requests fail with actionable guidance and change nothing', async () => {
  const cases = [
    [{ lifetime: 'temporary', task: 'x' }, 'INVALID_ARGUMENT', /role is required/i],
    [{ role: 'general-purpose', task: 'x' }, 'INVALID_ARGUMENT', /lifetime is required/i],
    [{ role: 'general-purpose', lifetime: 'temporary' }, 'INVALID_ARGUMENT', /work goal|task/i],
    [{ role: 'general-purpose', lifetime: 'temporary', task: '   ' }, 'INVALID_ARGUMENT', /task/i],
    [{ role: 'general-purpose', lifetime: 'forever', task: 'x' }, 'INVALID_ARGUMENT', /lifetime/i],
    [{ ...AGENT_ARGS, role: 'unknown-role' }, 'ROLE_NOT_FOUND', /unknown role/i],
    [{ ...AGENT_ARGS, name: 'Lead' }, 'INVALID_MEMBER_NAME', /member name/i],
    [{ ...AGENT_ARGS, name: 'lead' }, 'INVALID_MEMBER_NAME', /member name/i],
    [{ ...AGENT_ARGS, name: 'Bad_Name' }, 'INVALID_MEMBER_NAME', /member name/i],
    [{ ...AGENT_ARGS, name: 'a'.repeat(33) }, 'INVALID_MEMBER_NAME', /member name/i],
    [{ ...AGENT_ARGS, name: 'quiet/worker' }, 'INVALID_MEMBER_NAME', /member name/i],
    [{ ...AGENT_ARGS, extra: true }, 'INVALID_ARGUMENT', /unknown field/i],
  ]
  for (const [args, code, pattern] of cases) {
    const host = await loadedHost()
    const before = host.facts()
    await expectLiteError(host.callTool('Agent', args, host.root), code, pattern)
    assert.deepEqual(host.facts(), before, `no side effects for ${JSON.stringify(args)}`)
    assert.deepEqual(host.storage.records('delegations'), [])
  }
})

test('a known storage write failure rejects before any creation', async () => {
  const host = await loadedHost()
  host.storage.failNextWrite({ table: 'delegations', mode: 'known' })
  const before = { activations: 0, startCalls: 0, notifications: 0, tasks: JSON.stringify(host.tasks), agentCount: host.facts().agentCount }

  await expectLiteError(host.callTool('Agent', AGENT_ARGS, host.root), 'STORAGE_WRITE_FAILED', /storage/i)

  assert.equal(host.facts().activations, before.activations)
  assert.equal(host.facts().startCalls, before.startCalls)
  assert.equal(host.facts().notifications, before.notifications)
  assert.equal(host.facts().tasks, before.tasks)
  assert.equal(host.facts().agentCount, before.agentCount)
  assert.deepEqual(host.storage.records('delegations'), [])
  assert.deepEqual(host.storage.records('trees'), [])
})

test('an unknown storage write outcome enters needs-verification and dispatches nothing', async () => {
  const host = await loadedHost()
  host.storage.failNextWrite({ table: 'delegations', mode: 'unknown', apply: true })

  const receipt = await host.callTool('Agent', AGENT_ARGS, host.root)

  assert.equal(receipt.delegation_id, 'd-1')
  assert.equal(receipt.status, 'needs-verification')
  assert.equal(receipt.next_actor, 'lead')
  assert.match(receipt.message, /verif/i)
  assert.equal(host.startCalls.length, 0)
  assert.equal(host.activations.length, 0)
  assert.equal(host.notifications.length, 0)

  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'needs-verification')

  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, host.root)
  assert.equal(status.delegation.status, 'needs-verification')
  assert.equal(status.delegation.next_actor, 'lead')
  assert.equal(Object.hasOwn(status.delegation, 'member_name'), false)

  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, host.root)
  assert.equal(result.state, 'unknown')
  assert.equal(result.next_actor, 'lead')
})

test('an unknown storage write outcome that did not land is reported without inventing a record', async () => {
  const host = await loadedHost()
  host.storage.failNextWrite({ table: 'delegations', mode: 'unknown', apply: false })

  const receipt = await host.callTool('Agent', AGENT_ARGS, host.root)

  assert.equal(receipt.status, 'needs-verification')
  assert.equal(host.startCalls.length, 0)
  assert.equal(host.activations.length, 0)
  assert.deepEqual(host.storage.records('delegations'), [])
})

test('a known host start failure is reported once with a stable id and no notification', async () => {
  const host = await loadedHost()
  // A provably pre-dispatch rejection (the host has no provider for the
  // request). An ambiguous host error is needs-verification, not a failure;
  // that contract is pinned in tests/t06-delivery.test.js.
  host.failNextStart(Object.assign(new Error('no subagent provider is registered'), {
    name: 'SubagentError',
    code: 'NO_PROVIDER',
  }))

  const receipt = await host.callTool('Agent', AGENT_ARGS, host.root)

  assert.equal(receipt.delegation_id, 'd-1')
  assert.equal(receipt.status, 'failed')
  assert.equal(receipt.next_actor, 'lead')
  assert.equal(receipt.error_code, 'NO_PROVIDER')
  assert.match(receipt.message, /failed|unavailable|error|provider/i)
  assert.equal(host.notifications.length, 0)

  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'failed')
  assert.equal(record.member.name, null)
  assert.equal(record.childSessionId, null)

  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, host.root)
  assert.equal(result.state, 'final')
  assert.equal(result.outcome, 'failure')
  assert.match(result.diagnostic, /NO_PROVIDER|unavailable|provider/i)
})

test('a subagent cannot call Agent, so recursion is denied', async () => {
  const host = await loadedHost()
  const child = host.addSubagent({ parent: host.root, name: 'worker-a' })
  const before = host.facts()

  await expectLiteError(host.callTool('Agent', AGENT_ARGS, child), 'LEAD_ONLY', /tree root|Lead/i)
  await expectLiteError(host.callTool('AgentControl', { action: 'status' }, child), 'LEAD_ONLY', /tree root|Lead/i)

  assert.deepEqual(host.facts(), before)
})

test('managed mode hides native creation tools for live and new agents but keeps native collaboration', async () => {
  const host = await loadedHost()
  const root = host.root

  for (const name of ['subagent', 'subagent_fork']) {
    assert.equal(host.visibleToolNames(root).includes(name), false, `${name} is hidden from the Lead`)
    assert.equal(host.visibleToolNames(root).includes('Agent'), true)
  }
  for (const name of NATIVE_TOOL_NAMES.filter(name => !['subagent', 'subagent_fork'].includes(name))) {
    assert.equal(host.visibleToolNames(root).includes(name), true, `${name} remains available`)
  }

  const denial = host.checkGuards('subagent', root, {})
  assert.equal(denial.info.code, 'NATIVE_DELEGATION_DISABLED')
  await assert.rejects(host.callTool('subagent', {}, root), (error) => {
    assert.ok(['TOOL_UNAVAILABLE', 'NATIVE_DELEGATION_DISABLED'].includes(error.code), error.code)
    return true
  })

  const fresh = host.addSubagent({ parent: root, name: 'fresh' })
  assert.equal(host.visibleToolNames(fresh).includes('subagent'), false)
  assert.equal(host.visibleToolNames(fresh).includes('subagent_fork'), false)
  assert.equal(host.visibleToolNames(fresh).includes('send_message'), true)

  const child = await host.callTool('Agent', { ...AGENT_ARGS, name: 'managed-child' }, root)
  const managed = host.activations[0].child
  assert.equal(child.member_name, 'managed-child')
  assert.equal(host.visibleToolNames(managed).includes('subagent'), false)
  assert.equal(host.visibleToolNames(managed).includes('Agent'), false, 'a role-managed subagent has no delegation authority')
  assert.equal(host.visibleToolNames(managed).includes('AgentControl'), true, 'the handoff path stays available for T03')

  await host.dispose()
  assert.equal(host.guardCount(), 0)
  assert.equal(host.visibleToolNames(root).includes('subagent'), true, 'restrictions are released with the plugin')
})

test('missing critical capabilities register nothing and leave the native entry untouched', async () => {
  const scenarios = [
    ['no subagents service', { subagents: false }],
    ['no continuable spawn provider', { provider: { name: 'spawn', continuable: false, inheritsParentContext: false, capabilities: { agentOptions: false, agentPreset: false, depthLimit: false } } }],
    ['storage open failure', { storage: { openError: Object.assign(new Error('backend unavailable'), { name: 'StorageError', code: 'backend-not-found' }) } }],
  ]
  for (const [label, options] of scenarios) {
    const host = await loadedHost(options)
    assert.equal(host.hasTool('Agent'), false, `${label}: Agent is not registered`)
    assert.equal(host.hasTool('AgentControl'), false, `${label}: AgentControl is not registered`)
    assert.equal(host.guardCount(), 0, `${label}: no guard installed`)
    if (host.subagents !== undefined) {
      assert.equal(host.visibleToolNames(host.root).includes('subagent'), true, `${label}: native subagent remains`)
      assert.equal(host.visibleToolNames(host.root).includes('subagent_fork'), true, `${label}: native subagent_fork remains`)
      const native = await host.callTool('subagent', {}, host.root)
      assert.deepEqual(native, { native: 'subagent' })
    }
  }
})

test('a lost provider after activation rejects new delegations without side effects', async () => {
  const host = await loadedHost()
  host.setProvider(null)
  const before = host.facts()
  await expectLiteError(host.callTool('Agent', AGENT_ARGS, host.root), 'CAPABILITY_UNAVAILABLE', /subagent|capab/i)
  assert.deepEqual(host.facts(), before)
})

test('the Agent tool requires a calling agent', async () => {
  const host = createFakeHost()
  const { apply } = await import('../index.js')
  await apply(host.ctx)
  await expectLiteError(host.callTool('Agent', AGENT_ARGS, undefined), 'CALLER_REQUIRED', /calling agent/)
})
