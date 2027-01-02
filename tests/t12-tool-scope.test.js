import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, loadedHost } from './support.js'

function roleFile({ name, description = `The ${name} role.`, tools, body = '' }) {
  const lines = ['---', `name: ${name}`, `description: ${description}`]
  if (tools !== undefined) lines.push(`tools: ${JSON.stringify(tools)}`)
  lines.push('---', '', body)
  return lines.join('\n')
}

test('the fake host only exposes preset tools through an agent scope (real-host semantics)', async () => {
  const host = await loadedHost()
  // An unscoped read is the root registry: business tools live on the Agent
  // preset scope in the real host, so the unscoped view is empty.
  assert.deepEqual(host.tools.getAll(), [])
  const scoped = host.tools.getAll(host.root).map(definition => definition.name)
  for (const name of ['read', 'write', 'grep', 'bash', 'web_search']) {
    assert.equal(scoped.includes(name), true, `${name} is visible through the Agent scope`)
  }
})

test('an explicit role tool list is validated against the caller agent scope, not the root', async () => {
  const host = await loadedHost()
  host.setRoleFile('user', 'reader.md', roleFile({ name: 'reader', tools: ['read', 'grep'] }))
  const receipt = await host.callTool('AgentControl', { action: 'roles' }, host.root)
  const reader = receipt.roles.find(role => role.name === 'reader')
  assert.equal(reader.available, true, reader.reason ?? 'explicit tools resolve in the agent scope')
  assert.equal(reader.reason, undefined)

  // Management authority stays ungrantable even though it is a known tool.
  host.setRoleFile('user', 'manager.md', roleFile({ name: 'manager', tools: ['Agent'] }))
  const second = await host.callTool('AgentControl', { action: 'roles' }, host.root)
  const manager = second.roles.find(role => role.name === 'manager')
  assert.equal(manager.available, false)
  assert.match(manager.reason, /management/i)
})

test('an inheriting role captures the host business tools and the child can call one', async () => {
  const host = await loadedHost()
  host.setRoleFile('user', 'worker.md', roleFile({ name: 'worker', body: 'Do the work.' }))
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'worker', name: 'scope-worker' }, host.root)
  const record = host.storage.records('delegations')[0]
  const captured = record.role.captured?.tools
  assert.equal(Array.isArray(captured), true, 'the start-time grant snapshot exists')
  for (const name of ['read', 'write', 'grep', 'bash', 'web_search']) {
    assert.equal(captured.includes(name), true, `${name} is captured for an inheriting role`)
  }
  assert.equal(captured.includes('Agent'), false, 'management tools are never captured')

  const child = host.activations[0].child
  assert.equal(host.visibleToolNames(child).includes('read'), true)
  await host.callTool('read', {}, child)
  assert.equal(host.sideEffects.businessCalls, 1)
})

test('an explicit read-only role reads but cannot write, once tools are scoped', async () => {
  const host = await loadedHost()
  host.setRoleFile('user', 'readonly.md', roleFile({ name: 'readonly', tools: ['read', 'grep'] }))
  await host.callTool('Agent', { ...AGENT_ARGS, role: 'readonly', name: 'readonly-worker' }, host.root)
  const child = host.activations[0].child
  const record = host.storage.records('delegations')[0]
  assert.deepEqual([...record.role.captured.tools].sort(), ['grep', 'read'])

  await host.callTool('read', {}, child)
  await assert.rejects(host.callTool('write', {}, child), error => ['TOOL_UNAVAILABLE', 'ROLE_TOOL_DENIED'].includes(error.code))
  assert.equal(host.sideEffects.writes, 0)
})

test('a project with no live agent reports the tool scope as unavailable instead of an empty tool list', async () => {
  const host = await loadedHost()
  host.setRoleFile('user', 'reader.md', roleFile({ name: 'reader', tools: ['read'] }))
  host.removeAgent(host.root.id)
  const catalog = await host.ctx.subagentLite.roles({ projectRoot: host.projectRoot })
  const reader = catalog.roles.find(role => role.name === 'reader')
  assert.equal(reader.available, false)
  assert.match(reader.reason, /tool scope is unavailable/i)
})
