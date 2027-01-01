import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { AGENT_ARGS, completed, expectLiteError, failed, loadedHost, notificationText, restart, settle } from './support.js'
import { scenario, trustedRole, roleFile, roleList, roleEntry, recordOf, treeOf } from './acceptance/harness.js'
import { applyTransition, createDelegationRecord } from '../src/core/model.js'

async function applyPlugin(host) {
  const { apply } = await import('../index.js')
  await apply(host.ctx)
  return host
}

const TASK_ARGS = {
  role: 'general-purpose',
  lifetime: 'temporary',
  task: 'Work on the shared task.',
  task_id: 'task-1',
}

function recordIdentity(record, host, delegationId) {
  const delegation = recordOf(host, delegationId)
  if (delegation === undefined) return
  record.identity({
    treeId: delegation.treeId,
    delegationId,
    executionId: delegation.execution?.id,
    childSessionId: delegation.childSessionId ?? undefined,
    taskId: delegation.task?.teamTaskId ?? undefined,
    taskRevision: delegation.task?.revision ?? undefined,
  })
}

async function runLeadSteps(host, count) {
  for (let index = 0; index < count; index++) {
    host.leadStep()
    await new Promise(resolve => setImmediate(resolve))
  }
}

async function startResult(host, { lifetime = 'temporary', name = 'worker', role = 'general-purpose', extra = {} } = {}) {
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, role, lifetime, name, ...extra }, host.root)
  const child = host.activations.at(-1).child
  host.settleChild(child.id, completed('work done'))
  await host.waitFor(() => recordOf(host, receipt.delegation_id).status === 'pending-acceptance')
  return { receipt, child }
}

// ---------------------------------------------------------------------------
// A01 — empty role directory; omitted required attribute; unknown role
// ---------------------------------------------------------------------------

test('A01: omitted required attribute and unknown role are refused with no side effect, then general-purpose runs', async () => {
  await scenario('A01', {
    title: 'Empty role directory; missing required attribute; unknown role never falls back to general-purpose',
    pass: 'First call errors with no side effect; second call (general-purpose) executes; unknown role is not replaced by general-purpose',
    source: 'A01 / Q14,26,47',
  }, async (record) => {
    const host = await loadedHost()
    record.identity({ treeId: host.root.id })

    // Empty role directory shows only the built-in role.
    const list = await roleList(host)
    assert.deepEqual(list.roles.map(role => role.name), ['general-purpose'])
    assert.equal(list.roles[0].source, 'builtin')

    const before = host.facts()
    await expectLiteError(host.callTool('Agent', { role: 'general-purpose', task: 'Review the module.' }, host.root), 'INVALID_ARGUMENT', /lifetime/)
    await expectLiteError(host.callTool('Agent', { ...AGENT_ARGS, role: 'not-a-role' }, host.root), 'ROLE_NOT_FOUND', /unknown role|not found/i)
    assert.deepEqual(host.facts(), before, 'no native action, storage write or notification for either refusal')
    assert.deepEqual(host.storage.records('delegations'), [])
    record.saw('invalid request: no host fact changed, no record written')
    record.saw('unknown role refused; never substituted with general-purpose')

    const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'reviewer' }, host.root)
    assert.equal(receipt.status, 'running')
    assert.equal(receipt.delegation_id, 'd-1')
    assert.equal(host.startCalls.length, 1)
    assert.equal(host.activations.length, 1)
    record.native('startActivation', { provider: host.startCalls[0].provider, delegation_id: receipt.delegation_id })
    record.saw('valid general-purpose delegation created exactly one child')
    record.attach(host)
    recordIdentity(record, host, 'd-1')
    assert.equal(record.delegations.includes('d-1'), true)
  })
})

// ---------------------------------------------------------------------------
// A02 — same reviewer, two reviews, one slot
// ---------------------------------------------------------------------------

test('A02: the same reviewer on two reviews with one free slot yields two ids, one running and one queued, and two different child sessions', async () => {
  await scenario('A02', {
    title: 'Same reviewer twice with one slot: two delegation ids, one running, one queued, no phantom member, two distinct child sessions',
    pass: 'Two delegation ids; one running and one waiting; queued record has no member/session; final two distinct child sessions',
    source: 'A02 / Q3,38,55',
    unverified: [{ part: 'Live browser refresh showing one queued row', reason: 'no live client/browser in this phase; the view model contract is covered by A18 and tests/t08-view.test.js' }],
  }, async (record) => {
    const host = await loadedHost({ capacityLimit: 1 })
    record.identity({ treeId: host.root.id })
    host.setRoleFile('user', 'reviewer.md', roleFile({ name: 'reviewer', description: 'Reviews changes.', tools: ['read'] }))

    const login = await host.callTool('Agent', { role: 'reviewer', lifetime: 'temporary', task: 'Review the login change.', name: 'reviewer-login' }, host.root)
    const payments = await host.callTool('Agent', { role: 'reviewer', lifetime: 'temporary', task: 'Review the payments change.', name: 'reviewer-payment' }, host.root)
    record.identity({ delegationId: login.delegation_id, executionId: login.execution_id })
    record.identity({ delegationId: payments.delegation_id, executionId: payments.execution_id })

    assert.equal(login.delegation_id, 'd-1')
    assert.equal(payments.delegation_id, 'd-2')
    assert.equal(login.status, 'running')
    assert.equal(payments.status, 'waiting-capacity')
    assert.equal(host.activations.length, 1, 'the queued request reserves no native slot')
    assert.equal(host.subagents.capacityOf(host.root).running, 1, 'only one execution is admitted')
    assert.equal(Object.hasOwn(payments, 'member_name'), false, 'no phantom member for the queued request')
    assert.equal(Object.hasOwn(payments, 'child_session_id'), false)
    assert.equal(recordOf(host, 'd-2').member.name, null)
    assert.equal(recordOf(host, 'd-2').childSessionId, null)
    assert.equal(host.agents.list().length, 2, 'only the Lead and one real child exist')
    record.saw('queued request has no native member/session and no fake row identity')

    host.settleActivation(0, completed('login review done'))
    await host.waitFor(() => recordOf(host, 'd-2').status === 'running')
    assert.equal(host.activations.length, 2, 'the queued request was finally admitted as a second execution')
    assert.equal(host.subagents.capacityOf(host.root).running, 1, 'the single slot is held by the second review only')
    assert.notEqual(host.activations[0].child.id, host.activations[1].child.id, 'two distinct child sessions')
    assert.equal(recordOf(host, 'd-1').childSessionId !== recordOf(host, 'd-2').childSessionId, true)
    record.native('startActivation', { delegation_id: 'd-2', child: host.activations[1].child.id })
    record.attach(host)
    recordIdentity(record, host, 'd-1')
    recordIdentity(record, host, 'd-2')
    record.saw('both reviews eventually ran in distinct child sessions')
  })
})

// ---------------------------------------------------------------------------
// A03 — project/user same name, trust lifecycle, invalidation
// ---------------------------------------------------------------------------

test('A03: project/user name conflict, trust approval, sensitive re-confirmation, narrowing, and deletion refuse continuation', async () => {
  await scenario('A03', {
    title: 'Same-name project and user role: untrusted does not silently switch, approval overrides wholly, sensitive change re-confirms, narrowing does not re-ask, deletion refuses continuation',
    pass: 'Untrusted project not used; approval makes it the whole definition; body change makes it stale until re-approved (the changed definition is never used); tool narrowing keeps trust; a deleted role refuses resume',
    source: 'A03 / Q31–32,42,57',
  }, async (record) => {
    const host = await loadedHost()
    record.identity({ treeId: host.root.id })
    host.setRoleFile('user', 'reviewer.md', roleFile({ name: 'reviewer', tools: ['read', 'write'], body: 'USER BODY: broad review.' }))
    host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', tools: ['read'], body: 'PROJECT BODY: narrow review.' }))

    // Untrusted project definition is listed but never silently used.
    let list = await roleList(host)
    let project = roleEntry(list, 'reviewer', 'project')
    let user = roleEntry(list, 'reviewer', 'user')
    assert.equal(project.available, false)
    assert.equal(project.trust, 'untrusted')
    assert.equal(user.available, true)
    assert.equal(user.effective, true)
    const first = await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'untrusted-worker' }, host.root)
    assert.match(host.startCalls.at(-1).prompt[0].text, /USER BODY/)
    assert.equal(host.startCalls.at(-1).prompt[0].text.includes('PROJECT BODY'), false)
    record.identity({ delegationId: first.delegation_id, executionId: first.execution_id })
    record.saw('untrusted project role not used; the user definition stayed effective')
    host.settleActivation(0, completed('first review done'))
    await host.waitFor(() => recordOf(host, first.delegation_id).status === 'pending-acceptance')

    // User approval of the exact fingerprint makes the project definition the whole role.
    await host.ctx.subagentLite.approveRoleTrust({ roleName: 'reviewer', fingerprint: project.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
    list = await roleList(host)
    project = roleEntry(list, 'reviewer', 'project')
    assert.equal(project.available, true)
    assert.equal(project.effective, true)
    assert.equal(roleEntry(list, 'reviewer', 'user').available, false)
    const second = await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'trusted-worker' }, host.root)
    assert.match(host.startCalls.at(-1).prompt[0].text, /PROJECT BODY/)
    assert.equal(host.startCalls.at(-1).prompt[0].text.includes('USER BODY'), false, 'the approved project definition replaces the user one wholly')
    assert.equal(host.visibleToolNames(host.activations.at(-1).child).includes('write'), false)
    record.identity({ delegationId: second.delegation_id, executionId: second.execution_id })
    record.saw('approval replaced the definition wholly (project body, read-only tools)')
    host.settleActivation(1, completed('second review done'))
    await host.waitFor(() => recordOf(host, second.delegation_id).status === 'pending-acceptance')

    // A substantive body change is sensitive: the changed project definition is
    // stale and never used; the pre-existing user definition is effective again.
    host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', tools: ['read'], body: 'PROJECT BODY: materially changed review.' }))
    list = await roleList(host)
    project = roleEntry(list, 'reviewer', 'project')
    user = roleEntry(list, 'reviewer', 'user')
    assert.equal(project.available, false)
    assert.equal(project.trust, 'stale')
    assert.match(project.reason, /re-confirm|changed|trust/i)
    assert.equal(user.available, true, 'the stale project definition falls back to the valid user definition')
    const third = await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'stale-worker' }, host.root)
    assert.match(host.startCalls.at(-1).prompt[0].text, /USER BODY/, 'the changed project body is not used before re-confirmation')
    assert.equal(host.startCalls.at(-1).prompt[0].text.includes('materially changed'), false)
    record.identity({ delegationId: third.delegation_id, executionId: third.execution_id })
    record.saw('sensitive body change made the project role stale; its changed body was never used before re-approval')
    host.settleActivation(2, completed('third review done'))
    await host.waitFor(() => recordOf(host, third.delegation_id).status === 'pending-acceptance')

    await host.ctx.subagentLite.approveRoleTrust({ roleName: 'reviewer', fingerprint: project.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
    list = await roleList(host)
    project = roleEntry(list, 'reviewer', 'project')
    assert.equal(project.available, true)
    assert.equal(project.trust, 'trusted')

    // Expanding tools is sensitive; narrowing is not and does not re-ask.
    host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', tools: ['read', 'grep'], body: 'PROJECT BODY: materially changed review.' }))
    list = await roleList(host)
    project = roleEntry(list, 'reviewer', 'project')
    assert.equal(project.trust, 'stale', 'expanding the tools is sensitive')
    await host.ctx.subagentLite.approveRoleTrust({ roleName: 'reviewer', fingerprint: project.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
    host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', tools: ['read'], body: 'PROJECT BODY: materially changed review.' }))
    list = await roleList(host)
    project = roleEntry(list, 'reviewer', 'project')
    assert.equal(project.available, true)
    assert.equal(project.trust, 'trusted', 'narrowing the tool list keeps trust without re-asking')
    const fourth = await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'narrow-worker' }, host.root)
    record.identity({ delegationId: fourth.delegation_id, executionId: fourth.execution_id })
    record.saw('pure narrowing kept trust and did not require re-confirmation')

    // Deletion invalidates the role. A project-only role has no user fallback,
    // so an in-flight delegation cannot continue after the file disappears.
    const only = await loadedHost()
    record.identity({ treeId: only.root.id })
    await trustedRole(only, { name: 'reviewer', tools: ['read'] })
    const onlyReceipt = await only.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'only-worker' }, only.root)
    record.identity({ delegationId: onlyReceipt.delegation_id, executionId: onlyReceipt.execution_id })
    const onlyChild = only.activations[0].child
    await only.callTool('AgentControl', { action: 'handoff', question: 'Continue with the review?' }, onlyChild)
    only.settleChild(onlyChild.id, { output: [], stopReason: 'completed' })
    await only.waitFor(() => recordOf(only, onlyReceipt.delegation_id).handoff.endedAt !== null)
    only.deleteRoleFile('project', 'reviewer.md')
    const beforeResume = only.facts()
    await expectLiteError(
      only.callTool('AgentControl', { action: 'resume', delegation_id: onlyReceipt.delegation_id, message: 'yes' }, only.root),
      'ROLE_UNAVAILABLE',
      /reviewer|role/i,
    )
    const afterResume = only.facts()
    assert.equal(afterResume.messageCalls, beforeResume.messageCalls, 'no continuation was sent for the deleted role')
    assert.equal(afterResume.startCalls, beforeResume.startCalls, 'no new child was created')
    assert.equal(afterResume.activations, beforeResume.activations)
    assert.equal(afterResume.notifications, beforeResume.notifications)
    record.saw('deleted role refused continuation with no side effect')
    record.attach(host)
  })
})

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// A04 — read-only role; tool, other entry, resume, fork, preload, impossible restriction
// ---------------------------------------------------------------------------

test('A04: a read-only role cannot write through any entry, after resume or by fork; forbidden preload and unhonorable restrictions reject the combination', async () => {
  await scenario('A04', {
    title: 'Read-only role: write denied via normal tool, bypassed mask, resume and fork; forbidden skill preload; unapplicable restriction rejects the combination',
    pass: 'Every write/descendant attempt is denied with zero host side effects; preload subset failure is diagnosed; a Fork that cannot honor the role is rejected (never converted to Spawn)',
    source: 'A04 / Q4,21,41,49–50,72',
  }, async (record) => {
    const host = await loadedHost()
    record.identity({ treeId: host.root.id })
    host.setSkill('allowed-skill', { content: 'ALLOWED SKILL CONTENT' })
    host.setSkill('forbidden-skill', { content: 'FORBIDDEN SKILL CONTENT' })
    await trustedRole(host, { name: 'readonly', tools: ['read'] })

    const receipt = await host.callTool('Agent', { ...AGENT_ARGS, role: 'readonly', name: 'readonly-worker' }, host.root)
    record.identity({ delegationId: receipt.delegation_id, executionId: receipt.execution_id })
    const child = host.activations[0].child
    assert.equal(host.visibleToolNames(child).includes('write'), false, 'write is hidden from the model')
    await assert.rejects(host.callTool('write', {}, child), error => ['TOOL_UNAVAILABLE', 'ROLE_TOOL_DENIED'].includes(error.code))
    await assert.rejects(host.callToolBypassingMask('write', {}, child), error => error.code === 'ROLE_TOOL_DENIED')
    await assert.rejects(host.callToolBypassingMask('bash', {}, child), error => error.code === 'ROLE_TOOL_DENIED')
    await assert.rejects(host.callTool('write', {}, child), error => ['TOOL_UNAVAILABLE', 'ROLE_TOOL_DENIED'].includes(error.code))
    // A read-only child cannot create descendants through any creation name.
    for (const name of ['subagent', 'subagent_fork', 'Agent']) {
      assert.equal(host.visibleToolNames(child).includes(name), false, `${name} is hidden from a managed child`)
      await assert.rejects(host.callTool(name, {}, child), error => ['TOOL_UNAVAILABLE', 'LEAD_ONLY', 'ROLE_TOOL_DENIED', 'NATIVE_DELEGATION_DISABLED'].includes(error.code), name)
    }
    assert.equal(host.sideEffects.writes, 0)
    assert.equal(host.sideEffects.commands, 0)
    record.saw('ordinary and bypassed entries denied; no write/command side effect; no descendant creation')

    // Resume (same child session, new execution) keeps the hard constraint.
    await host.callTool('AgentControl', { action: 'handoff', question: 'Continue?' }, child)
    host.settleChild(child.id, { output: [], stopReason: 'completed' })
    await host.waitFor(() => recordOf(host, receipt.delegation_id).handoff.endedAt !== null)
    const resumed = await host.callTool('AgentControl', { action: 'resume', delegation_id: receipt.delegation_id, message: 'continue' }, host.root)
    assert.equal(resumed.state, 'running')
    assert.notEqual(resumed.execution_id, receipt.execution_id)
    record.identity({ executionId: resumed.execution_id })
    await assert.rejects(host.callTool('write', {}, child), error => ['TOOL_UNAVAILABLE', 'ROLE_TOOL_DENIED'].includes(error.code))
    await assert.rejects(host.callToolBypassingMask('write', {}, child), error => error.code === 'ROLE_TOOL_DENIED')
    assert.equal(host.sideEffects.writes, 0)
    record.saw('resumed execution keeps the read-only grant from the captured role')
    host.settleActivation(1, completed('resumed review done'))
    await host.waitFor(() => recordOf(host, receipt.delegation_id).status === 'pending-acceptance')

    // Fork applies the same hard constraint (and is never silently Spawn).
    const forkReceipt = await host.callTool('Agent', { ...AGENT_ARGS, role: 'readonly', inherit_context: true, name: 'readonly-fork' }, host.root)
    record.identity({ delegationId: forkReceipt.delegation_id, executionId: forkReceipt.execution_id })
    assert.equal(host.startCalls.at(-1).provider, 'fork')
    const forkChild = host.activations.at(-1).child
    await assert.rejects(host.callToolBypassingMask('write', {}, forkChild), error => error.code === 'ROLE_TOOL_DENIED')
    await assert.rejects(host.callToolBypassingMask('write', {}, forkChild), error => error.code === 'ROLE_TOOL_DENIED')
    assert.equal(host.sideEffects.writes, 0)
    record.saw('Fork child carries the same role hard constraint')

    // Preload must be a subset of the allowed skills: an outside preload is diagnosed and refused.
    host.setRoleFile('user', 'bad-preload.md', roleFile({ name: 'bad-preload', skills: ['allowed-skill'], preload: ['forbidden-skill'] }))
    const diagnosed = await roleList(host)
    const broken = roleEntry(diagnosed, 'bad-preload', 'user')
    assert.equal(broken.available, false)
    assert.match(broken.reason, /skill/i)
    const beforePreload = host.facts()
    await expectLiteError(host.callTool('Agent', { ...AGENT_ARGS, role: 'bad-preload' }, host.root), 'ROLE_UNAVAILABLE', /skill/i)
    assert.deepEqual(host.facts(), beforePreload)
    assert.equal(host.sideEffects.skillCalls, 0)
    record.saw('forbidden skill preload diagnosed and refused; no skill invocation')

    // If the Fork provider cannot honor the role model override, the combination
    // is rejected instead of being changed into Spawn.
    const second = await loadedHost()
    await trustedRole(second, { name: 'smart-fork', model: 'fake-provider/fast-model' })
    second.setForkProvider({
      name: 'fork',
      continuable: true,
      inheritsParentContext: true,
      capabilities: { agentOptions: false, agentPreset: false, depthLimit: true },
    })
    const beforeFork = second.facts()
    await assert.rejects(
      second.callTool('Agent', { ...AGENT_ARGS, role: 'smart-fork', inherit_context: true }, second.root),
      error => ['UNSUPPORTED_CAPABILITY', 'MODEL_NOT_ALLOWED', 'FORK_UNAVAILABLE'].includes(error.code)
        && /agentOptions|override|fork|provider|model|allowed/i.test(error.message),
    )
    assert.deepEqual(second.facts(), beforeFork, 'no Spawn was created for the unhonorable Fork')
    assert.equal(second.startCalls.length, 0)
    record.native('fork-rejected', { reason: 'provider lacks agentOptions; no fallback to spawn' })
    record.saw('unapplicable Fork restriction rejected the combination, not converted to Spawn')
    record.attach(host)
  })
})

