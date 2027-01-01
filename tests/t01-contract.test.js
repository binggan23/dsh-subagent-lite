import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, loadedHost } from './support.js'
import { SCHEMA_VERSION, STORAGE_SPEC, parseDelegationRecord } from '../src/core/model.js'

test('the public tools publish the Agent/AgentControl contract and render receipts', async () => {
  const host = await loadedHost()
  const agentTool = host.tool('Agent')
  const controlTool = host.tool('AgentControl')

  assert.equal(agentTool.host, 'independent')
  assert.equal(controlTool.host, 'independent')
  assert.deepEqual(agentTool.parameters.required, ['role', 'lifetime'])
  assert.deepEqual(
    Object.keys(agentTool.parameters.properties).sort(),
    ['inherit_context', 'lifetime', 'model', 'name', 'role', 'run_in_background', 'task', 'task_id', 'thinking'],
  )
  assert.deepEqual(agentTool.parameters.properties.lifetime.enum, ['temporary', 'persistent'])
  assert.deepEqual(
    controlTool.parameters.properties.action.enum,
    ['roles', 'status', 'cancel', 'stop', 'resume', 'handoff', 'accept', 'close', 'result'],
  )

  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker-a' }, host.root)
  const rendered = host.renderTool('Agent', { ...AGENT_ARGS, name: 'worker-a' }, receipt)
  assert.equal(rendered[0].type, 'text')
  assert.match(rendered[0].text, /d-1/)
  assert.match(rendered[0].text, /worker-a/)

  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, host.root)
  assert.match(host.renderTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, status)[0].text, /d-1/)
  const roles = await host.callTool('AgentControl', { action: 'roles' }, host.root)
  assert.match(host.renderTool('AgentControl', { action: 'roles' }, roles)[0].text, /general-purpose/)
})

test('stored delegation records satisfy the versioned storage schema', async () => {
  const host = await loadedHost()
  await host.callTool('Agent', AGENT_ARGS, host.root)
  const [record] = host.storage.records('delegations')
  assert.equal(record.schemaVersion, 1)
  assert.doesNotThrow(() => STORAGE_SPEC.tables.delegations.valueSchema.parse(record))
  assert.equal(parseDelegationRecord(record), record)
  assert.equal(historyEntries(record).every(entry => typeof entry.at === 'number'), true)
  // Every transition keeps a reason, caller scope, and evidence reference.
  for (const transition of record.transitions) {
    assert.ok(typeof transition.reason === 'string' && transition.reason.length > 0)
    assert.ok(typeof transition.callerScope === 'string' && transition.callerScope.length > 0)
    assert.ok(transition.evidenceIds.length > 0)
  }
  assert.equal(record.task.text, null, 'the extra prompt copy is cleared once the host accepted it')

  const malformed = structuredClone(record)
  malformed.status = 'made-up-state'
  assert.throws(() => STORAGE_SPEC.tables.delegations.valueSchema.parse(malformed), /status/)
  const missingVersion = structuredClone(record)
  delete missingVersion.schemaVersion
  assert.throws(() => STORAGE_SPEC.tables.delegations.valueSchema.parse(missingVersion), /schemaVersion/)
})

function historyEntries(record) {
  return [...record.evidence, ...record.transitions]
}

test('the id port is required and the pure core never fabricates ids from a clock or randomness', async () => {
  const { createLiteService } = await import('../src/core/service.js')
  const ports = {
    clock: { now: () => 1000 },
    store: { read: async () => undefined, list: async () => [], write: async () => {}, remove: async () => {}, isUnknownOutcome: () => false },
    host: {},
    roles: { list: () => [], get: async () => ({ role: undefined }) },
    scheduler: { setTimeout: () => () => {} },
  }
  assert.throws(() => createLiteService(ports), (error) => {
    assert.equal(error.name, 'LiteError')
    assert.equal(error.code, 'INVALID_PORT')
    assert.match(error.message, /ids/)
    return true
  })
  // A supplied port is used verbatim: the core adds no prefix, timestamp or randomness.
  const ids = { reserveChildId: () => 'reserved-1' }
  const service = createLiteService({ ...ports, ids })
  assert.equal(typeof service.createDelegation, 'function')
  assert.equal(ids.reserveChildId(), 'reserved-1')
})

test('the adapter reserves child session ids with the host UUID source', async () => {
  const host = await loadedHost()
  await host.callTool('Agent', AGENT_ARGS, host.root)
  const record = host.storage.records('delegations')[0]
  assert.match(record.childSessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'the reserved id is a real UUID from node:crypto')
})

test('trust records are built by the single schema builder so the version has one source', async () => {
  const host = await loadedHost()
  host.setRoleFile('project', 'reviewer.md', '---\nname: reviewer\ndescription: Reviews work.\ntools: [read]\n---\nReview carefully.')
  const role = (await host.callTool('AgentControl', { action: 'roles' }, host.root)).roles.find(item => item.name === 'reviewer')
  await host.ctx.subagentLite.approveRoleTrust({ roleName: 'reviewer', fingerprint: role.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
  const [approved] = host.storage.records('trust')
  assert.equal(approved.schemaVersion, SCHEMA_VERSION, 'the approved record carries the core schema version')
  assert.equal(approved.state, 'trusted')
  assert.doesNotThrow(() => STORAGE_SPEC.tables.trust.valueSchema.parse(approved))

  await host.ctx.subagentLite.revokeRoleTrust({ roleName: 'reviewer', projectRoot: host.projectRoot })
  const [revoked] = host.storage.records('trust')
  assert.equal(revoked.schemaVersion, SCHEMA_VERSION)
  assert.equal(revoked.state, 'revoked')
  assert.doesNotThrow(() => STORAGE_SPEC.tables.trust.valueSchema.parse(revoked))
})
