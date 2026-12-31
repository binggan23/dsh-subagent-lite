import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, expectLiteError, loadedHost, notificationText } from './support.js'

function roleFile({ name, description = `The ${name} role.`, tools, model, thinking, maxSteps, body = '' }) {
  const lines = ['---', `name: ${name}`, `description: ${description}`]
  if (tools !== undefined) lines.push(`tools: ${JSON.stringify(tools)}`)
  if (model !== undefined) lines.push(`model: ${model}`)
  if (thinking !== undefined) lines.push(`thinking: ${thinking}`)
  if (maxSteps !== undefined) lines.push(`max_steps: ${maxSteps}`)
  lines.push('---', '', body)
  return lines.join('\n')
}

async function trustedRole(host, definition) {
  host.setRoleFile('project', `${definition.name}.md`, roleFile(definition))
  const receipt = await host.callTool('AgentControl', { action: 'roles' }, host.root)
  const project = receipt.roles.find(role => role.name === definition.name && role.source === 'project')
  await host.ctx.subagentLite.approveRoleTrust({ roleName: definition.name, fingerprint: project.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
}

test('a single-run model override reaches the host and does not pollute later runs', async () => {
  const host = await loadedHost()
  host.setModelAllowlist([
    { provider: 'fake-provider', model: 'fake-model' },
    { provider: 'fake-provider', model: 'fast-model' },
  ])
  const parentBefore = { ...host.root.model.current() }

  await host.callTool('Agent', { ...AGENT_ARGS, model: 'fake-provider/fast-model', thinking: 'high', name: 'override-worker' }, host.root)
  assert.deepEqual(host.startCalls[0].agentOptions, {
    provider: 'fake-provider',
    model: 'fast-model',
    reasoningEffort: 'high',
  })

  await host.callTool('Agent', { ...AGENT_ARGS, name: 'default-worker' }, host.root)
  assert.equal(host.startCalls[1].agentOptions, undefined)
  assert.deepEqual(host.root.model.current(), parentBefore)
})

test('a new model without thinking uses the new model default, not the parent effort', async () => {
  const host = await loadedHost()
  host.setModelAllowlist([{ provider: 'fake-provider', model: 'fast-model' }])
  await host.callTool('Agent', { ...AGENT_ARGS, model: 'fake-provider/fast-model' }, host.root)
  assert.equal(host.startCalls[0].agentOptions.provider, 'fake-provider')
  assert.equal(host.startCalls[0].agentOptions.model, 'fast-model')
  assert.equal(host.startCalls[0].agentOptions.reasoningEffort, undefined)
})

test('role-level model and thinking defaults apply when the Lead does not override', async () => {
  const host = await loadedHost()
  host.setModelAllowlist([
    { provider: 'fake-provider', model: 'fake-model' },
    { provider: 'fake-provider', model: 'fast-model' },
  ])
  await trustedRole(host, { name: 'smart', model: 'fake-provider/fast-model', thinking: 'medium' })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'smart' }, host.root)
  assert.deepEqual(host.startCalls[0].agentOptions, {
    provider: 'fake-provider',
    model: 'fast-model',
    reasoningEffort: 'medium',
  })

  await host.callTool('Agent', { ...AGENT_ARGS, role: 'smart', model: 'fake-provider/fake-model', thinking: 'high' }, host.root)
  assert.deepEqual(host.startCalls[1].agentOptions, {
    provider: 'fake-provider',
    model: 'fake-model',
    reasoningEffort: 'high',
  })
})