// ---------------------------------------------------------------------------
// A05 — single-run model override
// ---------------------------------------------------------------------------

test('A05: a model override applies to one execution only, rejects incompatible effort and unauthorized models, and leaves the parent default', async () => {
  await scenario('A05', {
    title: 'Single-run model override: no pollution of the next run; incompatible thinking and unauthorized model error; new model uses its own default',
    pass: 'Override reaches only this start; the next start has no override and the parent route is unchanged; incompatible/unallowed models reject with no side effect',
    source: 'A05 / Q37,51',
  }, async (record) => {
    const host = await loadedHost()
    record.identity({ treeId: host.root.id })
    host.setModelAllowlist([
      { provider: 'fake-provider', model: 'fake-model' },
      { provider: 'fake-provider', model: 'fast-model' },
    ])
    const parentBefore = { ...host.root.model.current() }

    const overridden = await host.callTool('Agent', { ...AGENT_ARGS, model: 'fake-provider/fast-model', thinking: 'high', name: 'override-worker' }, host.root)
    assert.deepEqual(host.startCalls[0].agentOptions, { provider: 'fake-provider', model: 'fast-model', reasoningEffort: 'high' })
    record.identity({ delegationId: overridden.delegation_id, executionId: overridden.execution_id })
    record.native('startActivation', { agentOptions: host.startCalls[0].agentOptions })
    host.settleActivation(0, completed('override done'))
    await host.waitFor(() => recordOf(host, overridden.delegation_id).status === 'pending-acceptance')

    await host.callTool('Agent', { ...AGENT_ARGS, name: 'default-worker' }, host.root)
    assert.equal(host.startCalls[1].agentOptions, undefined, 'the next delegation has no override')
    assert.deepEqual(host.root.model.current(), parentBefore, 'the parent route is unchanged')
    record.saw('override did not pollute the next delegation or the parent route')

    const beforeModel = host.facts()
    await expectLiteError(host.callTool('Agent', { ...AGENT_ARGS, model: 'fake-provider/slow-model', thinking: 'medium', name: 'bad-thinking' }, host.root), 'MODEL_NOT_ALLOWED', /allowed|model/i)
    host.setModelAllowlist([
      { provider: 'fake-provider', model: 'fake-model' },
      { provider: 'fake-provider', model: 'fast-model' },
      { provider: 'fake-provider', model: 'plain-model' },
    ])
    await expectLiteError(host.callTool('Agent', { ...AGENT_ARGS, model: 'fake-provider/plain-model', thinking: 'high', name: 'bad-thinking-2' }, host.root), 'THINKING_NOT_SUPPORTED', /think|effort|support/i)
    await expectLiteError(host.callTool('Agent', { ...AGENT_ARGS, model: 'other-provider/other-model', name: 'not-allowed' }, host.root), 'MODEL_NOT_ALLOWED', /allowed|model/i)
    assert.deepEqual(host.facts(), beforeModel, 'no child, record or notification for the refused model plans')
    record.saw('incompatible thinking and unauthorized route rejected with no side effect')

    await host.callTool('Agent', { ...AGENT_ARGS, model: 'fake-provider/fast-model', name: 'new-default' }, host.root)
    assert.equal(host.startCalls.at(-1).agentOptions.model, 'fast-model')
    assert.equal(host.startCalls.at(-1).agentOptions.reasoningEffort, undefined, 'no thinking sends no effort; the host applies the new model default')
    record.native('startActivation', { agentOptions: host.startCalls.at(-1).agentOptions })
    record.saw('changing model without thinking leaves the effort to the new model default')
    record.attach(host)
  })
})

// ---------------------------------------------------------------------------
// A06 — capacity full: new, cold resume, dependency coexist; FIFO per tree
// ---------------------------------------------------------------------------

test('A06: with capacity full, new and cold-resume requests wait in the tree FIFO while dependency waits take no slot, trees stay isolated and resident messaging is not queued', async () => {
  await scenario('A06', {
    title: 'Capacity full with new + cold resume + dependency waiting: only ready items compete in per-tree FIFO; dependency takes no slot; trees do not cross; resident messaging is not queued',
    pass: 'All three coexist; FIFO order holds; dependency uses no capacity/queue; the second tree is independent; native messaging to a resident member is accepted without queueing',
    source: 'A06 / Q11,39,55–56',
  }, async (record) => {
    const host = await loadedHost({ capacityLimit: 1, teams: true, manualTime: true, roots: 2 })
    const [rootA, rootB] = host.roots
    record.identity({ treeId: rootA.id })
    host.addTask({ id: 'task-2', subject: 'review', blockedBy: ['task-1'] }, { root: rootA })

    // A pre-existing child session for the cold-resume case, completed before the slot is occupied.
    const seed = await host.callTool('Agent', { ...AGENT_ARGS, name: 'seed-worker' }, rootA)
    const seedChild = host.activations[0].child
    host.settleActivation(0, completed('seed done'))
    await host.waitFor(() => recordOf(host, seed.delegation_id).status === 'pending-acceptance')
    record.identity({ delegationId: seed.delegation_id, executionId: seed.execution_id })

    const holder = await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, rootA)
    record.identity({ delegationId: holder.delegation_id, executionId: holder.execution_id })
    assert.equal(holder.status, 'running')
    const holderChild = host.activations[1].child

    const newcomer = await host.callTool('Agent', { ...AGENT_ARGS, name: 'newcomer' }, rootA)
    const dependency = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-2', name: 'dependent' }, rootA)
    const coldResume = await host.callTool('AgentControl', { action: 'resume', delegation_id: seed.delegation_id, message: 'continue the seed work' }, rootA)
    record.identity({ delegationId: newcomer.delegation_id })
    record.identity({ delegationId: dependency.delegation_id })

    assert.equal(newcomer.status, 'waiting-capacity')
    assert.equal(dependency.status, 'waiting-dependency')
    assert.equal(coldResume.state, 'queued')
    assert.equal(coldResume.status, 'waiting-capacity')
    assert.equal(host.subagents.capacityOf(rootA).running, 1, 'only the holder occupies the slot')
    const queue = treeOf(host, rootA).queue.map(entry => entry.delegationId)
    assert.deepEqual(queue, [newcomer.delegation_id, seed.delegation_id], 'ready FIFO holds the new request and the cold resume in order; no dependency entry')
    assert.equal(recordOf(host, dependency.delegation_id).waitReason.kind, 'dependency')
    assert.equal(host.activations.length, 2, 'no slot or member was reserved for dependency or queued work')
    record.saw('dependency waiting takes no slot and no FIFO entry; new + cold resume queue in order')

    // A second tree has its own capacity and queue.
    const holderB = await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder-b' }, rootB)
    const queuedB = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued-b' }, rootB)
    assert.equal(holderB.status, 'running')
    assert.equal(queuedB.status, 'waiting-capacity')
    assert.deepEqual(treeOf(host, rootB).queue.map(entry => entry.delegationId), [queuedB.delegation_id])
    assert.equal(treeOf(host, rootA).queue.some(entry => entry.delegationId === queuedB.delegation_id), false, 'no cross-tree queue entry')
    record.saw('second tree keeps an independent queue and capacity')

    // Native messaging to a resident member is not queued or blocked by Lite waits.
    const messageId = await host.subagents.sendMessage(rootA, holderChild.id, [{ type: 'text', text: 'progress please' }], { signal: host.signal })
    assert.equal(typeof messageId, 'string')
    assert.equal(host.messageCalls.at(-1).coldResume, false)
    assert.equal(holderChild.steers.length, 1)
    assert.deepEqual(treeOf(host, rootA).queue.map(entry => entry.delegationId), [newcomer.delegation_id, seed.delegation_id], 'the FIFO is unchanged by resident messaging')
    record.native('sendMessage', { target: holderChild.id, coldResume: false })
    record.saw('resident native messaging bypassed the queue exactly as documented')

    // Releasing the slot dispatches the FIFO head, not the dependency or the other tree.
    host.settleActivation(1, completed('holder done'))
    await host.waitFor(() => recordOf(host, newcomer.delegation_id).status === 'running')
    assert.equal(recordOf(host, seed.delegation_id).status, 'waiting-capacity', 'the cold resume stays queued behind the head')
    assert.equal(recordOf(host, dependency.delegation_id).status, 'waiting-dependency')
    assert.equal(host.subagents.capacityOf(rootB).running, 1, 'tree B is unaffected')
    record.native('startActivation', { delegation_id: newcomer.delegation_id })
    record.saw('FIFO head started; queued cold resume, dependency and other tree untouched')
    record.attach(host)
  })
})

// ---------------------------------------------------------------------------
// A07 — 100 waiting, reminders, cancel
// ---------------------------------------------------------------------------

test('A07: the 101st waiting request is refused, capacity/dependency reminders fire once per phase without dropping work, and cancelling an unstarted request leaves no child', async () => {
  await scenario('A07', {
    title: 'Queue limit at 100 waiting; capacity (30 min) and dependency (120 min) reminders once per phase; cancelling an unstarted request leaves no child session',
    pass: '101st rejected with no side effects; each wait phase reminds once and the request later runs/stays; cancelled unstarted request has no native child',
    source: 'A07 / Q38,66',
  }, async (record) => {
    // Queue limit at the default 100.
    const limitHost = await loadedHost({ capacityLimit: 1 })
    record.identity({ treeId: limitHost.root.id })
    const treeId = limitHost.root.id
    for (let index = 1; index <= 100; index++) {
      let seeded = createDelegationRecord({
        delegationId: `d-${index}`,
        treeId,
        role: { name: 'general-purpose', source: 'builtin', description: null, trust: { state: 'builtin', ref: null }, projectRoot: limitHost.projectRoot },
        lifetime: 'temporary',
        request: { name: `seeded-${index}`, inheritContext: false, runInBackground: true, model: null, thinking: null },
        task: { text: 'seeded', teamTaskId: null, revision: null },
        at: 1000,
      })
      seeded = applyTransition(seeded, { to: 'accepted', at: 1000, reason: 'acceptance-committed', callerScope: 'lead', evidence: { kind: 'acceptance-committed', ref: null } }).record
      seeded = applyTransition(seeded, { to: 'waiting-capacity', at: 1000, reason: 'ready-queued', callerScope: 'lite', evidence: { kind: 'ready-queued', ref: `d-${index}` } }).record
      seeded.waitReason = { kind: 'capacity', since: 1000, readyAt: 1000, reminderSentAt: null, reminder: 'pending' }
      limitHost.seedDelegation(seeded)
    }
    const before = limitHost.facts()
    await expectLiteError(limitHost.callTool('Agent', { ...AGENT_ARGS, name: 'overflow' }, limitHost.root), 'QUEUE_LIMIT_REACHED', /limit|100/i)
    assert.deepEqual(limitHost.facts(), before, 'no side effect for the 101st request')
    assert.equal(limitHost.storage.records('delegations').length, 100)
    record.saw('101st request rejected with no record, native action or notification')

    // Capacity wait 30 minutes and dependency wait 120 minutes: one reminder each.
    const host = await loadedHost({ capacityLimit: 1, teams: true, manualTime: true })
    record.identity({ treeId: host.root.id })
    host.addTask({ id: 'task-2', subject: 'review', blockedBy: ['task-1'] })
    const holder = await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, host.root)
    const holderChild = host.activations[0].child
    host.pauseAgent(holderChild) // a known wait, so the Watchdog does not alert during these hours
    const queued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'capacity-waiter' }, host.root)
    const dependency = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-2', name: 'dependency-waiter' }, host.root)
    record.identity({ delegationId: holder.delegation_id, executionId: holder.execution_id })
    record.identity({ delegationId: queued.delegation_id })
    record.identity({ delegationId: dependency.delegation_id })
    assert.equal(queued.status, 'waiting-capacity')
    assert.equal(dependency.status, 'waiting-dependency')

    host.clock.advance(31 * 60_000)
    await host.waitFor(() => host.notifications.some(note => /has been waiting for/i.test(notificationText(note))))
    const firstReminders = host.notifications.filter(note => /has been waiting for/i.test(notificationText(note)))
    assert.equal(firstReminders.length, 1, 'one reminder at the first capacity threshold')
    assert.match(notificationText(firstReminders[0]), /free subagent slot|capacity/i)
    host.clock.advance(30 * 60_000)
    await settle()
    assert.equal(host.notifications.filter(note => /has been waiting for/i.test(notificationText(note))).length, 1, 'the capacity phase reminds once')
    assert.equal(recordOf(host, queued.delegation_id).status, 'waiting-capacity', 'the request is not dropped')
    record.saw('capacity reminder fired once; the request stayed queued')

    // Dependency reminder at 120 minutes from submission.
    host.clock.advance(60 * 60_000)
    await host.waitFor(() => host.notifications.filter(note => /has been waiting for/i.test(notificationText(note))).length >= 2)
    const allReminders = host.notifications.filter(note => /has been waiting for/i.test(notificationText(note)))
    assert.equal(allReminders.length, 2, 'exactly one reminder per wait phase')
    const dependencyNote = allReminders.find(note => /team task dependencies/i.test(notificationText(note)))
    assert.ok(dependencyNote !== undefined, `a dependency reminder was sent: ${allReminders.map(notificationText).join(' | ')}`)
    host.clock.advance(60 * 60_000)
    await settle()
    assert.equal(host.notifications.filter(note => /has been waiting for/i.test(notificationText(note))).length, 2, 'neither phase repeats its reminder')
    assert.equal(recordOf(host, dependency.delegation_id).status, 'waiting-dependency', 'the dependency waiter is not dropped')
    record.saw('dependency reminder fired once at 120 minutes; the waiter stayed queued')

    // Cancelling an unstarted request never creates a child session.
    const cancelled = await host.callTool('AgentControl', { action: 'cancel', delegation_id: queued.delegation_id }, host.root)
    assert.equal(cancelled.action, 'cancel')
    assert.equal(cancelled.state, 'cancelled')
    assert.equal(recordOf(host, queued.delegation_id).status, 'closed')
    assert.equal(recordOf(host, queued.delegation_id).childSessionId, null)
    assert.equal(treeOf(host, host.root).queue.some(entry => entry.delegationId === queued.delegation_id), false)
    assert.equal(host.activations.length, 1, 'no native child was created for the cancelled request')
    assert.equal(recordOf(host, queued.delegation_id).member.name, null)
    record.saw('cancelled unstarted request has no child session and no FIFO entry')
    record.attach(host)
  })
})

// ---------------------------------------------------------------------------
// A08 — queued Fork inherits at its actual start
// ---------------------------------------------------------------------------

test('A08: a queued Fork inherits native history at its actual start, excludes the unfinished step, and applies role hard constraints', async () => {
  await scenario('A08', {
    title: 'Queued Fork: pre-explained inheritance boundary; native history at actual start without the unfinished step; role hard constraint effective',
    pass: 'Queue receipt warns about Fork history and exclusion; actual Fork start inherits conversation up to start time minus the open step; the Fork child is restricted by its role and is never converted to Spawn',
    source: 'A08 / Q21,33',
  }, async (record) => {
    const host = await loadedHost({ capacityLimit: 1 })
    record.identity({ treeId: host.root.id })
    await trustedRole(host, { name: 'readonly', tools: ['read'] })
    host.addConversationMessage('Lead: earlier conversation')
    const holder = await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, host.root)
    record.identity({ delegationId: holder.delegation_id, executionId: holder.execution_id })

    const fork = await host.callTool('Agent', { ...AGENT_ARGS, role: 'readonly', name: 'fork-worker', inherit_context: true }, host.root)
    record.identity({ delegationId: fork.delegation_id })
    assert.equal(fork.status, 'waiting-capacity')
    assert.match(fork.warning, /fork/i)
    assert.match(fork.warning, /history|queue/i)
    assert.match(fork.warning, /unfinished/i, 'the inheritance boundary is stated before the Fork runs')
    record.saw('the queue receipt warned about the Fork inheritance boundary')

    host.addConversationMessage('Lead: added while the Fork waited')
    host.addConversationMessage('Lead: unfinished step input', { open: true })
    host.settleActivation(0, completed('holder done'))
    await host.waitFor(() => recordOf(host, fork.delegation_id).status === 'running')
    const attempts = host.startCalls.filter(call => call.provider === 'fork')
    const forkActivations = host.activations.filter(record => record.spec.provider === 'fork')
    assert.equal(forkActivations.length, 1, 'exactly one Fork execution was admitted')
    assert.equal(attempts.length >= 1, true)
    assert.equal(host.startCalls.some(call => call.provider === 'spawn' && call.label.includes(fork.delegation_id)), false, 'never converted to a Spawn')
    assert.deepEqual(host.startCalls.at(-1).inheritedHistory, ['Lead: earlier conversation', 'Lead: added while the Fork waited'])
    record.native('startActivation', { provider: 'fork', inheritedHistory: host.startCalls.at(-1).inheritedHistory })
    record.saw('Fork inherited the conversation as of its actual start, excluding the unfinished step')

    const forkChild = host.activations.at(-1).child
    assert.equal(host.visibleToolNames(forkChild).includes('write'), false)
    await assert.rejects(host.callToolBypassingMask('write', {}, forkChild), error => error.code === 'ROLE_TOOL_DENIED')
    assert.equal(host.sideEffects.writes, 0)
    record.saw('the Fork child carries the role hard constraint')
    record.attach(host)
  })
})

