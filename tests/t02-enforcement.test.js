import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, expectLiteError, loadedHost } from './support.js'

function roleFile({ name, description = `The ${name} role.`, tools, skills, preload, model, thinking, maxSteps, body = '' }) {
  const lines = ['---', `name: ${name}`, `description: ${description}`]
  if (tools !== undefined) lines.push(`tools: ${JSON.stringify(tools)}`)
  if (skills !== undefined) lines.push(`skills: ${JSON.stringify(skills)}`)
  if (preload !== undefined) lines.push(`preload_skills: ${JSON.stringify(preload)}`)
  if (model !== undefined) lines.push(`model: ${model}`)
  if (thinking !== undefined) lines.push(`thinking: ${thinking}`)
  if (maxSteps !== undefined) lines.push(`max_steps: ${maxSteps}`)
  lines.push('---', '', body)
  return lines.join('\n')
}

async function reviewedHost(host, { tools, skills, preload, body = 'ROLE BODY: read only.', maxSteps, model } = {}) {
  host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', tools, skills, preload, maxSteps, model, body }))
  const receipt = await host.callTool('AgentControl', { action: 'roles' }, host.root)
  const project = receipt.roles.find(role => role.name === 'reviewer' && role.source === 'project')
  await host.ctx.subagentLite.approveRoleTrust({ roleName: 'reviewer', fingerprint: project.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
  return project
}

test('an omitted tools field inherits host business tools but never management authority', async () => {
  const host = await loadedHost()
  await reviewedHost(host, { tools: undefined })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'inherit-worker' }, host.root)
  const child = host.activations[0].child

  assert.equal(host.visibleToolNames(child).includes('read'), true)
  assert.equal(host.visibleToolNames(child).includes('write'), true)
  for (const name of ['subagent', 'subagent_fork', 'interrupt_agent', 'Agent']) {
    assert.equal(host.visibleToolNames(child).includes(name), false, `${name} stays unavailable`)
  }
  assert.equal(host.visibleToolNames(child).includes('AgentControl'), true, 'T03 handoff path stays visible')
  for (const name of ['send_message', 'list_agents', 'wait_agent', 'team_task_list']) {
    assert.equal(host.visibleToolNames(child).includes(name), true, `${name} stays available`)
  }
})

test('an empty tools list forbids every business tool while collaboration remains', async () => {
  const host = await loadedHost()
  await reviewedHost(host, { tools: [] })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'readonly-worker' }, host.root)
  const child = host.activations[0].child

  for (const name of ['read', 'write', 'grep', 'bash', 'web_search']) {
    assert.equal(host.visibleToolNames(child).includes(name), false, `${name} is hidden`)
    await assert.rejects(host.callTool(name, {}, child), error => ['TOOL_UNAVAILABLE', 'ROLE_TOOL_DENIED'].includes(error.code), name)
  }
  for (const name of ['send_message', 'list_agents', 'wait_agent']) {
    assert.equal(host.visibleToolNames(child).includes(name), true, `${name} remains`)
  }
  assert.deepEqual(host.sideEffects, { writes: 0, commands: 0, businessCalls: 0, skillCalls: 0 })
})

test('a tools list is a strict whitelist and all is the same as omission', async () => {
  const host = await loadedHost()
  await reviewedHost(host, { tools: ['read', 'grep'] })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'whitelist-worker' }, host.root)
  const child = host.activations[0].child
  assert.equal(host.visibleToolNames(child).includes('read'), true)
  assert.equal(host.visibleToolNames(child).includes('grep'), true)
  assert.equal(host.visibleToolNames(child).includes('write'), false)
  assert.equal(host.visibleToolNames(child).includes('bash'), false)

  const second = await loadedHost()
  second.setRoleFile('project', 'all-tools.md', roleFile({ name: 'all-tools', tools: 'all' }))
  const project = (await second.callTool('AgentControl', { action: 'roles' }, second.root)).roles.find(role => role.name === 'all-tools')
  await second.ctx.subagentLite.approveRoleTrust({ roleName: 'all-tools', fingerprint: project.fingerprint, projectRoot: second.projectRoot, approvedBy: 'user' })
  await second.callTool('Agent', { ...AGENT_ARGS, role: 'all-tools' }, second.root)
  assert.equal(second.visibleToolNames(second.activations[0].child).includes('write'), true)
})