test('unauthorized, unknown and incompatible model overrides reject before creation', async () => {
  const host = await loadedHost()
  host.setModelAllowlist([
    { provider: 'fake-provider', model: 'fake-model' },
    { provider: 'fake-provider', model: 'unknown-model' },
    { provider: 'fake-provider', model: 'plain-model' },
  ])

  const cases = [
    ['other-provider/other-model', undefined, 'MODEL_NOT_ALLOWED', /allowed/i],
    ['ghost-provider/ghost-model', undefined, 'MODEL_NOT_ALLOWED', /allowed/i],
    ['fake-provider/unknown-model', undefined, 'MODEL_NOT_FOUND', /unknown|not found/i],
    ['fake-provider/plain-model', 'high', 'THINKING_NOT_SUPPORTED', /reasoning|thinking/i],
    ['fake-provider/fake-model', 'extreme', 'THINKING_NOT_SUPPORTED', /reasoning|thinking/i],
    ['fake-provider/', undefined, 'INVALID_MODEL_FORMAT', /provider\/model|format/i],
    ['/fake-model', undefined, 'INVALID_MODEL_FORMAT', /provider\/model|format/i],
  ]
  for (const [model, thinking, code, pattern] of cases) {
    const before = host.facts()
    await expectLiteError(
      host.callTool('Agent', { ...AGENT_ARGS, model, thinking }, host.root),
      code,
      pattern,
    )
    assert.deepEqual(host.facts(), before, `no side effects for ${model}/${thinking}`)
  }
})

test('a plain model id resolves against the current provider', async () => {
  const host = await loadedHost()
  host.setModelAllowlist([{ provider: 'fake-provider', model: 'fast-model' }])
  host.setModelAllowlist([{ provider: 'fake-provider', model: 'fast-model' }])
  await host.callTool('Agent', { ...AGENT_ARGS, model: 'fast-model' }, host.root)
  assert.deepEqual(host.startCalls[0].agentOptions, {
    provider: 'fake-provider',
    model: 'fast-model',
    reasoningEffort: undefined,
  })
})

test('max_steps treats the last allowed step completing as success', async () => {
  const host = await loadedHost()
  await trustedRole(host, { name: 'bounded', maxSteps: 2, tools: ['read'] })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'bounded', name: 'bounded-worker' }, host.root)
  const child = host.activations[0].child

  await host.runModelStep(child, { toolCalls: 3, attempts: 2 })
  const second = await host.runModelStep(child, { toolCalls: 4 })
  assert.equal(second.entered, true)

  host.settleActivation(0, { output: [{ type: 'text', text: 'Finished exactly at the cap.' }], stopReason: 'completed' })
  await host.waitFor(() => host.notifications.length === 1)
  const text = notificationText(host.notifications[0])
  assert.match(text, /finished/i)
  assert.equal(text.includes('step-budget-exhausted'), false)

  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'pending-acceptance')
  assert.equal(record.result.outcome, 'success')
})

test('max_steps reports step-budget-exhausted only when another step is required', async () => {
  const host = await loadedHost()
  await trustedRole(host, { name: 'bounded', maxSteps: 2, tools: ['read'] })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'bounded', name: 'budget-worker' }, host.root)
  const child = host.activations[0].child

  await host.runModelStep(child, { toolCalls: 2 })
  await host.runModelStep(child, { toolCalls: 2 })
  const third = await host.runModelStep(child)
  assert.equal(third.entered, false, 'the third step is rejected')

  host.settleActivation(0, { output: [{ type: 'text', text: 'More work remains.' }], stopReason: 'refusal' })
  await host.waitFor(() => host.notifications.length === 1)
  const text = notificationText(host.notifications[0])
  assert.match(text, /step-budget-exhausted/)

  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'failed')
  assert.equal(record.result.outcome, 'failure')
  assert.equal(record.result.stopReason, 'step-budget-exhausted')
})

test('tool concurrency and internal retries inside one step count once', async () => {
  const host = await loadedHost()
  await trustedRole(host, { name: 'bounded', maxSteps: 1, tools: ['read'] })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'bounded' }, host.root)
  const child = host.activations[0].child

  const first = await host.runModelStep(child, { toolCalls: 5, attempts: 3 })
  assert.equal(first.entered, true)
  const second = await host.runModelStep(child)
  assert.equal(second.entered, false)

  host.settleActivation(0, { output: [{ type: 'text', text: 'Need another step.' }], stopReason: 'refusal' })
  await host.waitFor(() => host.notifications.length === 1)
  assert.match(notificationText(host.notifications[0]), /step-budget-exhausted/)
})