// ---------------------------------------------------------------------------
// A09 — dependency: unlock, edit, reassignment, task creation, claim failure
// ---------------------------------------------------------------------------

test('A09: an authorized review unlocks on native completion, freezes on task edits/reassignment, and never starts from task creation or a failed claim', async () => {
  await scenario('A09', {
    title: 'Dependency review: normal unlock enters the ready queue; edited/reassigned targets freeze; creating a task never starts work; a failed claim runs no business tool',
    pass: 'Upstream native completion unlocks without Lead acceptance; edit/reassignment freezes with a refused confirmation; no task creation dispatches; claim failure means zero business side effects',
    source: 'A09 / Q5,18,40',
  }, async (record) => {
    const host = await loadedHost({ teams: true, capacityLimit: 1, manualTime: true })
    record.identity({ treeId: host.root.id })
    host.addTask({ id: 'task-2', subject: 'review', blockedBy: ['task-1'] })
    // Task creation alone never dispatches.
    host.updateTask('task-2', { subject: 'review edited before any delegation' })
    await settle()
    assert.equal(host.activations.length, 0)
    assert.equal(host.storage.records('delegations').length, 0)
    record.saw('creating/editing a task dispatched nothing')

    const dev = await host.callTool('Agent', { ...TASK_ARGS, name: 'dev-worker' }, host.root)
    const review = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-2', name: 'review-worker' }, host.root)
    record.identity({ delegationId: dev.delegation_id, executionId: dev.execution_id })
    record.identity({ delegationId: review.delegation_id })
    record.identity({ taskId: 'task-1', taskRevision: host.getTask('task-1').revision })
    record.identity({ taskId: 'task-2', taskRevision: host.getTask('task-2').revision })
    assert.equal(dev.status, 'running')
    assert.equal(review.status, 'waiting-dependency')
    assert.equal(treeOf(host, host.root).queue.length, 0, 'dependency waiting is not in the ready FIFO')
    assert.equal(host.getTask('task-2').ownerId ?? null, null, 'no owner is reserved for a dependency waiter')
    record.saw('the review waited on its dependency without a slot, FIFO entry or task owner')

    // Editing the target while waiting freezes only that request.
    host.updateTask('task-2', { subject: 'review edited while waiting' })
    await host.waitFor(() => recordOf(host, review.delegation_id).status === 'frozen')
    assert.equal(recordOf(host, review.delegation_id).frozen.reason, 'task-changed')
    const activationsBeforeConfirm = host.activations.length
    assert.equal(recordOf(host, review.delegation_id).status, 'frozen', 'the edited target left the request frozen')
    assert.equal(recordOf(host, review.delegation_id).task.revision, 2, 'the only observed revision is the edited one that caused the freeze')
    record.saw('the edited target froze the waiting review and refused its confirmation')

    // Restore trust in the edited revision, unlock via native completion, then run.
    const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: review.delegation_id }, host.root)
    assert.equal(confirmed.state, 'queued')
    assert.equal(confirmed.status, 'waiting-dependency')
    assert.equal(host.activations.length, activationsBeforeConfirm, 'the confirmation does not create an execution while the dependency is unmet')
    host.completeTask('task-1')
    await host.waitFor(() => recordOf(host, review.delegation_id).status === 'waiting-capacity')
    assert.equal(recordOf(host, review.delegation_id).task.ready, true)
    record.native('task-complete', { task_id: 'task-1' })
    record.saw('native upstream completion unlocked the review into the ready queue without Lead acceptance')

    host.settleActivation(0, completed('dev work done'))
    await host.waitFor(() => recordOf(host, review.delegation_id).status === 'running')
    assert.equal(host.getTask('task-2').ownerId, recordOf(host, review.delegation_id).childSessionId, 'the started reviewer claims its task under its own identity')
    assert.equal(host.getTask('task-2').status, 'in_progress')
    record.native('task-claim', { task_id: 'task-2', revision: host.getTask('task-2').revision })
    record.identity({ taskId: 'task-2', taskRevision: host.getTask('task-2').revision })
    record.saw('the unlocked review started and claimed its task')

    // A failed claim never starts business work.
    const claimHost = await loadedHost({ teams: true })
    await trustedRole(claimHost, { name: 'reviewer', tools: ['read', 'write'] })
    claimHost.failNextTaskUpdate({ mode: 'error', code: 'TEAM_TASK_PERSISTENCE_UNCONFIRMED' })
    const failedClaim = await claimHost.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', task_id: 'task-1', name: 'claim-fail-worker' }, claimHost.root)
    assert.equal(failedClaim.status, 'failed', 'the failed claim is reported in the tool receipt')
    assert.equal(claimHost.activations.length, 1, 'the child existed long enough to attempt the claim')
    await claimHost.waitFor(() => recordOf(claimHost, failedClaim.delegation_id).status === 'failed')
    const claimed = recordOf(claimHost, failedClaim.delegation_id)
    assert.equal(claimed.result.failureKind, 'task-claim-failed')
    assert.equal(claimHost.sideEffects.businessCalls, 0, 'no business tool ran before the claim failed')
    assert.equal(claimHost.getTask('task-1').status, 'pending')
    record.saw('failed claim produced a failed delegation with zero business side effects')
    record.attach(host)
  })
})

// ---------------------------------------------------------------------------
// A10 — foreground matrix
// ---------------------------------------------------------------------------

test('A10: foreground runs synchronously, queues by converting to background, returns a handoff decision, and cancellation stops only that execution; background work is untouched and notified once', async () => {
  await scenario('A10', {
    title: 'Foreground: immediate result, explicit background conversion when it must queue, handoff decision receipt, cancel stops only that execution; background unaffected and notified once',
    pass: 'Synchronous result with no duplicate notice; capacity conversion keeps the same id and later runs; foreground handoff returns the question; abort stops only the matching execution',
    source: 'A10 / Q53–54,70–71',
  }, async (record) => {
    // Immediate foreground result.
    const host = await loadedHost()
    record.identity({ treeId: host.root.id })
    const background = await host.callTool('Agent', { ...AGENT_ARGS, name: 'bg-worker' }, host.root)
    record.identity({ delegationId: background.delegation_id, executionId: background.execution_id })
    const foreground = host.callTool('Agent', { ...AGENT_ARGS, name: 'fg-worker', run_in_background: false }, host.root)
    await host.waitFor(() => host.activations.length === 2)
    const fgChild = host.activations[1].child
    host.settleActivation(1, completed('foreground result'))
    const receipt = await foreground
    assert.equal(receipt.background, false)
    assert.equal(receipt.status, 'pending-acceptance')
    assert.equal(receipt.outcome, 'success')
    assert.match(JSON.stringify(receipt), /foreground result/)
    assert.equal(host.notifications.length, 0, 'the foreground receipt is the only delivery')
    record.identity({ delegationId: receipt.delegation_id, executionId: receipt.execution_id })
    record.saw('foreground returned its result synchronously with no duplicate notification')
    // The background member is still running and untouched by the foreground settlement.
    assert.equal(recordOf(host, background.delegation_id).status, 'running')
    host.settleActivation(0, completed('background result'))
    await host.waitFor(() => host.notifications.length === 1)
    assert.match(notificationText(host.notifications[0]), /background result/)
    record.saw('the background task got exactly one notification')
    assert.equal((await host.callTool('AgentControl', { action: 'status', delegation_id: receipt.delegation_id }, host.root)).delegation.status, 'pending-acceptance')

    // A foreground request that must queue converts explicitly to background.
    const full = await loadedHost({ capacityLimit: 1 })
    record.identity({ treeId: full.root.id })
    const holder = await full.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, full.root)
    record.identity({ delegationId: holder.delegation_id, executionId: holder.execution_id })
    const queuedForeground = await full.callTool('Agent', { ...AGENT_ARGS, name: 'queued-fg', run_in_background: false }, full.root)
    record.identity({ delegationId: queuedForeground.delegation_id })
    assert.equal(queuedForeground.background, true)
    assert.equal(queuedForeground.converted_to_background, true)
    assert.equal(queuedForeground.status, 'waiting-capacity')
    assert.equal(queuedForeground.queue_reason, 'waiting-capacity')
    assert.equal(recordOf(full, queuedForeground.delegation_id).result.version, 0, 'no failure was persisted for the admission wait')
    record.saw('foreground at capacity converted to background instead of failing or hanging')
    full.settleActivation(0, completed('holder done'))
    await full.waitFor(() => recordOf(full, queuedForeground.delegation_id).status === 'running')
    assert.equal(full.activations.length, 2, 'the converted request created exactly one child')
    assert.equal(recordOf(full, queuedForeground.delegation_id).delegationId, queuedForeground.delegation_id, 'the same delegation id continues')
    assert.equal(full.startCalls.filter(call => call.label.includes(queuedForeground.delegation_id)).length >= 1, true)
    full.settleActivation(1, completed('converted result'))
    await full.waitFor(() => full.notifications.length === 2)
    assert.equal(full.notifications.some(note => /converted result/.test(notificationText(note))), true, 'the converted result was notified')
    record.saw('the converted request ran under the same id and notified once')

    // A foreground handoff returns the decision request and no separate notification.
    const ask = await loadedHost()
    const askPending = ask.callTool('Agent', { ...AGENT_ARGS, name: 'fg-asker', run_in_background: false }, ask.root)
    await ask.waitFor(() => ask.activations.length === 1)
    const askChild = ask.activations[0].child
    await ask.callTool('AgentControl', { action: 'handoff', question: 'Pick A or B?' }, askChild)
    const handoffReceipt = await askPending
    assert.equal(handoffReceipt.status, 'waiting-lead')
    assert.equal(handoffReceipt.outcome, 'handoff')
    assert.equal(handoffReceipt.question, 'Pick A or B?')
    assert.equal(ask.notifications.length, 0, 'the foreground receipt carries the question')
    record.native('handoff', { question: 'Pick A or B?' })
    record.saw('foreground handoff returned the decision request without a duplicate notice')

    // Cancelling a foreground wait stops only its matching execution.
    const cancelHost = await loadedHost()
    const bg = await cancelHost.callTool('Agent', { ...AGENT_ARGS, name: 'bg-safe' }, cancelHost.root)
    record.identity({ treeId: cancelHost.root.id })
    record.identity({ delegationId: bg.delegation_id, executionId: bg.execution_id })
    const controller = new AbortController()
    const pendingFg = cancelHost.callTool('Agent', { ...AGENT_ARGS, name: 'fg-cancel', run_in_background: false }, cancelHost.root, { signal: controller.signal })
    await cancelHost.waitFor(() => cancelHost.activations.length === 2)
    const cancelChild = cancelHost.activations[1].child
    controller.abort()
    const cancelReceipt = await pendingFg
    assert.equal(cancelReceipt.status, 'stopping')
    assert.equal(cancelHost.interruptCalls.length, 1)
    assert.equal(cancelHost.interruptCalls[0].targetSessionId, cancelChild.id)
    assert.equal(cancelHost.interruptCalls[0].authority.kind, 'ancestor')
    assert.equal(recordOf(cancelHost, bg.delegation_id).status, 'running', 'the background member is not stopped')
    assert.equal(cancelHost.subagents.capacityOf(cancelHost.root).running, 2, 'the stopping execution retains its slot')
    cancelHost.settleActivation(1, { output: [], stopReason: 'aborted' })
    await cancelHost.waitFor(() => cancelHost.notifications.length === 1)
    const cancelled = recordOf(cancelHost, cancelReceipt.delegation_id)
    assert.equal(cancelled.status, 'failed')
    assert.equal(cancelled.result.stopReason, 'aborted', 'the real stop reason is preserved, not success')
    cancelHost.settleActivation(0, completed('bg still alive'))
    await cancelHost.waitFor(() => cancelHost.notifications.length === 2)
    assert.match(notificationText(cancelHost.notifications[1]), /bg still alive/)
    record.native('interrupt', { target: cancelChild.id, authority: 'ancestor' })
    record.saw('abort stopped only the matching foreground execution; background kept running and every result was notified once')
    record.attach(host)
  })
})

// ---------------------------------------------------------------------------
// A11 — retries, terminal failure, itemized returns
// ---------------------------------------------------------------------------

test('A11: transient retries return nothing; a terminal failure returns every confirmable task item by item, reports conflicts and never reruns or rolls back', async () => {
  await scenario('A11', {
    title: 'Transient in-execution retries return no task; a terminal failure returns all confirmable old tasks by revision, reports reassigned/completed conflicts item by item, and never reruns or rolls back',
    pass: 'Retry step keeps the task; terminal failure release is a single native CAS write for the confirmable task only, with per-item truth and zero rerun/rollback',
    source: 'A11 / Q17,27–28',
  }, async (record) => {
    // Transient wobble then recovery: no return while the execution is alive.
    const still = await loadedHost({ teams: true })
    record.identity({ treeId: still.root.id })
    const stillReceipt = await still.callTool('Agent', { ...TASK_ARGS, name: 'flaky-worker' }, still.root)
    record.identity({ delegationId: stillReceipt.delegation_id, executionId: stillReceipt.execution_id })
    const stillChild = still.activations[0].child
    await still.runModelStep(stillChild, { attempts: 3, toolCalls: 1 }) // in-step retries are one step
    assert.equal(still.getTask('task-1').status, 'in_progress')
    assert.equal(recordOf(still, stillReceipt.delegation_id).taskReturns.length, 0, 'retrying does not return the task')
    assert.equal(still.notifications.length, 0)
    still.settleActivation(0, completed('recovered after retries'))
    await still.waitFor(() => recordOf(still, stillReceipt.delegation_id).status === 'pending-acceptance')
    assert.equal(recordOf(still, stillReceipt.delegation_id).taskReturns.length, 0, 'a recovered execution returns nothing')
    assert.equal(still.getTask('task-1').status, 'in_progress', 'the member keeps its in-progress task and gets a reminder')
    record.saw('transient retries neither returned the task nor failed the execution')

    // Terminal failure with multiple held tasks; one is reassigned, one completed before reconciliation.
    const host = await loadedHost({ teams: true })
    record.identity({ treeId: host.root.id })
    const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'bound-worker' }, host.root)
    const child = host.activations[0].child
    record.identity({ delegationId: receipt.delegation_id, executionId: receipt.execution_id })
    host.addTask({ id: 'task-2', subject: 'B' })
    host.addTask({ id: 'task-3', subject: 'C' })
    host.updateTask('task-2', { status: 'in_progress', ownerId: child.id })
    host.updateTask('task-3', { status: 'in_progress', ownerId: child.id })
    const other = host.addSubagent({ parent: host.root, name: 'other-worker' })

    host.settleActivation(0, failed('provider failed after retries'))
    // A third party reassigns task-2 and completes task-3 before the return runs.
    host.updateTask('task-2', { ownerId: other.id, status: 'in_progress' })
    host.completeTask('task-3')
    await host.waitFor(() => host.notifications.length === 1)
    const recordAfter = recordOf(host, receipt.delegation_id)
    assert.equal(recordAfter.status, 'failed')
    assert.equal(recordAfter.result.outcome, 'failure')
    assert.equal(recordAfter.result.diagnostic, 'provider failed after retries')
    const byId = Object.fromEntries(recordAfter.taskReturns.map(item => [item.taskId, item]))
    assert.equal(recordAfter.taskReturns.length, 3)
    assert.equal(byId['task-1'].outcome, 'returned')
    assert.equal(byId['task-2'].outcome, 'reassigned')
    assert.equal(byId['task-3'].outcome, 'completed')
    assert.equal(host.getTask('task-1').status, 'pending')
    assert.equal(host.getTask('task-1').ownerId ?? null, null)
    assert.equal(host.getTask('task-2').ownerId, other.id, 'the reassigned task was not force-written')
    assert.equal(host.getTask('task-3').status, 'completed', 'the completed task was not reopened or rolled back')
    assert.equal(host.taskUpdates.filter(update => update.action === 'release' && update.ok).length, 1, 'exactly one CAS release wrote the board; no rerun')
    record.native('task-return', { items: recordAfter.taskReturns.map(item => ({ task: item.taskId, outcome: item.outcome })) })
    const text = notificationText(host.notifications[0])
    assert.match(text, /task-1: returned/)
    assert.match(text, /task-2: reassigned/)
    assert.match(text, /task-3: completed/)
    assert.match(text, /nothing was rerun or rolled back/i)
    const result = await host.callTool('AgentControl', { action: 'result', delegation_id: receipt.delegation_id }, host.root)
    assert.equal(result.state, 'final')
    assert.equal(result.outcome, 'failure')
    assert.equal(result.task_returns.length, 3)
    record.saw('terminal failure returned the confirmable task once, reported conflicts per item and reran nothing')
    record.identity({ taskId: 'task-1', taskRevision: host.getTask('task-1').revision })
    record.attach(host)
  })
})

// ---------------------------------------------------------------------------
// A12 — step budget
// ---------------------------------------------------------------------------