test('a role that names an unknown tool is unavailable and cannot be used', async () => {
  const host = await loadedHost()
  host.setRoleFile('user', 'broken.md', roleFile({ name: 'broken', tools: ['read', 'telepathy'] }))
  const before = host.facts()
  await expectLiteError(host.callTool('Agent', { ...AGENT_ARGS, role: 'broken' }, host.root), 'ROLE_UNAVAILABLE', /tool|unknown/i)
  assert.deepEqual(host.facts(), before)
  assert.deepEqual(host.storage.records('delegations'), [])
})

test('changing a role mid-run never widens a running execution', async () => {
  const host = await loadedHost()
  await reviewedHost(host, { tools: ['read'] })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'narrow-worker' }, host.root)
  const child = host.activations[0].child

  // The user trusts an expanded definition while the execution runs.
  host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', tools: ['read', 'write', 'bash'], body: 'ROLE BODY: read only.' }))
  const current = (await host.callTool('AgentControl', { action: 'roles' }, host.root)).roles.find(role => role.name === 'reviewer' && role.source === 'project')
  await host.ctx.subagentLite.approveRoleTrust({ roleName: 'reviewer', fingerprint: current.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
  host.emitSessionEvent(child, 'step/end', { turn: 1, step: 1 })

  await assert.rejects(host.callTool('write', {}, child), error => ['TOOL_UNAVAILABLE', 'ROLE_TOOL_DENIED'].includes(error.code))
  await assert.rejects(host.callToolBypassingMask('write', {}, child), error => error.code === 'ROLE_TOOL_DENIED')
  assert.equal(host.sideEffects.writes, 0)
  assert.equal(host.visibleToolNames(child).includes('write'), false)
})

test('deleting or invalidating a role mid-run blocks restricted calls and does not widen', async () => {
  const host = await loadedHost()
  await reviewedHost(host, { tools: ['read'] })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'doomed-worker' }, host.root)
  const child = host.activations[0].child
  assert.equal(host.visibleToolNames(child).includes('read'), true)

  host.deleteRoleFile('project', 'reviewer.md')
  await assert.rejects(host.callTool('read', {}, child), error => ['TOOL_UNAVAILABLE', 'ROLE_UNAVAILABLE', 'ROLE_TOOL_DENIED'].includes(error.code))
  await assert.rejects(host.callToolBypassingMask('read', {}, child), error => error.code === 'ROLE_TOOL_DENIED')

  // Changing it to an invalid definition also denies; it never falls back to general-purpose.
  host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', tools: ['telepathy'] }))
  await assert.rejects(host.callToolBypassingMask('read', {}, child), error => error.code === 'ROLE_TOOL_DENIED')
})

test('narrowing a role or revoking project trust mid-run removes access immediately', async () => {
  const host = await loadedHost()
  await reviewedHost(host, { tools: ['read', 'grep'] })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'narrowing-worker' }, host.root)
  const child = host.activations[0].child
  assert.equal((await host.callTool('grep', { pattern: 'x' }, child)).ok, true)
  const callsBefore = host.sideEffects.businessCalls

  // Narrowing is trusted automatically and takes effect for the running execution.
  host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', tools: ['read'], body: 'ROLE BODY: read only.' }))
  await assert.rejects(host.callTool('grep', { pattern: 'x' }, child), error => error.code === 'ROLE_TOOL_DENIED')
  assert.equal((await host.callTool('read', {}, child)).ok, true)
  assert.equal(host.sideEffects.businessCalls, callsBefore + 1, 'the denied grep did not execute')

  // Revoking trust denies the remaining business tool even though the file is unchanged.
  await host.ctx.subagentLite.revokeRoleTrust({ roleName: 'reviewer', projectRoot: host.projectRoot })
  await assert.rejects(host.callTool('read', {}, child), error => error.code === 'ROLE_TOOL_DENIED')
  await assert.rejects(host.callToolBypassingMask('read', {}, child), error => error.code === 'ROLE_TOOL_DENIED')
  assert.equal(host.sideEffects.businessCalls, callsBefore + 1)
  assert.equal(host.visibleToolNames(child).includes('send_message'), true, 'collaboration stays available')
})