test('a role with no max_steps is not limited by the plugin', async () => {
  const host = await loadedHost()
  await host.callTool('Agent', AGENT_ARGS, host.root)
  const child = host.activations[0].child
  for (let index = 0; index < 5; index++) {
    const step = await host.runModelStep(child)
    assert.equal(step.entered, true)
  }
  host.settleActivation(0, { output: [{ type: 'text', text: 'Done.' }], stopReason: 'completed' })
  await host.waitFor(() => host.notifications.length === 1)
  assert.equal(host.storage.records('delegations')[0].result.stopReason, 'completed')
})

test('spawn and fork both apply the role restrictions', async () => {
  const host = await loadedHost()
  await trustedRole(host, { name: 'readonly', tools: ['read'] })

  await host.callTool('Agent', { ...AGENT_ARGS, role: 'readonly', name: 'spawn-worker' }, host.root)
  assert.equal(host.startCalls[0].provider, 'spawn')

  await host.callTool('Agent', { ...AGENT_ARGS, role: 'readonly', name: 'fork-worker', inherit_context: true }, host.root)
  assert.equal(host.startCalls[1].provider, 'fork')

  for (const activation of host.activations) {
    const child = activation.child
    assert.equal(host.visibleToolNames(child).includes('read'), true)
    assert.equal(host.visibleToolNames(child).includes('write'), false, `${activation.spec.provider} hides write`)
    await assert.rejects(host.callToolBypassingMask('write', {}, child), error => error.code === 'ROLE_TOOL_DENIED')
  }
  assert.equal(host.sideEffects.writes, 0)
})

test('if fork cannot be honored, the combination is rejected rather than changed into spawn', async () => {
  const host = await loadedHost()
  await trustedRole(host, { name: 'readonly', tools: ['read'] })
  host.setForkProvider(null)
  const before = host.facts()
  await expectLiteError(
    host.callTool('Agent', { ...AGENT_ARGS, role: 'readonly', inherit_context: true }, host.root),
    'FORK_UNAVAILABLE',
    /fork/i,
  )
  assert.deepEqual(host.facts(), before)
  assert.equal(host.startCalls.length, 0)
})

test('a thinking-only override keeps the current model and validates the effort', async () => {
  const host = await loadedHost()
  await host.callTool('Agent', { ...AGENT_ARGS, thinking: 'high' }, host.root)
  assert.deepEqual(host.startCalls[0].agentOptions, {
    provider: 'fake-provider',
    model: 'fake-model',
    reasoningEffort: 'high',
  })
})

test('a role model without role thinking leaves the new model default to the host', async () => {
  const host = await loadedHost()
  host.setModelAllowlist([{ provider: 'fake-provider', model: 'fast-model' }])
  await trustedRole(host, { name: 'fast-only', model: 'fake-provider/fast-model' })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'fast-only' }, host.root)
  assert.equal(host.startCalls[0].agentOptions.provider, 'fake-provider')
  assert.equal(host.startCalls[0].agentOptions.model, 'fast-model')
  assert.equal(host.startCalls[0].agentOptions.reasoningEffort, undefined)
})

test('a model output-limit failure is not mislabeled as step-budget-exhausted', async () => {
  const host = await loadedHost()
  await trustedRole(host, { name: 'bounded', maxSteps: 1, tools: ['read'] })
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'bounded' }, host.root)
  const child = host.activations[0].child
  const step = await host.runModelStep(child)
  assert.equal(step.entered, true)

  host.settleActivation(0, { output: [{ type: 'text', text: 'Hit the output ceiling.' }], stopReason: 'max-tokens' })
  await host.waitFor(() => host.notifications.length === 1)
  const record = host.storage.records('delegations')[0]
  assert.equal(record.result.outcome, 'failure')
  assert.equal(record.result.stopReason, 'max-tokens')
  assert.notEqual(record.result.stopReason, 'step-budget-exhausted')
})