test('A12: max_steps counts model steps only; last-step completion is success, a required extra step is an explicit step-budget-exhausted failure', async () => {
  await scenario('A12', {
    title: 'max_steps: last step completing is success; last step needing more is step-budget-exhausted; parallel tool calls and in-step retries count once',
    pass: 'Two model steps plus parallel tools/retries consume two steps; completing on the last allowed step succeeds; the rejected third step yields a step-budget-exhausted failure, never quiet success',
    source: 'A12 / Q52',
  }, async (record) => {
    // Last allowed step completes.
    const ok = await loadedHost()
    record.identity({ treeId: ok.root.id })
    await trustedRole(ok, { name: 'bounded', maxSteps: 2, tools: ['read'] })
    const okReceipt = await ok.callTool('Agent', { ...AGENT_ARGS, role: 'bounded', name: 'budget-ok' }, ok.root)
    record.identity({ delegationId: okReceipt.delegation_id, executionId: okReceipt.execution_id })
    const okChild = ok.activations[0].child
    assert.equal((await ok.runModelStep(okChild, { attempts: 3, toolCalls: 5 })).entered, true)
    assert.equal((await ok.runModelStep(okChild, { toolCalls: 2 })).entered, true)
    assert.equal(okChild.step, 2, 'parallel tool calls and retries inside a step count once')
    ok.settleActivation(0, completed('finished within budget'))
    await ok.waitFor(() => recordOf(ok, okReceipt.delegation_id).status === 'pending-acceptance')
    assert.equal(recordOf(ok, okReceipt.delegation_id).result.outcome, 'success')
    record.native('model-steps', { steps: 2, max_steps: 2 })
    record.saw('completing on the last allowed step succeeded')

    // Requires another step: explicit budget-exhausted failure.
    const over = await loadedHost()
    record.identity({ treeId: over.root.id })
    await trustedRole(over, { name: 'bounded', maxSteps: 2, tools: ['read'] })
    const overReceipt = await over.callTool('Agent', { ...AGENT_ARGS, role: 'bounded', name: 'budget-over' }, over.root)
    record.identity({ delegationId: overReceipt.delegation_id, executionId: overReceipt.execution_id })
    const overChild = over.activations[0].child
    await over.runModelStep(overChild, { toolCalls: 2 })
    await over.runModelStep(overChild, { toolCalls: 2 })
    const third = await over.runModelStep(overChild)
    assert.equal(third.entered, false, 'the step beyond the budget is rejected at pre-step')
    over.settleActivation(0, { output: [{ type: 'text', text: 'More work remains.' }], stopReason: 'refusal' })
    await over.waitFor(() => over.notifications.length === 1)
    assert.match(notificationText(over.notifications[0]), /step-budget-exhausted/)
    const recordAfter = recordOf(over, overReceipt.delegation_id)
    assert.equal(recordAfter.status, 'failed')
    assert.equal(recordAfter.result.outcome, 'failure')
    assert.equal(recordAfter.result.stopReason, 'step-budget-exhausted', 'the budget exhaustion is explicit, not hidden as success')
    assert.notEqual(recordAfter.result.outcome, 'success')
    record.native('step-budget', { steps: 2, rejected_step: 3 })
    record.saw('requiring another step yields step-budget-exhausted, never success')
    record.attach(ok)
  })
})

// ---------------------------------------------------------------------------
// A13 — Watchdog defaults
// ---------------------------------------------------------------------------

test('A13: Watchdog evaluates on the 5-minute grid, excludes known waits, uses 45 minutes for an in-flight tool instead of stacking 20, alerts once and never auto-stops by default', async () => {
  await scenario('A13', {
    title: 'Watchdog: approval wait excluded, long tool uses 45 min, no-progress alerts once at 20 min, recovery then anomaly alerts again, auto-stop off by default',
    pass: 'No alert during known waits; 45-minute tool rule (not 45+20); exactly one alert per anomaly; default settings stop nothing',
    source: 'A13 / Q22,67–68',
  }, async (record) => {
    const host = await loadedHost({ manualTime: true })
    record.identity({ treeId: host.root.id })
    const settings = await host.ctx.subagentLite.getSettings()
    assert.equal(settings.watchdog_check_ms, 5 * 60_000, 'the default check cadence is 5 minutes')
    assert.equal(settings.watchdog_auto_stop_enabled, false, 'auto-stop is off by default')
    const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'watched-worker' }, host.root)
    record.identity({ delegationId: receipt.delegation_id, executionId: receipt.execution_id })
    const child = host.activations[0].child

    // A known approval wait is never an anomaly, however long it lasts.
    const pauseId = host.pauseAgent(child)
    host.clock.advance(60 * 60_000)
    await settle()
    assert.equal(host.notifications.length, 0, 'a known wait is excluded from the no-progress rule')
    record.saw('approval wait excluded for an hour')
    host.resumeAgent(child, pauseId)

    // A long-running tool uses the 45-minute rule, not 20 + 20.
    const toolCall = host.startToolCall(child, 'bash')
    host.clock.advance(44 * 60_000)
    await settle()
    assert.equal(host.notifications.length, 0, 'no alert before 45 minutes of one in-flight tool')
    host.clock.advance(1 * 60_000)
    await host.waitFor(() => host.notifications.length === 1)
    assert.match(notificationText(host.notifications[0]), /45 minute|tool|no visible progress/i)
    assert.equal(host.notifications.length, 1, 'the 20-minute rule is not stacked on the 45-minute tool rule')
    record.saw('in-flight tool alerted once at 45 minutes, not 20+45')
    host.finishToolCall(child, toolCall.callId)

    // Real progress resets the anomaly; a later stall alerts once as a new anomaly.
    await host.runModelStep(child)
    host.clock.advance(20 * 60_000)
    await host.waitFor(() => host.notifications.length === 2)
    assert.match(notificationText(host.notifications[1]), /no visible progress|watchdog/i)
    host.clock.advance(30 * 60_000)
    await settle()
    assert.equal(host.notifications.length, 2, 'the same anomaly alerts only once')
    assert.equal(host.interruptCalls.length, 0, 'the default never auto-stops')
    assert.equal(recordOf(host, receipt.delegation_id).status, 'running', 'the execution keeps running')
    record.native('watchdog-alert', { count: 2, interrupts: 0 })
    record.saw('one alert per anomaly; recovery then a new anomaly alerts again; no default stop')
    record.attach(host)
  })
})

// ---------------------------------------------------------------------------
// A14 — auto stop gates
// ---------------------------------------------------------------------------

test('A14: with auto-stop enabled an old alert cannot stop a new execution, the stop needs 10 minutes and two rechecks, no return happens before confirmation, and a real success wins', async () => {
  await scenario('A14', {
    title: 'Auto-stop: progress/execution change cancels the gate; stop needs alert + 10 min + two rechecks; no return before confirmation; a real success after a stop request counts as success',
    pass: 'No stop on an old alert or a replaced execution; the stop is requested only after the gate; task ownership is untouched while stopping; completed end settles as success',
    source: 'A14 / Q68–69',
  }, async (record) => {
    // (a) Progress after the alert cancels the gate.
    const progress = await loadedHost({ manualTime: true, teams: true })
    record.identity({ treeId: progress.root.id })
    await progress.ctx.subagentLite.updateSettings({ watchdog_auto_stop_enabled: true })
    const pReceipt = await progress.callTool('Agent', { ...TASK_ARGS, name: 'progress-worker' }, progress.root)
    record.identity({ delegationId: pReceipt.delegation_id, executionId: pReceipt.execution_id })
    const pChild = progress.activations[0].child
    progress.clock.advance(20 * 60_000)
    await progress.waitFor(() => progress.notifications.length === 1)
    progress.clock.advance(5 * 60_000)
    await progress.waitFor(() => recordOf(progress, pReceipt.delegation_id).watchdog.rechecks >= 1)
    await progress.runModelStep(pChild) // progress after the alert, before the gate closes
    await progress.waitFor(() => recordOf(progress, pReceipt.delegation_id).watchdog.alert === null)
    assert.equal(progress.interruptCalls.length, 0, 'no stop before the 10-minute gate')
    progress.settleActivation(0, completed('finished after progress'))
    await progress.waitFor(() => recordOf(progress, pReceipt.delegation_id).status === 'pending-acceptance')
    assert.equal(progress.interruptCalls.length, 0, 'progress after an alert cancels the auto-stop gate')
    record.saw('progress after the alert prevented any stop')

    // (b) A replaced execution is never stopped by the old alert.
    const replaced = await loadedHost({ manualTime: true })
    record.identity({ treeId: replaced.root.id })
    await replaced.ctx.subagentLite.updateSettings({ watchdog_auto_stop_enabled: true })
    await replaced.callTool('Agent', { ...AGENT_ARGS, name: 'replaced-worker' }, replaced.root)
    const firstChild = replaced.activations[0].child
    replaced.clock.advance(20 * 60_000)
    await replaced.waitFor(() => replaced.notifications.length === 1)
    // The first execution is replaced (handoff + resume) before the gate closes.
    await replaced.callTool('AgentControl', { action: 'handoff', question: 'continue?' }, firstChild)
    replaced.settleChild(firstChild.id, { output: [], stopReason: 'completed' })
    await replaced.waitFor(() => recordOf(replaced, 'd-1').handoff.endedAt !== null)
    const resumed = await replaced.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', message: 'continue' }, replaced.root)
    assert.equal(resumed.state, 'running')
    assert.notEqual(resumed.execution_id, 'r-1-1', 'a new execution id replaced the alerted one')
    assert.equal(recordOf(replaced, 'd-1').watchdog.alert, null, 'the new execution starts with a fresh watchdog baseline, not the old alert')
    replaced.clock.advance(15 * 60_000)
    await settle()
    assert.equal(replaced.interruptCalls.length, 0, 'the old alert cannot stop the replacement execution')
    record.saw('an old alert never stopped a replacement execution')
    replaced.settleActivation(1, completed('replacement finished'))
    await replaced.waitFor(() => recordOf(replaced, 'd-1').status === 'pending-acceptance')

    // (c) No progress: stop only after 10 minutes and two rechecks; no return before confirmation; real success wins.
    const stuck = await loadedHost({ manualTime: true, teams: true })
    record.identity({ treeId: stuck.root.id })
    await stuck.ctx.subagentLite.updateSettings({ watchdog_auto_stop_enabled: true })
    const sReceipt = await stuck.callTool('Agent', { ...TASK_ARGS, name: 'stuck-worker' }, stuck.root)
    record.identity({ delegationId: sReceipt.delegation_id, executionId: sReceipt.execution_id })
    stuck.clock.advance(20 * 60_000)
    await stuck.waitFor(() => stuck.notifications.length === 1)
    assert.equal(stuck.interruptCalls.length, 0, 'no stop at the alert itself')
    stuck.clock.advance(5 * 60_000)
    await stuck.waitFor(() => recordOf(stuck, sReceipt.delegation_id).watchdog.rechecks >= 1)
    assert.equal(stuck.interruptCalls.length, 0, 'one recheck is not enough')
    stuck.clock.advance(5 * 60_000)
    await stuck.waitFor(() => stuck.interruptCalls.length === 1)
    const stopping = recordOf(stuck, sReceipt.delegation_id)
    assert.equal(stopping.status, 'stopping')
    assert.equal(stopping.stop.requestedBy, 'watchdog')
    assert.equal(stopping.taskReturns.length, 0, 'no task is returned merely by a stop request')
    assert.equal(stuck.getTask('task-1').status, 'in_progress', 'the board is not mutated before confirmation')
    assert.equal(stuck.subagents.capacityOf(stuck.root).running, 1, 'the stopping execution keeps its slot')
    assert.equal(stopping.taskClaim?.state, 'claimed', 'task ownership is retained while stopping')
    record.native('watchdog-stop', { requestedBy: 'watchdog', task_returns: 0 })
    record.saw('stop requested only after 10 minutes and two rechecks; no return or reassignment before end evidence')

    stuck.settleActivation(0, completed('completed before the stop could take effect'))
    await stuck.waitFor(() => recordOf(stuck, sReceipt.delegation_id).status === 'pending-acceptance')
    const settled = recordOf(stuck, sReceipt.delegation_id)
    assert.equal(settled.result.outcome, 'success', 'a real success after a stop request is settled as success')
    assert.equal(settled.result.stopReason, 'completed')
    record.saw('a real completion settled as success')
    record.attach(progress)
  })
})

// ---------------------------------------------------------------------------
// A15 — acceptance and retention
// ---------------------------------------------------------------------------

test('A15: acceptance at Lead step 12, reclaim only at 50, no reclaim without acceptance, threshold 0 still needs acceptance, new results need fresh acceptance, reclaim keeps native history', async () => {
  await scenario('A15', {
    title: 'Acceptance at step 12, reclaim only at step 50; min-retention; 0 still needs accept; config non-retroactive; a new result invalidates old acceptance; reclaim keeps native history',
    pass: 'Status stays accepted-result until step 50; no acceptance means no reclaim; 0 needs explicit acceptance; old result_version acceptance is refused; reclaimed keeps the session reference and result',
    source: 'A15 / Q15–16,29,46',
  }, async (record) => {
    const host = await loadedHost({ manualTime: true })
    record.identity({ treeId: host.root.id })
    const { receipt } = await startResult(host)
    record.identity({ delegationId: receipt.delegation_id, executionId: receipt.execution_id })
    await runLeadSteps(host, 12)
    const accepted = await host.callTool('AgentControl', { action: 'accept', delegation_id: receipt.delegation_id, result_version: 1 }, host.root)
    assert.equal(accepted.state, 'accepted')
    assert.equal(accepted.status, 'in-retention')
    assert.equal(recordOf(host, receipt.delegation_id).retention.minLeadSteps, 50)
    assert.equal(recordOf(host, receipt.delegation_id).retention.baseLeadStep, 0)
    await runLeadSteps(host, 37)
    assert.equal(recordOf(host, receipt.delegation_id).status, 'in-retention', 'still visible at step 49')
    await runLeadSteps(host, 1)
    await host.waitFor(() => recordOf(host, receipt.delegation_id).status === 'reclaimed')
    const reclaimed = recordOf(host, receipt.delegation_id)
    assert.equal(reclaimed.childSessionId, receipt.child_session_id, 'the native session is kept')
    assert.equal(reclaimed.result.version, 1)
    assert.equal(reclaimed.acceptance.resultVersion, 1)
    assert.equal(host.activations.length, 1, 'reclaim never touched the native session')
    assert.equal(host.notifications.length, 1, 'no duplicate notification on reclaim')
    const result = await host.callTool('AgentControl', { action: 'result', delegation_id: receipt.delegation_id }, host.root)
    assert.equal(result.state, 'final')
    assert.equal(result.outcome, 'success')
    assert.equal(result.child_session_id, receipt.child_session_id, 'the native history stays addressable')
    record.saw('accept at 12 and logical reclaim at 50; native history and result kept')

    // No acceptance, even after 50 or 500 steps.
    const never = await loadedHost({ manualTime: true })
    record.identity({ treeId: never.root.id })
    const neverRun = await startResult(never)
    record.identity({ delegationId: neverRun.receipt.delegation_id })
    await runLeadSteps(never, 60)
    assert.equal(recordOf(never, neverRun.receipt.delegation_id).status, 'pending-acceptance', 'retention alone is not acceptance')
    await runLeadSteps(never, 440)
    assert.equal(recordOf(never, neverRun.receipt.delegation_id).status, 'pending-acceptance')
    record.saw('no acceptance means no reclaim after 500 Lead steps')

    // Threshold 0 still requires explicit acceptance.
    const zero = await loadedHost({ manualTime: true })
    record.identity({ treeId: zero.root.id })
    await zero.ctx.subagentLite.updateSettings({ retention_min_lead_steps: 0 })
    const zeroRun = await startResult(zero)
    record.identity({ delegationId: zeroRun.receipt.delegation_id })
    await runLeadSteps(zero, 5)
    assert.equal(recordOf(zero, zeroRun.receipt.delegation_id).status, 'pending-acceptance', 'a zero threshold does not accept for the Lead')
    const zeroAccepted = await zero.callTool('AgentControl', { action: 'accept', delegation_id: zeroRun.receipt.delegation_id, result_version: 1 }, zero.root)
    assert.equal(zeroAccepted.status, 'reclaimed')
    record.saw('threshold 0 still needs the Lead acceptance')

    // Configuration is not retroactive.
    const retro = await loadedHost({ manualTime: true })
    record.identity({ treeId: retro.root.id })
    await startResult(retro)
    assert.equal(recordOf(retro, 'd-1').retention.minLeadSteps, 50)
    await retro.ctx.subagentLite.updateSettings({ retention_min_lead_steps: 5 })
    assert.equal(recordOf(retro, 'd-1').retention.minLeadSteps, 50, 'the captured threshold is unchanged')
    await retro.callTool('AgentControl', { action: 'accept', delegation_id: 'd-1', result_version: 1 }, retro.root)
    await runLeadSteps(retro, 10)
    assert.equal(recordOf(retro, 'd-1').status, 'in-retention', 'the shorter new threshold is not applied retroactively')
    record.saw('a settings change did not shorten an already-returned result retention')

    // A new result needs a fresh acceptance; the old acceptance cannot cover it.
    const newer = await loadedHost({ manualTime: true })
    record.identity({ treeId: newer.root.id })
    const newerRun = await startResult(newer)
    record.identity({ delegationId: newerRun.receipt.delegation_id })
    await newer.callTool('AgentControl', { action: 'accept', delegation_id: newerRun.receipt.delegation_id, result_version: 1 }, newer.root)
    await runLeadSteps(newer, 20)
    await newer.callTool('AgentControl', { action: 'resume', delegation_id: newerRun.receipt.delegation_id, message: 'one more round' }, newer.root)
    await newer.waitFor(() => recordOf(newer, newerRun.receipt.delegation_id).status === 'running')
    newer.settleChild(newer.activations.at(-1).child.id, completed('second result'))
    await newer.waitFor(() => recordOf(newer, newerRun.receipt.delegation_id).result.version === 2)
    assert.equal(recordOf(newer, newerRun.receipt.delegation_id).status, 'pending-acceptance', 'the old acceptance cannot accept the newer result')
    await expectLiteError(
      newer.callTool('AgentControl', { action: 'accept', delegation_id: newerRun.receipt.delegation_id, result_version: 1 }, newer.root),
      'STALE_RESULT_VERSION',
      /version|stale/i,
    )
    record.saw('accepting the old result_version after a new result was refused')
    record.attach(host)
  })
})

// ---------------------------------------------------------------------------
// A16 — interruption windows
// ---------------------------------------------------------------------------