test('withdrawing project trust mid-run never falls back to a wider user role', async () => {
  const host = await loadedHost()
  host.setRoleFile('user', 'reviewer.md', roleFile({ name: 'reviewer', tools: ['read', 'write'], body: 'USER BODY.' }))
  host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', tools: ['read'], body: 'PROJECT BODY.' }))
  const project = (await host.callTool('AgentControl', { action: 'roles' }, host.root)).roles.find(role => role.name === 'reviewer' && role.source === 'project')
  await host.ctx.subagentLite.approveRoleTrust({ roleName: 'reviewer', fingerprint: project.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'switch-worker' }, host.root)
  const child = host.activations[0].child
  assert.equal((await host.callTool('read', {}, child)).ok, true)
  assert.equal(host.visibleToolNames(child).includes('write'), false)

  await host.ctx.subagentLite.revokeRoleTrust({ roleName: 'reviewer', projectRoot: host.projectRoot })
  // New delegations resolve the user role...
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'new-worker' }, host.root)
  assert.equal(host.visibleToolNames(host.activations[1].child).includes('write'), true)
  // ...but the running project-role execution is not silently switched to it.
  await assert.rejects(host.callTool('read', {}, child), error => error.code === 'ROLE_TOOL_DENIED')
  await assert.rejects(host.callToolBypassingMask('write', {}, child), error => error.code === 'ROLE_TOOL_DENIED')
})

test('a start-time recheck rejects a deleted role before any creation', async () => {
  const host = await loadedHost()
  await reviewedHost(host, { tools: ['read'] })
  // Delete the role after the acceptance read but before the start recheck.
  let projectReads = 0
  host.afterRoleRead((dir) => {
    if (dir === `${host.projectRoot}/.dsh/agents_lite` && ++projectReads === 1) host.deleteRoleFile('project', 'reviewer.md')
  })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'held-worker' }, host.root)

  assert.equal(receipt.status, 'failed')
  assert.match(receipt.message, /role|trust|unavailable/i)
  assert.equal(host.activations.length, 0)
  assert.equal(host.startCalls.length, 0)
  assert.equal(host.facts().agentCount, 1)
})

test('a role with a preload subset injects skill content at execution start and denies other skills', async () => {
  const host = await loadedHost()
  host.setSkill('style-guide', { content: 'STYLE GUIDE CONTENT', source: 'project-dsh' })
  host.setSkill('other-skill', { content: 'OTHER CONTENT' })
  await reviewedHost(host, { tools: ['read'], skills: ['style-guide'], preload: ['style-guide'] })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'skill-worker' }, host.root)
  const child = host.activations[0].child

  assert.equal(child.injections.length, 1)
  const injected = JSON.stringify(child.injections[0])
  assert.match(injected, /STYLE GUIDE CONTENT/)
  assert.equal(injected.includes('OTHER CONTENT'), false)
  assert.equal(child.injections[0].role, 'user')
  assert.equal(child.injections[0].source.kind, 'subagent-lite')
  assert.equal(typeof child.injections[0].id, 'string')

  assert.equal(host.visibleToolNames(child).includes('skill'), true)
  const allowed = await host.callTool('skill', { name: 'style-guide' }, child)
  assert.match(allowed.content, /STYLE GUIDE CONTENT/)
  await assert.rejects(host.callTool('skill', { name: 'other-skill' }, child), error => ['SKILL_NOT_FOUND', 'ROLE_SKILL_DENIED', 'TOOL_GUARD_DENIED'].includes(error.code))
  await assert.rejects(host.callToolBypassingMask('skill', { name: 'other-skill' }, child), error => error.code === 'ROLE_SKILL_DENIED')
})

test('preload_skills must be a subset of the allowed skills and known at acceptance', async () => {
  const host = await loadedHost()
  host.setSkill('known-skill')
  host.setRoleFile('user', 'bad-preload.md', roleFile({ name: 'bad-preload', skills: ['known-skill'], preload: ['missing-skill'] }))
  host.setRoleFile('user', 'outside.md', roleFile({ name: 'outside', skills: ['known-skill'], preload: ['other-skill'] }))
  host.setSkill('other-skill')

  const receipt = await host.callTool('AgentControl', { action: 'roles' }, host.root)
  assert.equal(receipt.roles.find(role => role.name === 'bad-preload').available, false)
  assert.equal(receipt.roles.find(role => role.name === 'outside').available, false)

  const before = host.facts()
  await expectLiteError(host.callTool('Agent', { ...AGENT_ARGS, role: 'bad-preload' }, host.root), 'ROLE_UNAVAILABLE', /skill/i)
  await expectLiteError(host.callTool('Agent', { ...AGENT_ARGS, role: 'outside' }, host.root), 'ROLE_UNAVAILABLE', /skill/i)
  assert.deepEqual(host.facts(), before)
})