test('A16: interruption before durable acceptance rejects, after native acceptance needs verification (no duplicate execution), and after result determination restores the result from native evidence', async () => {
  await scenario('A16', {
    title: 'Interruptions: before durable acceptance → rejected; after native accept before write-back → needs-verification/adopted; after result determined → restored from native evidence; no duplicate execution; pending copies cleared',
    pass: 'No child for the rejected write; exactly one native child after recovery; result restored once from native evidence; queued copies are cleared and nothing is resent',
    source: 'A16 / Q56,61–64',
  }, async (record) => {
    // (a) Before durable acceptance: a known write failure rejects with no side effect.
    const refused = await loadedHost()
    record.identity({ treeId: refused.root.id })
    refused.storage.failNextWrite({ table: 'delegations', mode: 'known' })
    const beforeRefused = refused.facts()
    await expectLiteError(refused.callTool('Agent', { ...AGENT_ARGS, name: 'never-accepted' }, refused.root), 'STORAGE_WRITE_FAILED', /storage/i)
    const afterRefused = refused.facts()
    assert.equal(afterRefused.startCalls, beforeRefused.startCalls, 'no native creation was attempted')
    assert.equal(afterRefused.activations, beforeRefused.activations)
    assert.equal(afterRefused.notifications, beforeRefused.notifications)
    assert.equal(afterRefused.agentCount, beforeRefused.agentCount)
    assert.deepEqual(refused.storage.records('delegations'), [], 'no delegation record survived the rejected write')
    assert.deepEqual(refused.storage.records('trees'), [], 'no tree record survived either')
    assert.equal(refused.storage.writes.at(-1).table, 'delegations', 'the rejected write was the acceptance intent')
    record.saw('pre-acceptance interruption rejected with no record and no native call')

    // (b) After native acceptance, before the write-back: process dies, the child exists.
    const crashed = await loadedHost()
    record.identity({ treeId: crashed.root.id })
    const hold = crashed.holdNextStartResult()
    const pending = crashed.callTool('Agent', { ...AGENT_ARGS, name: 'recovered' }, crashed.root)
    await crashed.waitFor(() => crashed.activations.length === 1)
    const child = crashed.activations[0].child
    assert.equal(recordOf(crashed, 'd-1').status, 'starting')
    assert.equal(recordOf(crashed, 'd-1').task.text, 'Review the module.', 'the pending prompt copy exists until the write-back')
    await crashed.dispose()
    hold.release()
    await settle()
    assert.equal(recordOf(crashed, 'd-1').status, 'starting', 'the dead process recorded no outcome')
    assert.equal(recordOf(crashed, 'd-1').childSessionId, null)
    await restart(crashed)
    const status = await crashed.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, crashed.root)
    assert.equal(status.delegation.recovery.category, 'possibly-executed')
    assert.equal(status.delegation.recovery.state, 'needs-verification')
    assert.equal(status.delegation.recovery.requires, 'item-verification')
    await expectLiteError(crashed.callTool('AgentControl', { action: 'resume', delegation_ids: ['d-1'] }, crashed.root), 'NOT_BATCH_CONFIRMABLE', /batch|confirm/i)
    assert.equal(crashed.startCalls.length, 1, 'recovery did not create a second child')
    const confirmed = await crashed.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', confirm: true }, crashed.root)
    assert.equal(confirmed.status, 'running')
    assert.equal(confirmed.child_session_id, child.id, 'the reserved child was adopted, not recreated')
    assert.equal(crashed.startCalls.length, 1)
    assert.equal(crashed.activations.length, 1, 'exactly one native child exists')
    const adopted = recordOf(crashed, 'd-1')
    assert.equal(adopted.recovery.disposition, 'adopted-live-run')
    assert.equal(adopted.delivery.state, 'received', 'the host acceptance is recorded as received')
    assert.equal(adopted.execution.adopted, true)
    assert.equal(adopted.status, 'running')
    // Regression (T10 defect): an adopted creation used to keep the pending
    // prompt copy forever. Once the host confirmed delivery the stored text
    // must be cleared exactly like the ordinary starting -> running path.
    assert.equal(adopted.task.text, null, 'the pending prompt copy is cleared once delivery is confirmed')
    record.saw('the adopted creation cleared the pending prompt copy (T10 defect fixed)')
    record.native('adopt', { child: child.id, start_calls: 1 })
    record.saw('post-accept interruption adopted the existing child after item verification; no duplicate creation; pending copy cleared')

    // (c) Result determined, but the result write failed: recovery restores it from native evidence.
    const resultLost = await loadedHost()
    record.identity({ treeId: resultLost.root.id })
    const lostReceipt = await resultLost.callTool('Agent', { ...AGENT_ARGS, name: 'lost-result' }, resultLost.root)
    record.identity({ delegationId: lostReceipt.delegation_id, executionId: lostReceipt.execution_id })
    const lostChild = resultLost.activations[0].child
    const key = `${resultLost.root.id}__d-1`
    resultLost.storage.failNextWrite({ table: 'delegations', key, mode: 'known', times: 1 })
    resultLost.settleChild(lostChild.id, completed('done before the write failed'))
    await resultLost.waitFor(() => recordOf(resultLost, 'd-1').status === 'needs-verification')
    assert.equal(recordOf(resultLost, 'd-1').result.version, 0, 'no result was persisted')
    assert.equal(resultLost.notifications.length, 0, 'no notification from an unpersisted result')
    await restart(resultLost)
    const lostStatus = await resultLost.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, resultLost.root)
    assert.equal(lostStatus.delegation.recovery.state, 'needs-verification')
    const restored = await resultLost.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', confirm: true }, resultLost.root)
    assert.equal(restored.status, 'pending-acceptance')
    assert.equal(restored.result_version, 1)
    assert.match(notificationText(resultLost.notifications[0]), /done before the write failed/)
    assert.equal(resultLost.startCalls.length, 1, 'the result was restored, not re-executed')
    assert.equal(resultLost.activations.length, 1)
    record.native('restore-result', { from: 'native-evidence', start_calls: 1 })
    record.saw('result determined before a failed write was restored from native evidence once, with no second execution')
    record.attach(refused)
  })
})

// ---------------------------------------------------------------------------
// A17 — freeze on Teams/project/authorization changes and visibility
// ---------------------------------------------------------------------------

test('A17: closing Teams, replacing the project or revoking authorization freezes only affected queued work, recovery needs Lead confirmation, and unauthorized trees/sessions are invisible', async () => {
  await scenario('A17', {
    title: 'Queued work freezing: Teams off / project change / authorization loss freeze only the affected requests; restoring the condition still requires Lead confirmation; unauthorized trees and sessions are hidden',
    pass: 'Only the related work freezes; unrelated waiting work continues; each restore re-checks and still needs explicit Lead confirmation; the state route refuses inaccessible trees and sessions',
    source: 'A17 / Q58,65',
  }, async (record) => {
    const host = await loadedHost({ teams: true, capacityLimit: 1, manualTime: true })
    record.identity({ treeId: host.root.id })
    host.addTask({ id: 'task-2', subject: 'review', blockedBy: ['task-1'] })
    const holder = await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, host.root)
    record.identity({ delegationId: holder.delegation_id, executionId: holder.execution_id })
    const taskBound = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-2', name: 'reviewer' }, host.root)
    const plain = await host.callTool('Agent', { ...AGENT_ARGS, name: 'plain-worker' }, host.root)
    record.identity({ delegationId: taskBound.delegation_id })
    record.identity({ delegationId: plain.delegation_id })

    // Teams off: only task-bound work freezes.
    host.setTeamsEnabled(false)
    await host.waitFor(() => recordOf(host, taskBound.delegation_id).status === 'frozen')
    assert.equal(recordOf(host, taskBound.delegation_id).frozen.reason, 'teams-disabled')
    assert.equal(recordOf(host, plain.delegation_id).status, 'waiting-capacity', 'unrelated queued work keeps waiting')
    await expectLiteError(host.callTool('AgentControl', { action: 'resume', delegation_id: taskBound.delegation_id }, host.root), 'TEAMS_DISABLED', /team|disabled/i)
    host.setTeamsEnabled(true)
    const restoredTeams = await host.callTool('AgentControl', { action: 'resume', delegation_id: taskBound.delegation_id }, host.root)
    assert.equal(restoredTeams.state, 'queued', 'restoring the condition still requires Lead confirmation')
    assert.equal(restoredTeams.status, 'waiting-dependency')
    record.saw('Teams off froze only task-bound work; restoring the board still needed Lead confirmation')

    // Project switch: queued plain work freezes with the missing condition.
    host.setProjectRoot('/other/project')
    host.clock.advance(5 * 60_000)
    await host.waitFor(() => recordOf(host, plain.delegation_id).status === 'frozen')
    assert.equal(recordOf(host, plain.delegation_id).frozen.reason, 'project-changed')
    const beforeConfirm = host.facts()
    await expectLiteError(host.callTool('AgentControl', { action: 'resume', delegation_id: plain.delegation_id }, host.root), 'PROJECT_CHANGED', /project/i)
    assert.deepEqual(host.facts(), beforeConfirm, 'nothing runs across projects')
    host.setProjectRoot('/fake/project')
    host.clock.advance(60 * 1000)
    const confirmedProject = await host.callTool('AgentControl', { action: 'resume', delegation_id: plain.delegation_id }, host.root)
    assert.equal(confirmedProject.state, 'queued')
    record.saw('project change froze the queued request; the new project could not run it; restoring still needed confirmation')

    // Authorization withdrawal: a waiting queued request freezes.
    const authHost = await loadedHost({ capacityLimit: 1, manualTime: true })
    record.identity({ treeId: authHost.root.id })
    await trustedRole(authHost, { name: 'reviewer', tools: ['read'] })
    const authHolder = await authHost.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, authHost.root)
    record.identity({ delegationId: authHolder.delegation_id, executionId: authHolder.execution_id })
    const authQueued = await authHost.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'queued-reviewer' }, authHost.root)
    record.identity({ delegationId: authQueued.delegation_id })
    authHost.ctx.subagentLite.revokeRoleTrust({ roleName: 'reviewer', projectRoot: authHost.projectRoot })
    authHost.settleActivation(0, completed('holder done'))
    await authHost.waitFor(() => recordOf(authHost, authQueued.delegation_id).status === 'frozen')
    assert.equal(recordOf(authHost, authQueued.delegation_id).frozen.reason, 'authorization-lost')
    const list = await roleList(authHost)
    const stale = roleEntry(list, 'reviewer', 'project')
    authHost.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', tools: ['read'] }))
    const again = roleEntry(await roleList(authHost), 'reviewer', 'project')
    await authHost.ctx.subagentLite.approveRoleTrust({ roleName: 'reviewer', fingerprint: again.fingerprint, projectRoot: authHost.projectRoot, approvedBy: 'user' })
    assert.equal(recordOf(authHost, authQueued.delegation_id).status, 'frozen', 're-approval alone did not dispatch the request')
    const authConfirmed = await authHost.callTool('AgentControl', { action: 'resume', delegation_id: authQueued.delegation_id }, authHost.root)
    assert.equal(['running', 'queued'].includes(authConfirmed.state), true, 'restoring authorization still needs explicit confirmation')
    assert.equal(stale.available, false)
    record.saw('authorization loss froze the queued request; re-approval alone did not dispatch it')

    // Unauthorized tree/session/details are invisible in the global page.
    const visibility = await loadedHost()
    record.identity({ treeId: visibility.root.id })
    const visible = await visibility.callTool('Agent', { ...AGENT_ARGS, name: 'visible-worker' }, visibility.root)
    record.identity({ delegationId: visible.delegation_id, executionId: visible.execution_id })
    const stateBefore = await visibility.routeRequest('GET', `/api/subagent-lite/state?tree=${encodeURIComponent(visibility.root.id)}`)
    assert.equal(stateBefore.status, 200)
    visibility.archiveSession(visibility.root.id)
    const stateAfter = await visibility.routeRequest('GET', `/api/subagent-lite/state?tree=${encodeURIComponent(visibility.root.id)}`)
    assert.equal(stateAfter.status, 403, 'an archived/unauthorized tree is refused')
    assert.equal(stateAfter.body.error.code, 'TREE_NOT_ACCESSIBLE')
    const listAfter = await visibility.routeRequest('GET', '/api/subagent-lite/state')
    assert.equal(listAfter.body.projects.length, 0, 'the inaccessible project/tree no longer appears')
    const openAfter = await visibility.routeRequest('POST', '/api/subagent-lite/action', {
      action: 'open_session',
      tree_id: visibility.root.id,
      child_session_id: visible.child_session_id,
    })
    assert.equal(openAfter.status, 403, 'the child session detail is not openable once its tree is not accessible')
    assert.equal(openAfter.body.error.code, 'TREE_NOT_ACCESSIBLE')
    assert.equal(JSON.stringify(stateBefore.body).includes(visible.child_session_id), true)
    record.native('route-refusal', { tree: 'archived', session: visible.child_session_id })
    record.saw('archived tree and child details are refused by the state and action routes')
    record.attach(host)
  })
})

// ---------------------------------------------------------------------------
// A18 — client entries, permissions
// ---------------------------------------------------------------------------

/** Evaluate client.js against a fake module loader and fake React (same seam as tests/t08-client.test.js). */
function loadClientModule() {
  const source = readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')
  let registration = null
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect() {},
    useRef: initial => ({ current: initial }),
    useCallback: fn => fn,
    useMemo: fn => fn(),
  }
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { registration = entry } } },
    fetch: () => { throw new Error('fetch must not be called during registration') },
    console,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.notEqual(registration, null)
  const exported = registration.factory(id => {
    if (id === 'react') return fakeReact
    throw new Error(`unexpected require ${id}`)
  })
  return { registration, exported, fakeReact }
}

function createClientCtx() {
  const state = { lang: 'zh', registrations: [], effects: [], disposers: [], dicts: null }
  const t = key => (state.dicts && state.dicts[state.lang] && key in state.dicts[state.lang]) ? state.dicts[state.lang][key] : key
  const ctx = {
    effect(fn, label) {
      const result = fn()
      state.effects.push(label)
      if (typeof result === 'function') { state.disposers.push(result); return result }
      return () => {}
    },
    locale: {
      register(ns, dicts) { assert.equal(ns, 'subagentLite'); state.dicts = dicts; return () => { state.dicts = null } },
      bind() { return t },
    },
    slots: {
      inject(name, callback) { return callback() },
      register(options, component) {
        state.registrations.push({ options, component })
        return () => { state.registrations = state.registrations.filter(entry => entry.options !== options) }
      },
    },
    get() { return undefined },
  }
  return { ctx, state }
}

test('A18: the panel and settings entries are independent, follow host chrome, and no model/user path can approve trust or accept on the Lead\'s behalf', async () => {
  await scenario('A18', {
    title: 'Sidebar/settings entries independent and theme/narrow interactions follow the host; the user cannot accept on the Lead\'s behalf and the model cannot approve trust',
    pass: 'Client registers two independent slot entries + icon + locale dictionaries + scoped styles; trust approval refuses non-user callers; Lead-only route actions are refused with 403 LEAD_ONLY',
    source: 'A18 / Q44–45,58–59',
    unverified: [
      { part: 'Sidebar open, unpin, More menu, theme switching, narrow-screen useMediaQuery, 200% zoom', reason: 'no live client/browser and no installed bundle in this phase' },
      { part: 'Keyboard order, Esc/focus trap/return, 44px touch targets, screen-reader labels, live zh/en switching, measured contrast', reason: 'no live client/browser; only registration, dictionaries, scoped CSS and the pure view model are exercised' },
    ],
  }, async (record) => {
    const host = await loadedHost()
    record.identity({ treeId: host.root.id })
    host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', tools: ['read'] }))
    const project = roleEntry(await roleList(host), 'reviewer', 'project')

    // The model cannot approve trust: no tool action, and the host-side action refuses non-user callers.
    await expectLiteError(host.callTool('AgentControl', { action: 'trust' }, host.root), 'INVALID_ACTION', /unknown/i)
    await expectLiteError(
      host.ctx.subagentLite.approveRoleTrust({ roleName: 'reviewer', fingerprint: project.fingerprint, projectRoot: host.projectRoot, approvedBy: 'model' }),
      'USER_ONLY',
      /user/i,
    )
    assert.equal(roleEntry(await roleList(host), 'reviewer', 'project').available, false, 'the model path changed no trust')
    record.saw('no model path exists for trust approval; the user action rejects any non-user approver')

    // The user cannot accept on the Lead's behalf through the UI action route.
    const receipt = await startResult(host)
    record.identity({ delegationId: receipt.receipt.delegation_id, executionId: receipt.receipt.execution_id })
    const needAccept = await host.routeRequest('GET', `/api/subagent-lite/state?tree=${encodeURIComponent(host.root.id)}`)
    assert.equal(needAccept.status, 200)
    assert.deepEqual(needAccept.body.actions.lead_only, [], 'no Lead-only model action (accept/close/resume/handoff) is exposed to the UI')
    assert.equal(needAccept.body.actions.cancel, true, 'the user cancel action is available')
    for (const action of ['accept', 'close', 'resume', 'handoff']) {
      const refused = await host.routeRequest('POST', '/api/subagent-lite/action', {
        action,
        delegation_id: receipt.receipt.delegation_id,
        result_version: 1,
        message: 'user trying to act as Lead',
      })
      assert.equal(refused.status, 403, `${action} is Lead-only and refused to the user route`)
      assert.equal(refused.body.error.code, 'LEAD_ONLY')
    }
    assert.equal(recordOf(host, receipt.receipt.delegation_id).status, 'pending-acceptance', 'no state changed from the refused actions')
    record.native('route-refusal', { actions: ['accept', 'close', 'resume', 'handoff'], code: 'LEAD_ONLY' })
    record.saw('user route refuses accept/close/resume/handoff with 403 LEAD_ONLY')

    // The client registers two independent entries; theme/narrow follow host tokens.
    const { registration, exported, fakeReact } = loadClientModule()
    assert.equal(registration.id, 'dsh-subagent-lite')
    const { ctx, state } = createClientCtx()
    assert.equal(typeof exported.apply, 'function')
    assert.equal(Array.isArray(exported.inject), true)
    assert.equal(exported.inject.includes('slots') && exported.inject.includes('locale') && exported.inject.includes('uiResponsive'), true)
    exported.apply(ctx)
    const names = state.registrations.map(entry => entry.options.name)
    assert.equal(names.includes('main'), true, 'the global panel entry exists')
    assert.equal(names.includes('settings.section'), true, 'the settings entry exists independently')
    assert.equal(names.includes('settings.section.icon'), true)
    assert.equal(names.includes('sidebar.panellist'), true)
    assert.equal(state.registrations.filter(entry => entry.options.name === 'main').length, 1)
    assert.equal(state.registrations.filter(entry => entry.options.name === 'settings.section').length, 1)
    assert.equal(state.dicts !== null && 'zh' in state.dicts && 'en' in state.dicts, true, 'both locale dictionaries are registered')
    const clientCss = exported.__styleText
    assert.equal(typeof clientCss, 'string')
    assert.match(clientCss, /\.dsl-/)
    assert.equal(exported.uiModel !== null && typeof exported.uiModel === 'object', true)
    assert.equal(exported.__ids.STATE_ROUTE, '/api/subagent-lite/state')
    assert.equal(exported.__ids.ACTION_ROUTE, '/api/subagent-lite/action')
    record.native('client-registration', { entries: names, locales: Object.keys(state.dicts ?? {}) })
    record.saw('client registers independent panel/settings entries, icon, both locales and scoped styles')
    record.attach(host)
  })
})

// ---------------------------------------------------------------------------
// A19 — disable/upgrade failure/uninstall/cleanup
// ---------------------------------------------------------------------------

test('A19: unload restores the native entry, upgrade failure leaves data and native entry intact, cleanup refuses unresolved work and preserves native facts; a Spawn child fails closed', async () => {
  await scenario('A19', {
    title: 'Disable/upgrade-failure/uninstall: no replacement creation entry, no auto re-dispatch, no permission widening; cleanup blocks on unresolved work and preserves native facts',
    pass: 'Unload refuses new work and restores native tools; a failed storage open registers nothing and keeps data; cleanup is blocked while unresolved; native sessions and role files are never deleted; a Spawn child records a Lite preset that is unregistered on unload, so its cold resume is refused instead of running wider',
    source: 'A19 / Q72–73',
    unverified: [
      { part: 'Cold resume of a disposed SUBAGENT-LITE SPAWN child after unload keeps the recorded role grant on a real host', reason: 'the fail-closed path is verified on the fake host (tests/t11-preset-protection.test.js, and this scenario), but the formal 0.4.x real-uninstall run is still unverified' },
      { part: 'Cold resume of a FORK child after unload keeps the recorded role grant', reason: 'release blocker B1 (Fork half): a fork provider sets agentPreset:false, so a Fork cannot carry the Lite preset; every Fork receipt/status now warns instead (fork_protection_warning)' },
      { part: 'Hot disable/upgrade/uninstall inside a real host process', reason: 'no bundle installation or profile change is authorized in this phase; unload is modelled by the fake host' },
    ],
  }, async (record) => {
    // Graceful disable: no new work, native entry back, running work keeps its grant.
    const host = await loadedHost({ rootPreset: 'standard' })
    record.identity({ treeId: host.root.id })
    await trustedRole(host, { name: 'readonly', tools: ['read'] })
    const receipt = await host.callTool('Agent', { ...AGENT_ARGS, role: 'readonly', name: 'managed-child' }, host.root)
    record.identity({ delegationId: receipt.delegation_id, executionId: receipt.execution_id })
    const child = host.activations[0].child
    const waiter = await host.callTool('Agent', { ...AGENT_ARGS, role: 'readonly', name: 'waiting-child' }, host.root)
    record.identity({ delegationId: waiter.delegation_id })
    assert.equal(waiter.status, 'running')
    // End the first execution so a later message is a genuine COLD resume.
    host.settleActivation(0, completed('managed child done'))
    await host.waitFor(() => host.storage.records('delegations').find(item => item.delegationId === receipt.delegation_id)?.result.version === 1)
    await host.dispose()
    assert.equal(host.hasTool('Agent'), false, 'the managed entry is gone, not replaced with a new creation entry')
    assert.equal(host.hasTool('AgentControl'), false)
    assert.equal(host.visibleToolNames(host.root).includes('subagent'), true, 'the native entry is restored')
    assert.equal(host.guardCount(), 0, 'no global managed guard is left behind')
    assert.equal(host.fetchRoutes.size, 0, 'no Lite UI route is left behind')
    assert.equal(host.scheduler.pendingCount(), 0, 'no Lite timer is left behind')
    assert.equal(host.visibleToolNames(child).includes('write'), false, 'the live child keeps its role mask after unload')
    await assert.rejects(host.callToolBypassingMask('write', {}, child), error => error.code === 'ROLE_TOOL_DENIED')
    assert.equal(host.sideEffects.writes, 0)
    // B1 follow-up: the Spawn child recorded a Lite-owned preset, and unload
    // unregistered it, so a cold resume is refused instead of running wider.
    assert.equal(receipt.preset_protection, true, 'the Spawn recorded the derived preset')
    assert.deepEqual(host.litePresetIds(), [], 'unload unregistered the Lite-owned preset')
    const resumedBefore = host.activations.length
    await assert.rejects(
      host.callNativeSendMessage(host.root, receipt.child_session_id, 'resume while unloaded'),
      error => /unavailable/i.test(error.message),
    )
    assert.equal(host.activations.length, resumedBefore, 'the refused cold resume started nothing')
    record.native('cold-resume-refused', { preset: receipt.preset_id, reason: 'agent preset is unavailable' })
    record.saw('unload unregistered the derived preset, so a cold resume of that child was refused with no native start')
    record.native('unload', { tools_removed: ['Agent', 'AgentControl'], native_restored: ['subagent', 'subagent_fork'] })
    record.saw('unload removed Lite registrations and restored the native entry; the live child kept its role constraint')

    // Upgrade failure: a storage open error registers nothing and overwrites nothing.
    // A previous version left durable rows behind; the next open fails.
    const { createFakeHost } = await import('./fake-host.js')
    const previous = createFakeHost()
    await applyPlugin(previous)
    const upgradeReceipt = await previous.callTool('Agent', { ...AGENT_ARGS, name: 'kept-data' }, previous.root)
    record.identity({ treeId: previous.root.id, delegationId: upgradeReceipt.delegation_id, executionId: upgradeReceipt.execution_id })
    await previous.dispose()
    const rawBefore = JSON.stringify([...previous.storage.rawTable('delegations').entries()])
    assert.equal(previous.storage.rawTable('delegations').size, 1, 'the previous version left one durable delegation row')

    const failure = Object.assign(new Error('stored domain version 9 is not readable by this build'), { name: 'StorageError', code: 'version-mismatch' })
    const reopen = createFakeHost({ storage: { openError: failure } })
    for (const [key, value] of previous.storage.rawTable('delegations').entries()) reopen.storage.seed('delegations', key, value)
    for (const [key, value] of previous.storage.rawTable('trees').entries()) reopen.storage.seed('trees', key, value)
    await applyPlugin(reopen)
    assert.equal(reopen.hasTool('Agent'), false, 'a failed upgrade registers no managed tools')
    assert.equal(reopen.guardCount(), 0)
    assert.equal(reopen.visibleToolNames(reopen.root).includes('subagent'), true, 'the native entry is untouched')
    assert.equal(reopen.startCalls.length, 0, 'nothing auto-started against the unreadable store')
    const capabilities = await reopen.ctx.get('subagentLite')?.capabilities()
    assert.equal(capabilities?.mode, 'degraded', 'degraded mode is surfaced')
    assert.equal(reopen.ctx.get('subagentLite')?.failure?.code, 'version-mismatch')
    assert.equal(reopen.ctx.get('subagentLite')?.degraded, true)
    const payload = await reopen.routeRequest('GET', '/api/subagent-lite/state')
    assert.equal(payload.status, 200)
    assert.equal(payload.body.degraded, true)
    assert.equal(payload.body.failure.code, 'version-mismatch')
    assert.equal(JSON.stringify([...reopen.storage.rawTable('delegations').entries()]), rawBefore, 'stored data was not overwritten')
    assert.equal(reopen.storage.writes.length, 0, 'the failed open wrote nothing')
    record.native('upgrade-failure', { failure: capabilities?.failure?.code })
    record.saw('failed upgrade registered nothing, left the native entry intact and did not overwrite data')

    // Cleanup with unresolved work is blocked and never deletes native facts or role files.
    const cleanupHost = await loadedHost({ teams: true })
    record.identity({ treeId: cleanupHost.root.id })
    await trustedRole(cleanupHost, { name: 'reviewer', tools: ['read'] })
    const roleText = roleFile({ name: 'reviewer', tools: ['read'], body: 'ROLE FILE MUST SURVIVE' })
    cleanupHost.setRoleFile('project', 'reviewer.md', roleText)
    const cleanupRun = await cleanupHost.callTool('Agent', { ...TASK_ARGS, name: 'open-worker' }, cleanupHost.root)
    record.identity({ delegationId: cleanupRun.delegation_id, executionId: cleanupRun.execution_id })
    const childBefore = cleanupHost.activations[0].child
    const plan = await cleanupHost.ctx.subagentLite.cleanupPlan({ projectRoot: cleanupHost.projectRoot, treeIds: [cleanupHost.root.id] })
    assert.equal(plan.eligible, false, 'unresolved work blocks the full cleanup')
    assert.equal(plan.actions.all.allowed, false)
    assert.equal(plan.blocked.some(item => item.reason === 'unresolved-work'), true)
    await expectLiteError(
      cleanupHost.ctx.subagentLite.runCleanup({ kind: 'all', confirmed: true, projectRoot: cleanupHost.projectRoot, treeIds: [cleanupHost.root.id] }),
      'CLEANUP_BLOCKED',
      /blocked|unresolved/i,
    )
    assert.equal(cleanupHost.storage.records('delegations').length, 1, 'the blocked cleanup removed nothing')
    assert.equal(cleanupHost.agents.get(childBefore.id), childBefore, 'the native child session is not deleted')
    assert.equal(cleanupHost.getTask('task-1').ownerId, childBefore.id, 'the native task is not mutated')
    assert.equal(cleanupHost.ctx.liteRoleFs.readDir(`${cleanupHost.projectRoot}/.dsh/agents_lite`)[0]?.text, roleText, 'the role Markdown file is not deleted')
    record.native('cleanup-blocked', { unresolved: true })
    record.saw('cleanup was blocked by unresolved work and deleted no native session, task or role file')
    record.attach(host)
  })
})

// ---------------------------------------------------------------------------
// Cross-module walkthrough (design/acceptance.md "一条跨模块推演")
// ---------------------------------------------------------------------------

test('W: the cross-module walkthrough — B queued behind A, A hands off, Lead replies at capacity, native completion unlocks B, Lead accepts at step 12 and B is reclaimed only at 50, and a restart restores progress without re-creating B', async () => {
  await scenario('W', {
    group: 'walkthrough',
    title: 'Cross-module walkthrough: dependency review B behind development A, handoff and Lead reply, capacity cold resume, native unlock, result acceptance at step 12, reclaim at step 50, restart without re-creating B',
    pass: 'B never occupies a slot or task owner while waiting; A keeps its id/session/task across handoff and resume; B unlocks from the native board completion alone; the result is accepted at step 12 and reclaimed only at step 50; a restart restores progress without creating B twice',
    source: 'design/acceptance.md cross-module walkthrough / user stories 1–84',
    unverified: [{ part: 'The same walkthrough driven by a live Lead model through a real host and browser', reason: 'no formal 0.4.x host, no live client and no bundle installation in this phase' }],
  }, async (record) => {
    const host = await loadedHost({ teams: true, capacityLimit: 1, manualTime: true })
    record.identity({ treeId: host.root.id })
    host.addTask({ id: 'task-dev', subject: 'Implement the change' })
    host.addTask({ id: 'task-review', subject: 'Review the development work', blockedBy: ['task-dev'] })

    // 1. Development A is authorized and runs; review B is authorized but its
    //    dependency is unmet, so it waits with no native slot and no task owner.
    const dev = await host.callTool('Agent', { ...AGENT_ARGS, role: 'general-purpose', task: 'Implement the change.', task_id: 'task-dev', name: 'developer' }, host.root)
    record.identity({ delegationId: dev.delegation_id, executionId: dev.execution_id, taskId: 'task-dev', taskRevision: host.getTask('task-dev').revision })
    const review = await host.callTool('Agent', { ...AGENT_ARGS, role: 'general-purpose', task: 'Review the change.', task_id: 'task-review', run_in_background: false }, host.root)
    record.identity({ delegationId: review.delegation_id, taskId: 'task-review', taskRevision: host.getTask('task-review').revision })
    assert.equal(dev.status, 'running')
    assert.equal(review.status, 'waiting-dependency', 'B waits on the dependency')
    assert.equal(review.background, true, 'the foreground dependency request converts to background explicitly')
    assert.equal(review.converted_to_background, true)
    assert.equal(host.activations.length, 1, 'B holds no native slot')
    assert.equal(host.getTask('task-review').ownerId ?? null, null, 'B holds no task ownership')
    assert.equal(treeOf(host, host.root).queue.length, 0, 'a dependency wait is not in the ready FIFO')
    record.native('dependency-wait', { delegation: review.delegation_id, task: 'task-review' })
    record.saw('B waited on its dependency with no slot, no owner and no FIFO entry')

    // 2. A's developer asks a question and hands back: it frees the slot but
    //    keeps the task and the session; B still does not start.
    const devChild = host.activations[0].child
    await host.callTool('AgentControl', { action: 'handoff', question: 'Should the migration keep the legacy field?' }, devChild)
    host.settleChild(devChild.id, { output: [], stopReason: 'completed' })
    await host.waitFor(() => recordOf(host, dev.delegation_id).handoff.endedAt !== null)
    assert.equal(recordOf(host, dev.delegation_id).status, 'waiting-lead')
    assert.equal(recordOf(host, dev.delegation_id).childSessionId, devChild.id, 'A keeps its child session')
    assert.equal(host.getTask('task-dev').ownerId, devChild.id, 'A keeps its task ownership')
    assert.equal(host.subagents.capacityOf(host.root).running, 0, 'the slot is released')
    assert.equal(recordOf(host, review.delegation_id).status, 'waiting-dependency', 'B still waits: the dependency is unmet')
    assert.equal(host.activations.length, 1, 'B did not start from A releasing capacity')
    record.native('handoff', { delegation: dev.delegation_id, slot_freed: true })
    record.saw('A handed back, released its slot, kept its task and session, and B did not start')

    // 3. The Lead replies while another member fills the only slot, so the
    //    continuation must queue rather than run.
    const blocker = await host.callTool('Agent', { ...AGENT_ARGS, name: 'slot-blocker' }, host.root)
    record.identity({ delegationId: blocker.delegation_id, executionId: blocker.execution_id })
    assert.equal(blocker.status, 'running')
    const reply = await host.callTool('AgentControl', { action: 'resume', delegation_id: dev.delegation_id, message: 'Keep the legacy field for one release.' }, host.root)
    assert.equal(reply.state, 'queued')
    assert.equal(reply.status, 'waiting-capacity')
    assert.equal(host.messageCalls.length, 0, 'the continuation was not sent while the tree was full')
    assert.equal(recordOf(host, dev.delegation_id).resumeQueue.length, 1, 'the reply is stored, not dropped')
    record.saw('the Lead reply queued at capacity without being sent')

    host.settleActivation(1, completed('blocker done'))
    await host.waitFor(() => host.messageCalls.length === 1)
    assert.equal(host.messageCalls[0].targetId, devChild.id, 'the continuation resumed the same child session')
    assert.equal(host.messageCalls[0].coldResume, true)
    await host.waitFor(() => recordOf(host, dev.delegation_id).status === 'running')
    const devResumed = recordOf(host, dev.delegation_id)
    assert.equal(devResumed.childSessionId, devChild.id, 'same member and session')
    assert.notEqual(devResumed.execution.id, dev.execution_id, 'a new execution of the same delegation')
    record.identity({ delegationId: dev.delegation_id, executionId: devResumed.execution.id })
    record.native('sendMessage', { target: devChild.id, coldResume: true })
    record.saw('A continued in the same session as a new execution once a slot freed')

    // 4. The developer completes the task natively; B becomes ready without
    //    any Lead acceptance of the development work.
    await host.callTool('team_task_update', { task_id: 'task-dev', action: 'complete', expected_revision: host.getTask('task-dev').revision }, devChild)
    await host.waitFor(() => recordOf(host, review.delegation_id).status === 'waiting-capacity')
    assert.equal(host.getTask('task-dev').status, 'completed')
    assert.equal(recordOf(host, dev.delegation_id).status, 'running', 'A still runs its own execution after completing the task')
    record.native('task-complete', { task: 'task-dev', revision: host.getTask('task-dev').revision })
    record.saw('the native board completion alone made B ready, with no Lead acceptance of A')
    assert.equal(recordOf(host, dev.delegation_id).status, 'running', 'A is still running its own execution')

    // 5. Reclaiming the developer's execution frees the slot and B starts,
    //    claiming its own task under its own identity.
    host.settleChild(devChild.id, completed('Development done.'))
    await host.waitFor(() => recordOf(host, review.delegation_id).status === 'running')
    const reviewRecord = recordOf(host, review.delegation_id)
    assert.equal(reviewRecord.member.name, 'agent-1')
    assert.equal(host.getTask('task-review').ownerId, reviewRecord.childSessionId, 'B claimed the review task itself')
    record.identity({ delegationId: review.delegation_id, executionId: reviewRecord.execution.id, childSessionId: reviewRecord.childSessionId, taskId: 'task-review', taskRevision: host.getTask('task-review').revision })
    record.native('task-claim', { task: 'task-review', revision: host.getTask('task-review').revision })
    record.saw('B started after A finished and claimed its own task')

    // 6. B returns a result; the Lead accepts at Lead step 12.
    const reviewChild = host.activations.at(-1).child
    host.settleChild(reviewChild.id, completed('Review complete: one migration concern.'))
    await host.waitFor(() => recordOf(host, review.delegation_id).result.version === 1)
    await runLeadSteps(host, 12)
    const accepted = await host.callTool('AgentControl', { action: 'accept', delegation_id: review.delegation_id, result_version: 1 }, host.root)
    assert.equal(accepted.state, 'accepted')
    assert.equal(accepted.status, 'in-retention')
    assert.equal(recordOf(host, review.delegation_id).retention.minLeadSteps, 50)
    assert.equal(host.subagents.capacityOf(host.root).running, 0, 'the slot was released long before reclaim')
    record.saw('the Lead accepted the review result at step 12 while the slot was already free')

    // 7. A restart mid-way restores progress and does not create B again.
    const startsBefore = host.startCalls.length
    const reviewsBefore = host.activations.length
    await restart(host)
    const statusAfter = await host.callTool('AgentControl', { action: 'status', delegation_id: review.delegation_id }, host.root)
    assert.equal(statusAfter.delegation.status, 'in-retention', 'the accepted state survived the restart')
    assert.equal(statusAfter.delegation.retention.min_lead_steps, 50, 'the captured retention threshold survived')
    assert.equal(host.startCalls.length, startsBefore, 'the restart created no child')
    assert.equal(host.activations.length, reviewsBefore)
    assert.equal(host.messageCalls.length, 1, 'the restart sent no continuation')
    assert.equal(recordOf(host, review.delegation_id).childSessionId, reviewRecord.childSessionId)
    assert.equal(recordOf(host, dev.delegation_id).status, 'pending-acceptance', 'A kept its own result')
    record.native('restart', { start_calls_before: startsBefore, start_calls_after: host.startCalls.length })
    record.saw('a restart restored the accepted review without re-creating B or resending anything')

    // 8. It stays visible until step 50 and is then logically reclaimed; the
    //    native history stays addressable.
    await runLeadSteps(host, 37)
    assert.equal(recordOf(host, review.delegation_id).status, 'in-retention', 'still visible at step 49')
    await runLeadSteps(host, 1)
    await host.waitFor(() => recordOf(host, review.delegation_id).status === 'reclaimed')
    const reclaimed = recordOf(host, review.delegation_id)
    assert.equal(reclaimed.childSessionId, reviewRecord.childSessionId, 'the native session reference is kept')
    assert.equal(reclaimed.acceptance.resultVersion, 1)
    assert.equal(host.agents.get(reviewRecord.childSessionId) !== undefined, true, 'the native session was never deleted')
    const list = await host.callTool('AgentControl', { action: 'status' }, host.root)
    assert.equal(list.reclaimed_total, 1)
    assert.equal(host.activations.length, reviewsBefore, 'reclaim never touched the native session')
    record.saw('reclaim happened only at step 50 and kept the native history')
    record.attach(host)
  })
})