test('an unknown skill in skills is rejected at discovery and acceptance', async () => {
  const host = await loadedHost()
  host.setSkill('known-skill')
  host.setRoleFile('user', 'ghost-skill.md', roleFile({ name: 'ghost-skill', skills: ['missing-skill'] }))
  const receipt = await host.callTool('AgentControl', { action: 'roles' }, host.root)
  const ghost = receipt.roles.find(role => role.name === 'ghost-skill')
  assert.equal(ghost.available, false)
  assert.match(ghost.reason, /skill/i)

  const before = host.facts()
  await expectLiteError(host.callTool('Agent', { ...AGENT_ARGS, role: 'ghost-skill' }, host.root), 'ROLE_UNAVAILABLE', /skill/i)
  assert.deepEqual(host.facts(), before)
})

test('collaboration stays available for a role with no business tools; management actions do not', async () => {
  const host = await loadedHost()
  await reviewedHost(host, { tools: [] })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'no-tools-worker' }, host.root)
  const child = host.activations[0].child

  for (const name of ['send_message', 'list_agents', 'wait_agent', 'team_task_list']) {
    const value = await host.callTool(name, {}, child)
    assert.deepEqual(value, { native: name }, `${name} works for the child`)
  }
  for (const name of ['team_task_create', 'team_task_update', 'interrupt_agent', 'Agent']) {
    assert.equal(host.visibleToolNames(child).includes(name), false, `${name} is hidden`)
  }
  await expectLiteError(host.callTool('AgentControl', { action: 'status' }, child), 'LEAD_ONLY', /Lead|tree root/i)
  for (const action of ['accept', 'cancel', 'stop', 'resume', 'close']) {
    const before = host.facts()
    await assert.rejects(
      host.callTool('AgentControl', { action, delegation_id: 'd-1', execution_id: 'r-1-1', result_version: 1 }, child),
      error => ['LEAD_ONLY', 'ACTION_NOT_SUPPORTED'].includes(error.code),
      action,
    )
    assert.deepEqual(host.facts(), before, `${action} changes nothing for a child`)
  }
})

test('an omitted skills field inherits the host catalog while an empty list forbids every skill', async () => {
  const host = await loadedHost()
  host.setSkill('alpha', { content: 'ALPHA' })
  host.setSkill('beta', { content: 'BETA' })
  await reviewedHost(host, { tools: ['read'], skills: undefined })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'inherit-skills' }, host.root)
  const inheriting = host.activations[0].child
  assert.equal(host.visibleToolNames(inheriting).includes('skill'), true)
  assert.equal((await host.callTool('skill', { name: 'alpha' }, inheriting)).content, 'ALPHA')
  assert.equal((await host.callTool('skill', { name: 'beta' }, inheriting)).content, 'BETA')

  const none = await loadedHost()
  none.setSkill('alpha', { content: 'ALPHA' })
  await reviewedHost(none, { tools: ['read'], skills: [] })
  await none.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'no-skills' }, none.root)
  const empty = none.activations[0].child
  assert.equal(none.visibleToolNames(empty).includes('skill'), false)
  await assert.rejects(none.callToolBypassingMask('skill', { name: 'alpha' }, empty), error => error.code === 'ROLE_SKILL_DENIED')
})