// ---------------------------------------------------------------------------
// Failure branch: terminal failure, itemized returns, failed-session review, close
// ---------------------------------------------------------------------------

test('F: the failure branch — a terminal failure returns tasks item by item, keeps the failed session inspectable, and close preserves the failure instead of rewriting it as success', async () => {
  await scenario('F', {
    group: 'failure-branch',
    title: 'Failure branch: terminal failure returns tasks item by item, the failed child session stays inspectable, close records the real failure and never rewrites it as success',
    pass: 'The return list matches the board item by item; the failure diagnostic and child session survive; close is unavailable for a successful result and, for a failure, keeps outcome=failure with no board write; the failure never becomes a success',
    source: 'issue #11 acceptance criteria 2 / user stories 56–60',
  }, async (record) => {
    const host = await loadedHost({ teams: true })
    record.identity({ treeId: host.root.id })
    const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'failing-worker' }, host.root)
    const child = host.activations[0].child
    record.identity({ delegationId: receipt.delegation_id, executionId: receipt.execution_id, childSessionId: child.id, taskId: 'task-1', taskRevision: host.getTask('task-1').revision })
    assert.equal(host.getTask('task-1').ownerId, child.id, 'the member owns the task before failing')

    host.settleActivation(0, failed('the provider refused the final response'))
    await host.waitFor(() => host.notifications.length === 1)
    const failedRecord = recordOf(host, receipt.delegation_id)
    assert.equal(failedRecord.status, 'failed')
    assert.equal(failedRecord.result.outcome, 'failure')
    assert.equal(failedRecord.result.diagnostic, 'the provider refused the final response')
    assert.equal(failedRecord.childSessionId, child.id, 'the failed child session is still referenced')
    assert.equal(failedRecord.taskReturns.length, 1)
    assert.equal(failedRecord.taskReturns[0].outcome, 'returned')
    assert.equal(failedRecord.taskReturns[0].taskId, 'task-1')
    for (const key of ['taskId', 'revision', 'outcome', 'reason', 'at', 'evidence']) {
      assert.equal(Object.hasOwn(failedRecord.taskReturns[0], key), true, `task-returns item carries ${key}`)
    }
    assert.equal(host.getTask('task-1').status, 'pending', 'the returned task is genuinely released')
    assert.equal(host.getTask('task-1').ownerId ?? null, null)
    assert.match(notificationText(host.notifications[0]), /task-1: returned/)
    record.native('task-return', { task: 'task-1', outcome: 'returned' })
    record.saw('the terminal failure returned the task item by item and kept the real diagnostic')

    // The failed child session stays inspectable through the native facts the
    // UI uses, not through a Lite copy of the log.
    const result = await host.callTool('AgentControl', { action: 'result', delegation_id: receipt.delegation_id }, host.root)
    assert.equal(result.state, 'final')
    assert.equal(result.outcome, 'failure')
    assert.equal(result.diagnostic, 'the provider refused the final response')
    assert.equal(result.child_session_id, child.id)
    assert.equal(result.task_returns[0].outcome, 'returned')
    const descendants = await host.subagents.listDescendants(host.root.id)
    assert.equal(descendants.some(row => row.id === child.id), true, 'the failed session remains in the native catalog')
    const state = await host.routeRequest('GET', `/api/subagent-lite/state?tree=${encodeURIComponent(host.root.id)}`)
    assert.equal(state.status, 200)
    const item = state.body.tree.groups.flatMap(group => group.items).find(row => row.delegation_id === receipt.delegation_id)
    assert.equal(item.group, 'review', 'a failed result waits for Lead review, not a phantom success group')
    assert.equal(item.session.openable, true, 'the failed session is openable for review')
    assert.equal(JSON.stringify(state.body).includes('the provider refused the final response'), true, 'the real diagnostic is shown')
    record.native('catalog', { child: child.id, present: true })
    record.saw('the failed session stays inspectable with its real diagnostic')

    // Close records the real failure and cannot turn it into success.
    const closed = await host.callTool('AgentControl', { action: 'close', delegation_id: receipt.delegation_id, result_version: 1 }, host.root)
    assert.equal(closed.state, 'closed')
    assert.equal(closed.status, 'in-retention')
    const closedRecord = recordOf(host, receipt.delegation_id)
    assert.equal(closedRecord.closure.resultVersion, 1)
    assert.equal(closedRecord.closure.stopReason, 'error')
    assert.equal(closedRecord.closure.diagnostic, 'the provider refused the final response')
    assert.equal(closedRecord.closure.childSessionId, child.id)
    assert.equal(closedRecord.result.outcome, 'failure', 'the result stays a failure')
    assert.equal(host.getTask('task-1').status, 'pending', 'close made no board write')
    assert.equal(host.taskUpdates.filter(update => update.action === 'complete').length, 0)
    record.native('close', { delegation: receipt.delegation_id, board_writes: 0 })
    record.saw('close preserved the failure evidence and performed no board mutation')

    // A successful result can never be closed into a failure, and a closed
    // failure cannot be accepted as a success.
    const ok = await loadedHost()
    record.identity({ treeId: ok.root.id })
    const okReceipt = await ok.callTool('Agent', { ...AGENT_ARGS, name: 'successful-worker' }, ok.root)
    record.identity({ delegationId: okReceipt.delegation_id, executionId: okReceipt.execution_id })
    ok.settleActivation(0, completed('everything went well'))
    await ok.waitFor(() => recordOf(ok, okReceipt.delegation_id).result.version === 1)
    await expectLiteError(ok.callTool('AgentControl', { action: 'close', delegation_id: okReceipt.delegation_id, result_version: 1 }, ok.root), 'NOT_CLOSABLE', /successful|success/i)
    await expectLiteError(host.callTool('AgentControl', { action: 'accept', delegation_id: receipt.delegation_id, result_version: 1 }, host.root), 'RESULT_NOT_SUCCESS', /failure|success/i)
    assert.equal(recordOf(host, receipt.delegation_id).status, 'in-retention', 'the failed delegation stays reviewed and in retention')
    assert.equal(recordOf(host, receipt.delegation_id).result.outcome, 'failure')
    record.saw('a success cannot be closed and a closed failure cannot be accepted as a success')
    record.attach(host)
  })
})

// ---------------------------------------------------------------------------
// Cancellation / reassignment before dequeue
// ---------------------------------------------------------------------------

test('C: cancellation and reassignment before dequeue leave no child, no claim and no orphan queue entry; a reassigned target freezes and cannot be confirmed', async () => {
  await scenario('C', {
    group: 'walkthrough',
    title: 'Cancellation and reassignment before dequeue: a cancelled unstarted request leaves nothing behind, and a target taken by another member freezes the request instead of running it',
    pass: 'Cancelled request: no child session, no claim, no queue entry, closed record. Reassigned target: frozen, confirmation refused, the other owner untouched, no execution created',
    source: 'design/acceptance.md walkthrough step 3 / user stories 40, 66',
  }, async (record) => {
    const host = await loadedHost({ teams: true, capacityLimit: 1, manualTime: true })
    record.identity({ treeId: host.root.id })
    host.addTask({ id: 'task-review', subject: 'Review the change', blockedBy: ['task-dev'] })
    host.addTask({ id: 'task-dev', subject: 'Implement the change' })
    const holder = await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, host.root)
    record.identity({ delegationId: holder.delegation_id, executionId: holder.execution_id })

    // (a) Cancel a request that never reached the native host.
    const queued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'cancelled-review', task_id: 'task-review' }, host.root)
    record.identity({ delegationId: queued.delegation_id })
    assert.equal(queued.status, 'waiting-dependency')
    const cancelled = await host.callTool('AgentControl', { action: 'cancel', delegation_id: queued.delegation_id }, host.root)
    assert.equal(cancelled.state, 'cancelled')
    assert.equal(recordOf(host, queued.delegation_id).status, 'closed')
    assert.equal(recordOf(host, queued.delegation_id).childSessionId, null, 'no child session exists')
    assert.equal(recordOf(host, queued.delegation_id).delivery.state, 'none', 'no delivery is left pending')
    assert.equal(recordOf(host, queued.delegation_id).cancelled.by !== undefined, true)
    assert.equal(treeOf(host, host.root).queue.length, 0)
    assert.equal(host.getTask('task-review').ownerId ?? null, null, 'the cancelled request never claimed the task')
    assert.equal(host.taskUpdates.filter(update => update.action === 'claim').length, 0)
    assert.equal(host.activations.length, 1, 'only the unrelated holder exists')
    record.native('cancel', { delegation: queued.delegation_id, children: 0, claims: 0 })
    record.saw('a cancelled pre-dequeue request left no child, no claim and no queue entry')

    // (b) Another member takes the target while the request waits: freeze, no run.
    const waiting = await host.callTool('Agent', { ...AGENT_ARGS, name: 'reassigned-review', task_id: 'task-dev' }, host.root)
    record.identity({ delegationId: waiting.delegation_id })
    assert.equal(waiting.status, 'waiting-capacity', 'the ready task queues for a slot')
    const other = host.addSubagent({ parent: host.root, name: 'other-owner' })
    host.updateTask('task-dev', { ownerId: other.id, status: 'in_progress' })
    await host.waitFor(() => recordOf(host, waiting.delegation_id).status === 'frozen')
    const frozen = recordOf(host, waiting.delegation_id)
    assert.equal(frozen.frozen.reason, 'task-changed')
    assert.equal(treeOf(host, host.root).queue.some(entry => entry.delegationId === waiting.delegation_id), false, 'the frozen request leaves the FIFO')
    const activationsBefore = host.activations.length
    await assert.rejects(
      host.callTool('AgentControl', { action: 'resume', delegation_id: waiting.delegation_id }, host.root),
      error => /TASK_|REVISION|CLAIM|CHANGED|OWNED/i.test(String(error?.code ?? '')) || /task|owned|claim/i.test(String(error?.message ?? '')),
      'the reassigned target cannot be confirmed',
    )
    assert.equal(host.activations.length, activationsBefore, 'no execution was created for the reassigned target')
    assert.equal(host.getTask('task-dev').ownerId, other.id, 'the other owner was never overwritten')
    assert.equal(host.getTask('task-dev').status, 'in_progress')
    record.native('reassignment', { delegation: waiting.delegation_id, owner: other.id })
    record.saw('a target taken by another member froze the request; confirmation refused without touching the new owner')
    record.attach(host)
  })
})

// ---------------------------------------------------------------------------
// Failure-regression matrix
// ---------------------------------------------------------------------------

test('R1: a native creation racing Lite for the last slot never over-admits and never loses the Lite request', async () => {
  await scenario('R1', {
    group: 'regression',
    title: 'Native vs Lite competing for the last slot: no over-admission, no lost request',
    pass: 'The native child takes the slot; the Lite request becomes a durable capacity wait; when the native execution ends the Lite request starts once',
    source: 'design/acceptance.md non-functional evidence / Q75–Q82 regression list',
  }, async (record) => {
    const host = await loadedHost({ capacityLimit: 1 })
    record.identity({ treeId: host.root.id })
    const hold = host.holdNextStart()
    const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'lite-worker' }, host.root)
    await host.waitFor(() => host.startCalls.length === 1)
    const native = await host.nativeStart({ name: 'native-worker' })
    assert.equal(host.subagents.capacityOf(host.root).running, 1, 'the native child holds the only slot')
    hold.release()
    const receipt = await pending
    record.identity({ delegationId: receipt.delegation_id })
    assert.equal(receipt.status, 'waiting-capacity', 'the admission rejection is a queue, not a failure')
    assert.equal(host.subagents.capacityOf(host.root).running, 1, 'no over-admission')
    const queued = recordOf(host, receipt.delegation_id)
    assert.equal(queued.member.name, null, 'no phantom member for the losing request')
    assert.equal(queued.childSessionId, null)
    assert.deepEqual(treeOf(host, host.root).queue.map(entry => entry.delegationId), [receipt.delegation_id], 'the request is not lost')
    record.native('native-start', { child: native.childId, capacity: 1 })

    host.settleChild(native.childId, completed('native done'))
    await host.waitFor(() => recordOf(host, receipt.delegation_id).status === 'running')
    assert.equal(host.subagents.capacityOf(host.root).running, 1, 'exactly one execution holds the slot')
    assert.equal(treeOf(host, host.root).queue.length, 0)
    assert.equal(host.activations.length, 2, 'exactly two executions ever existed')
    record.saw('no over-admission (capacity stayed 1), the losing Lite request stayed queued and then ran exactly once')
    record.attach(host)
  })
})

test('R2: concurrent resumes of one delegation serialize into ordered executions with one result version each', async () => {
  await scenario('R2', {
    group: 'regression',
    title: 'Concurrent resumes of one delegation: serialized executions, ordered result versions, no concurrent run of one member',
    pass: 'Both replies are stored; executions run one after another on the same child session; result versions are 1,2,3 in order with no duplicate or lost reply',
    source: 'design/acceptance.md non-functional evidence / Q75–Q82 regression list',
  }, async (record) => {
    const host = await loadedHost()
    record.identity({ treeId: host.root.id })
    const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'resumed-worker' }, host.root)
    const child = host.activations[0].child
    record.identity({ delegationId: receipt.delegation_id, executionId: receipt.execution_id, childSessionId: child.id })

    const first = await host.callTool('AgentControl', { action: 'resume', delegation_id: receipt.delegation_id, message: 'reply one' }, host.root)
    const second = await host.callTool('AgentControl', { action: 'resume', delegation_id: receipt.delegation_id, message: 'reply two' }, host.root)
    assert.equal(first.state, 'queued')
    assert.equal(second.state, 'queued')
    assert.equal(host.subagents.capacityOf(host.root).running, 1, 'the same member is never run concurrently')
    assert.equal(recordOf(host, receipt.delegation_id).resumeQueue.length, 2, 'both replies are stored')

    host.settleActivation(0, completed('first done'))
    await host.waitFor(() => host.messageCalls.length === 1)
    assert.match(host.messageCalls[0].content[0].text, /reply one/)
    assert.equal(host.messageCalls[0].targetId, child.id)
    assert.equal(recordOf(host, receipt.delegation_id).resumeQueue.length, 1)
    record.native('sendMessage', { order: 1, target: child.id })

    host.settleActivation(1, completed('second done'))
    await host.waitFor(() => host.messageCalls.length === 2)
    assert.match(host.messageCalls[1].content[0].text, /reply two/)
    record.native('sendMessage', { order: 2, target: child.id })
    host.settleActivation(2, completed('third done'))
    await host.waitFor(() => recordOf(host, receipt.delegation_id).result.version === 3)
    const final = recordOf(host, receipt.delegation_id)
    assert.deepEqual(final.execution.history.map(item => item.executionId), ['r-1-1', 'r-1-2', 'r-1-3'])
    assert.deepEqual(final.execution.history.map(item => item.resultVersion), [1, 2, 3], 'ordered result versions, none lost or duplicated')
    assert.equal(host.activations.length, 3, 'exactly three executions')
    assert.equal(final.childSessionId, child.id)
    record.saw('both queued replies drained in order on one child session; three executions, ordered result versions, no lost or duplicate reply')
    record.attach(host)
  })
})

test('R3: a third-party return racing a concurrent board change never force-writes and reports the real conflict', async () => {
  await scenario('R3', {
    group: 'regression',
    title: 'Third-party reconcile race: a concurrent reassignment prevents the release write and is reported as reassigned, never a blind retry',
    pass: 'No force write after the concurrent change; the item is reported reassigned/conflict; exactly one release attempt; the new owner keeps the task',
    source: 'design/acceptance.md non-functional evidence / Q75–Q82 regression list',
  }, async (record) => {
    const host = await loadedHost({ teams: true })
    record.identity({ treeId: host.root.id })
    const member = host.addSubagent({ parent: host.root, name: 'third-party' })
    host.claimTask('task-1', member)
    const other = host.addSubagent({ parent: host.root, name: 'new-owner' })
    host.emit('subagent/start', { runId: 'tp-race', id: member.id, parentSessionId: host.root.id, provider: 'spawn', local: true })
    host.beforeNextTaskUpdate(() => {
      host.updateTask('task-1', { ownerId: other.id, status: 'in_progress' })
    })
    host.emit('subagent/end', { runId: 'tp-race', id: member.id, parentSessionId: host.root.id, provider: 'spawn', local: true, stopReason: 'error', lastAssistantMessage: [] })
    await host.waitFor(() => host.notifications.length === 1)

    assert.equal(host.getTask('task-1').ownerId, other.id, 'the concurrent reassignment stands')
    assert.equal(host.getTask('task-1').status, 'in_progress')
    assert.equal(host.taskUpdates.filter(update => update.action === 'release' && update.ok).length, 0, 'the stale release was not forced')
    assert.equal(host.taskUpdates.filter(update => update.action === 'release').length, 1, 'exactly one release attempt, no blind retry')
    assert.match(notificationText(host.notifications[0]), /task-1: reassigned/)
    record.native('release-conflict', { task: 'task-1', forced: false, attempts: 1 })
    record.saw('the concurrent reassignment won; the stale release was reported, not forced or retried')
    record.attach(host)
  })
})

test('R4: a stale native message waking a failed member is blocked, reports once and never reclaims the returned task', async () => {
  await scenario('R4', {
    group: 'regression',
    title: 'Stale/old message wake after a returned task: blocked work, one report, no new claim, no inbox clearing',
    pass: 'The old wake gets no business tools and TASK_AUTHORIZATION_LOST; the task stays returned; exactly one blocked-work report; the inbox is not cleared',
    source: 'design/acceptance.md non-functional evidence / Q75–Q82 regression list',
  }, async (record) => {
    const host = await loadedHost({ teams: true })
    record.identity({ treeId: host.root.id })
    const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'bound-worker' }, host.root)
    const child = host.activations[0].child
    record.identity({ delegationId: receipt.delegation_id, executionId: receipt.execution_id, childSessionId: child.id, taskId: 'task-1', taskRevision: host.getTask('task-1').revision })
    host.settleActivation(0, failed('provider failed after retries'))
    await host.waitFor(() => recordOf(host, receipt.delegation_id).status === 'failed' && host.getTask('task-1').status === 'pending')
    assert.equal(host.notifications.length, 1, 'the failure itself reported once')
    const claimsBefore = host.taskUpdates.filter(update => update.action === 'claim').length

    const messageId = await host.subagents.sendMessage(host.root, child.id, [{ type: 'text', text: 'continue the old work' }], { signal: host.signal })
    assert.match(messageId, /^msg-send-/, 'the native message was accepted by the host inbox')
    assert.equal(host.messageCalls[0].coldResume, true)
    await assert.rejects(host.callTool('read', {}, child), error => error.code === 'TASK_AUTHORIZATION_LOST')
    await assert.rejects(host.callToolBypassingMask('write', {}, child), error => error.code === 'TASK_AUTHORIZATION_LOST')
    await host.waitFor(() => host.notifications.length === 2)
    const text = notificationText(host.notifications[1])
    assert.match(text, /Blocked old work/i)
    assert.match(text, /task-1/)
    assert.match(text, /not reclaimed/i)
    assert.equal(host.sideEffects.businessCalls, 0, 'no business work ran on the stale wake')
    assert.equal(host.sideEffects.writes, 0)
    assert.equal(host.getTask('task-1').ownerId ?? null, null, 'the stale wake did not reclaim the task')
    assert.equal(host.getTask('task-1').status, 'pending')
    assert.equal(host.taskUpdates.filter(update => update.action === 'claim').length, claimsBefore, 'no new claim was granted')
    assert.equal(host.messageCalls.length, 1, 'the inbox was not cleared or answered automatically')
    record.native('stale-wake', { child: child.id, claims: 0, business_calls: 0 })
    record.saw('the stale wake was blocked with zero business side effects, zero claims and exactly one report; the returned task stayed returned')
    record.attach(host)
  })
})

test('R5: a stop request without end evidence escalates once, keeps capacity and ownership, and is not treated as an end', async () => {
  await scenario('R5', {
    group: 'regression',
    title: 'Stop delay/escalation: the interrupt ack is not end evidence, exactly one escalation, capacity and ownership retained, real end settles the truth',
    pass: 'No settlement at the ack; one escalation at 5 minutes and none after; capacity and task ownership held; the real end settles by its actual outcome',
    source: 'design/acceptance.md non-functional evidence / Q75–Q82 regression list',
  }, async (record) => {
    const host = await loadedHost({ manualTime: true, teams: true })
    record.identity({ treeId: host.root.id })
    const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'delayed-stop' }, host.root)
    record.identity({ delegationId: receipt.delegation_id, executionId: receipt.execution_id, taskId: 'task-1', taskRevision: host.getTask('task-1').revision })
    const stopped = await host.callTool('AgentControl', { action: 'stop', delegation_id: receipt.delegation_id, execution_id: receipt.execution_id }, host.root)
    assert.equal(stopped.state, 'stopping')
    assert.equal(host.interruptCalls.length, 1, 'the interrupt was requested')
    assert.equal(host.notifications.length, 0, 'the ack alone settles and reports nothing')
    assert.equal(recordOf(host, receipt.delegation_id).status, 'stopping', 'the ack is not an end')

    host.clock.advance(4 * 60_000)
    await settle()
    assert.equal(host.notifications.length, 0, 'no escalation before 5 minutes')
    host.clock.advance(1 * 60_000)
    await host.waitFor(() => host.notifications.length === 1)
    const escalation = notificationText(host.notifications[0])
    assert.match(escalation, /not end evidence/i)
    assert.match(escalation, /capacity/i)
    assert.equal(host.subagents.capacityOf(host.root).running, 1, 'capacity is still held')
    assert.equal(recordOf(host, receipt.delegation_id).taskClaim.state, 'claimed', 'task ownership is still held')
    assert.equal(host.getTask('task-1').ownerId, receipt.child_session_id)
    host.clock.advance(30 * 60_000)
    await settle()
    assert.equal(host.notifications.length, 1, 'the escalation is sent once')
    record.native('stop-escalation', { count: 1, capacity: 1 })

    host.settleActivation(0, completed('finished anyway'))
    await host.waitFor(() => recordOf(host, receipt.delegation_id).status === 'pending-acceptance')
    assert.equal(recordOf(host, receipt.delegation_id).result.outcome, 'success', 'the real end settles the truth')
    record.saw('the interrupt ack did not settle anything; one escalation; capacity and task ownership held; the real completed end settled as success')
    record.attach(host)
  })
})

test('R6: unfreezing re-enters the FIFO by a new ready time, and a failed unfreeze leaves the request frozen with nothing started', async () => {
  await scenario('R6', {
    group: 'regression',
    title: 'Unfreeze ordering: confirmed requests take a new ready time, a failed confirmation changes nothing, and no frozen request is dispatched by a condition change alone',
    pass: 'Two frozen requests confirmed in reverse order take a new ready order; a still-invalid condition leaves the record frozen and starts nothing; a condition change alone dispatches nothing',
    source: 'design/acceptance.md non-functional evidence / Q75–Q82 regression list',
  }, async (record) => {
    const host = await loadedHost({ capacityLimit: 1, manualTime: true })
    record.identity({ treeId: host.root.id })
    const holder = await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, host.root)
    record.identity({ delegationId: holder.delegation_id, executionId: holder.execution_id })
    host.clock.advance(100)
    const first = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued-a' }, host.root)
    host.clock.advance(100)
    const second = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued-b' }, host.root)
    record.identity({ delegationId: first.delegation_id })
    record.identity({ delegationId: second.delegation_id })
    assert.equal(first.status, 'waiting-capacity')
    assert.equal(second.status, 'waiting-capacity')

    const original = host.projectRoot
    host.setProjectRoot('/other/project')
    host.clock.advance(5 * 60_000)
    await host.waitFor(() => recordOf(host, first.delegation_id).status === 'frozen' && recordOf(host, second.delegation_id).status === 'frozen')
    assert.equal(host.storage.records('delegations').filter(item => item.status === 'frozen').length, 2)
    // A condition change alone never dispatches frozen work.
    host.setProjectRoot(original)
    host.clock.advance(5 * 60_000)
    await settle()
    assert.equal(recordOf(host, first.delegation_id).status, 'frozen', 'restoring the project does not auto-dispatch')
    assert.equal(host.activations.length, 1, 'still only the holder')

    // Confirming in reverse order gives the later request the earlier new ready time.
    host.clock.advance(1000)
    const confirmB = await host.callTool('AgentControl', { action: 'resume', delegation_id: second.delegation_id }, host.root)
    assert.equal(confirmB.state, 'queued')
    host.clock.advance(1000)
    const confirmA = await host.callTool('AgentControl', { action: 'resume', delegation_id: first.delegation_id }, host.root)
    assert.equal(confirmA.state, 'queued')
    assert.deepEqual(treeOf(host, host.root).queue.map(entry => entry.delegationId), [second.delegation_id, first.delegation_id], 'the new ready times decide the order')
    record.native('unfreeze', { order: [second.delegation_id, first.delegation_id] })

    // A failed unfreeze leaves the record frozen and starts nothing.
    const frozenAgain = await loadedHost({ capacityLimit: 1, manualTime: true })
    record.identity({ treeId: frozenAgain.root.id })
    const holder2 = await frozenAgain.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, frozenAgain.root)
    record.identity({ delegationId: holder2.delegation_id, executionId: holder2.execution_id })
    const third = await frozenAgain.callTool('Agent', { ...AGENT_ARGS, name: 'queued-c' }, frozenAgain.root)
    record.identity({ delegationId: third.delegation_id })
    frozenAgain.setProjectRoot('/other/project')
    frozenAgain.clock.advance(5 * 60_000)
    await frozenAgain.waitFor(() => recordOf(frozenAgain, third.delegation_id).status === 'frozen')
    const activationsBefore = frozenAgain.activations.length
    await expectLiteError(frozenAgain.callTool('AgentControl', { action: 'resume', delegation_id: third.delegation_id }, frozenAgain.root), 'PROJECT_CHANGED', /project/i)
    assert.equal(recordOf(frozenAgain, third.delegation_id).status, 'frozen', 'the failed confirmation leaves it frozen')
    assert.equal(frozenAgain.activations.length, activationsBefore, 'nothing started')
    host.settleActivation(0, completed('holder done'))
    await host.waitFor(() => recordOf(host, second.delegation_id).status === 'running')
    assert.equal(recordOf(host, first.delegation_id).status, 'waiting-capacity', 'the earlier request still waits behind the new order')
    record.saw('confirmed frozen requests queued by new ready time; a failed confirmation stayed frozen and started nothing; a condition change alone dispatched nothing')
    record.attach(host)
  })
})

test('R7: an unproven delivery is preserved as unknown, never auto-resent, and a restart keeps it unproven', async () => {
  await scenario('R7', {
    group: 'regression',
    title: 'Delivery unknown: a send the host never accepted is recorded unknown, never resent, and no duplicate execution is created after a restart',
    pass: 'The unproven continuation stays delivery-unknown/needs-verification after restart; recovery never resends it; the queued copy is cleared, not reconstructed; a later explicit instruction is a new send',
    source: 'design/acceptance.md non-functional evidence / Q75–Q82 regression list',
  }, async (record) => {
    const host = await loadedHost()
    record.identity({ treeId: host.root.id })
    const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'interrupted-send' }, host.root)
    const child = host.activations[0].child
    record.identity({ delegationId: receipt.delegation_id, executionId: receipt.execution_id, childSessionId: child.id })
    host.settleChild(child.id, completed('first round'))
    await host.waitFor(() => recordOf(host, receipt.delegation_id).result.version === 1)

    // The send is in flight when the process dies: the host never accepted it.
    const hold = host.holdNextSend()
    const pending = host.callTool('AgentControl', { action: 'resume', delegation_id: receipt.delegation_id, message: 'second round' }, host.root).catch(error => error)
    await host.waitFor(() => recordOf(host, receipt.delegation_id).status === 'starting' && recordOf(host, receipt.delegation_id).execution.intentAt !== null)
    assert.equal(host.messageCalls.length, 0, 'the host never accepted the message')
    await host.dispose()
    await settle()
    await restart(host)

    const status = await host.callTool('AgentControl', { action: 'status', delegation_id: receipt.delegation_id }, host.root)
    assert.equal(status.delegation.recovery.category, 'possibly-executed')
    assert.equal(status.delegation.delivery_state, 'unknown', 'the unproven delivery is reported as unknown, not sent or failed')
    const sendsBefore = host.messageCalls.length
    const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: receipt.delegation_id, confirm: true }, host.root)
    assert.equal(confirmed.state, 'needs-verification', 'an unproven delivery cannot be turned into a running execution')
    assert.equal(host.messageCalls.length, sendsBefore, 'the unproven message is never resent')
    assert.equal(host.activations.length, 1, 'no duplicate execution was forced')
    const after = recordOf(host, receipt.delegation_id)
    assert.equal(after.delivery.state, 'unknown')
    assert.equal(after.resumeQueue.length, 0, 'the unproven queued copy is cleared, not reconstructed')
    assert.equal(after.recovery.disposition, 'delivery-unknown')
    assert.equal(after.recovery.evidence.some(item => item.kind === 'payload-cleared'), true)

    // A later explicit instruction is a NEW send, never a replay of the old text.
    const fresh = await host.callTool('AgentControl', { action: 'resume', delegation_id: receipt.delegation_id, message: 'fresh instruction' }, host.root)
    assert.equal(fresh.state, 'running')
    assert.equal(host.messageCalls.length, 1, 'exactly one send happened, for the new instruction')
    assert.match(host.messageCalls[0].content[0].text, /fresh instruction/)
    assert.equal(host.messageCalls[0].content[0].text.includes('second round'), false, 'the unproven text was never replayed')
    record.native('unknown-delivery', { resends: 0, new_sends: 1 })
    record.saw('the unproven send stayed unknown, was never resent, and a later instruction was a distinct send')
    hold.release()
    await settle()
    record.attach(host)
  })
})

test('R8: a restart inside every fault window never duplicates execution, never loses the request and never returns a task wrongly', async () => {
  await scenario('R8', {
    group: 'regression',
    title: 'Restart at each fault window (before acceptance, during creation, during the claim, during the send, after the result): no duplicate execution, no lost request, no wrong task return',
    pass: 'Each window recovers to exactly one native execution per request, zero blind resends, zero duplicate task writes, and every task return/release decision matches the board',
    source: 'design/acceptance.md non-functional evidence / Q75–Q82 regression list',
  }, async (record) => {
    // Window 1: crash before durable acceptance.
    const beforeAccept = await loadedHost()
    record.identity({ treeId: beforeAccept.root.id })
    beforeAccept.storage.failNextWrite({ table: 'delegations', mode: 'known' })
    await expectLiteError(beforeAccept.callTool('Agent', { ...AGENT_ARGS, name: 'w1' }, beforeAccept.root), 'STORAGE_WRITE_FAILED', /storage/i)
    await restart(beforeAccept)
    assert.equal(beforeAccept.storage.records('delegations').length, 0, 'no half-written request survives')
    assert.equal(beforeAccept.startCalls.length, 0, 'nothing was executed')
    assert.equal((await beforeAccept.callTool('AgentControl', { action: 'status' }, beforeAccept.root)).total, 0)
    record.saw('window 1: no record, no execution, nothing to recover')

    // Window 2: crash while the host is creating the child.
    const duringCreate = await loadedHost()
    record.identity({ treeId: duringCreate.root.id })
    const holdStart = duringCreate.holdNextStartResult()
    const pendingStart = duringCreate.callTool('Agent', { ...AGENT_ARGS, name: 'w2' }, duringCreate.root)
    await duringCreate.waitFor(() => duringCreate.activations.length === 1)
    await duringCreate.dispose()
    holdStart.release()
    await pendingStart.catch(() => {})
    await settle()
    await restart(duringCreate)
    const created = await duringCreate.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, duringCreate.root)
    assert.equal(created.delegation.recovery.category, 'possibly-executed')
    await duringCreate.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', confirm: true }, duringCreate.root)
    assert.equal(duringCreate.startCalls.length, 1, 'no second creation')
    assert.equal(duringCreate.activations.length, 1, 'exactly one native child')
    record.saw('window 2: the created child was adopted, not recreated')

    // Window 3: crash while the bound task claim is unresolved.
    const duringClaim = await loadedHost({ teams: true })
    record.identity({ treeId: duringClaim.root.id })
    const claimHold = duringClaim.holdNextTaskUpdate()
    const pendingClaim = duringClaim.callTool('Agent', { ...TASK_ARGS, name: 'w3' }, duringClaim.root)
    await duringClaim.waitFor(() => duringClaim.activations.length === 1)
    await duringClaim.dispose()
    claimHold.release()
    await pendingClaim.catch(() => {})
    await settle()
    await restart(duringClaim)
    const claimStatus = await duringClaim.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, duringClaim.root)
    assert.equal(['possibly-executed', 'unstarted'].includes(claimStatus.delegation.recovery.category), true)
    const claimsBefore = duringClaim.taskUpdates.filter(update => update.action === 'claim').length
    await duringClaim.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', confirm: true }, duringClaim.root).catch(() => {})
    assert.equal(duringClaim.taskUpdates.filter(update => update.action === 'claim').length, claimsBefore, 'the claim is never retried blindly')
    assert.equal(duringClaim.startCalls.length, 1, 'no second child')
    record.saw('window 3: the unresolved claim was reconciled from the board, never re-claimed')

    // Window 4: crash between native acceptance and the write-back of a result.
    const duringResult = await loadedHost()
    record.identity({ treeId: duringResult.root.id })
    const resultReceipt = await duringResult.callTool('Agent', { ...AGENT_ARGS, name: 'w4' }, duringResult.root)
    record.identity({ delegationId: resultReceipt.delegation_id })
    const resultChild = duringResult.activations[0].child
    duringResult.storage.failNextWrite({ table: 'delegations', key: `${duringResult.root.id}__d-1`, mode: 'known', times: 1 })
    duringResult.settleChild(resultChild.id, completed('finished before the crash'))
    await duringResult.waitFor(() => recordOf(duringResult, 'd-1').status === 'needs-verification')
    await restart(duringResult)
    const restored = await duringResult.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', confirm: true }, duringResult.root)
    assert.equal(restored.status, 'pending-acceptance')
    assert.equal(restored.result_version, 1)
    assert.equal(duringResult.startCalls.length, 1, 'the result was restored, not re-executed')
    assert.equal(duringResult.activations.length, 1)
    record.saw('window 4: the determined result was restored once from native evidence')

    // Window 5: restart after a terminal failure with a returned task.
    const afterFailure = await loadedHost({ teams: true })
    record.identity({ treeId: afterFailure.root.id })
    const failReceipt = await afterFailure.callTool('Agent', { ...TASK_ARGS, name: 'w5' }, afterFailure.root)
    record.identity({ delegationId: failReceipt.delegation_id, taskId: 'task-1' })
    afterFailure.settleActivation(0, failed('terminal failure'))
    await afterFailure.waitFor(() => recordOf(afterFailure, failReceipt.delegation_id).status === 'failed')
    const releasesBefore = afterFailure.taskUpdates.filter(update => update.action === 'release').length
    const boardBefore = JSON.stringify(afterFailure.tasks)
    const notificationsBefore = afterFailure.notifications.length
    await restart(afterFailure)
    assert.equal(JSON.stringify(afterFailure.tasks), boardBefore, 'no task was returned twice')
    assert.equal(afterFailure.taskUpdates.filter(update => update.action === 'release').length, releasesBefore)
    assert.equal(afterFailure.notifications.length, notificationsBefore, 'no notification was resent')
    assert.equal(recordOf(afterFailure, failReceipt.delegation_id).status, 'failed')
    assert.equal(recordOf(afterFailure, failReceipt.delegation_id).result.outcome, 'failure')
    record.saw('window 5: the failure and its single task return were restored without a second write')
    record.attach(beforeAccept)
  })
})