test('a role model that the host does not authorize rejects before creation', async () => {
  const host = await loadedHost()
  host.setModelAllowlist([{ provider: 'fake-provider', model: 'fake-model' }])
  await reviewedHost(host, { tools: ['read'], model: 'other-provider/other-model' })
  const before = host.facts()
  await expectLiteError(host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer' }, host.root), 'MODEL_NOT_ALLOWED', /allowed/i)
  assert.deepEqual(host.facts(), before)
})

test('a fork provider that cannot apply a role model override is rejected, not changed into spawn', async () => {
  const host = await loadedHost()
  host.setModelAllowlist([{ provider: 'fake-provider', model: 'fast-model' }])
  await reviewedHost(host, { tools: ['read'], model: 'fake-provider/fast-model' })
  host.setForkProvider({
    name: 'fork',
    continuable: true,
    inheritsParentContext: true,
    capabilities: { agentOptions: false, agentPreset: false, depthLimit: true },
  })
  const before = host.facts()
  await expectLiteError(
    host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', inherit_context: true }, host.root),
    'MODEL_OVERRIDE_UNAVAILABLE',
    /agentOptions|override|fork|provider/i,
  )
  assert.deepEqual(host.facts(), before)
  assert.equal(host.startCalls.length, 0)
})

test('a provider named fork that does not inherit context is rejected as a fork', async () => {
  const host = await loadedHost()
  await reviewedHost(host, { tools: ['read'] })
  host.setForkProvider({
    name: 'fork',
    continuable: true,
    inheritsParentContext: false,
    capabilities: { agentOptions: true, agentPreset: false, depthLimit: true },
  })
  const before = host.facts()
  await expectLiteError(
    host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', inherit_context: true }, host.root),
    'FORK_UNAVAILABLE',
    /fork|inherit/i,
  )
  assert.deepEqual(host.facts(), before)
  assert.equal(host.startCalls.length, 0)
})

// T09 contract update (was "unloading the plugin releases every agent-scoped
// role restriction and listener"): the spec (§8–9 and §11) requires the role
// hard constraint to outlive the plugin for still-live managed children. The
// agent-scoped restrict/guard live on the Agent's own context, so unload
// removes only plugin-owned (global) guards/listeners; the captured grant
// stays in force until that Agent is disposed. Re-enabling adopts the same
// session without duplicating its guard.
test('unloading the plugin releases plugin-owned guards and listeners but keeps the role hard constraint on a live managed child', async () => {
  const { apply } = await import('../index.js')
  const host = await loadedHost()
  await reviewedHost(host, { tools: ['read'] })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'unload-worker' }, host.root)
  const child = host.activations[0].child
  assert.equal(host.visibleToolNames(child).includes('write'), false)
  const agentGuards = host.agentGuardCount(child)
  assert.equal(agentGuards >= 1, true, 'the role guard is installed on the Agent, not only globally')

  await host.dispose()
  assert.equal(host.guardCount(), 0, 'plugin-owned global guards are released')
  assert.equal(host.visibleToolNames(child).includes('write'), false, 'the live child keeps its role hard constraint after unload')
  assert.equal(host.visibleToolNames(child).includes('read'), true)
  assert.equal(host.agentGuardCount(child), agentGuards, 'the agent-scoped guard is kept, neither leaked nor duplicated')
  await assert.rejects(host.callToolBypassingMask('write', {}, child), error => error.code === 'ROLE_TOOL_DENIED')
  // A new native agent never inherits a stale Lite restriction.
  const fresh = host.addSubagent({ parent: host.root, name: 'fresh-native' })
  assert.equal(host.visibleToolNames(fresh).includes('write'), true)
  assert.equal(host.visibleToolNames(fresh).includes('read'), true)

  await apply(host.ctx)
  assert.equal(host.visibleToolNames(child).includes('write'), false, 're-enable reattaches the live child without widening it')
  assert.equal(host.agentGuardCount(child), agentGuards, 're-enable adopts the agent-scoped guard instead of adding another')
  await assert.rejects(host.callToolBypassingMask('write', {}, child), error => error.code === 'ROLE_TOOL_DENIED')
})

test('continuation rechecks the latest role and trust and refuses a deleted or untrusted role', async () => {
  const host = await loadedHost()
  const { liteServiceOf } = await import('../src/host/plugin.js')
  await reviewedHost(host, { tools: ['read'] })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', name: 'resume-worker' }, host.root)
  const record = host.storage.records('delegations')[0]
  const service = liteServiceOf(host.ctx)
  assert.ok(service !== undefined)

  const plan = await service.planContinuation({ caller: host.root, record })
  assert.equal(plan.role.name, 'reviewer')
  assert.equal(plan.role.source, 'project')
  assert.equal(plan.modelPlan.agentOptions, undefined)

  host.deleteRoleFile('project', 'reviewer.md')
  await expectLiteError(service.planContinuation({ caller: host.root, record }), 'ROLE_UNAVAILABLE', /reviewer|role/i)

  host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', tools: ['read'], body: 'ROLE BODY: read only.' }))
  const fresh = (await host.callTool('AgentControl', { action: 'roles' }, host.root)).roles.find(role => role.name === 'reviewer' && role.source === 'project')
  await host.ctx.subagentLite.revokeRoleTrust({ roleName: 'reviewer', projectRoot: host.projectRoot })
  assert.equal(fresh.trust, 'trusted')
  await expectLiteError(service.planContinuation({ caller: host.root, record }), 'ROLE_UNAVAILABLE', /trust|reviewer/i)
})
