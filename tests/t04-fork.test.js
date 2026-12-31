import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, completed, loadedHost } from './support.js'

const FORK_PROVIDER = {
  name: 'fork',
  continuable: true,
  inheritsParentContext: true,
  capabilities: { agentOptions: true, agentPreset: false, depthLimit: true },
}

function recordOf(host, delegationId) {
  return host.storage.records('delegations').find(record => record.delegationId === delegationId)
}

test('a queued Fork warns about history and inherits the conversation at its actual start, excluding the unfinished step', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  host.addConversationMessage('Lead: earlier conversation')
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)

  const fork = await host.callTool('Agent', { ...AGENT_ARGS, name: 'fork-worker', inherit_context: true }, root)
  assert.equal(fork.delegation_id, 'd-2')
  assert.equal(fork.status, 'waiting-capacity')
  assert.equal(fork.queue_reason, 'waiting-capacity')
  assert.match(fork.warning, /fork/i)
  assert.match(fork.warning, /history|queue/i)
  assert.match(fork.warning, /unfinished/i)

  // While the Fork waits, the Lead adds more conversation and opens a step
  // whose tool batch is still unfinished at the actual start.
  host.addConversationMessage('Lead: added while the Fork waited')
  host.addConversationMessage('Lead: unfinished step input', { open: true })

  host.settleActivation(0, completed('holder done'))
  await host.waitFor(() => recordOf(host, 'd-2').status === 'running')
  const attempts = host.startCalls.filter(call => call.label.includes('d-2'))
  assert.equal(attempts.length >= 1, true)
  assert.equal(attempts.every(call => call.provider === 'fork'), true, 'the Fork is never converted to Spawn')
  const started = attempts.at(-1)
  assert.deepEqual(started.inheritedHistory, ['Lead: earlier conversation', 'Lead: added while the Fork waited'])
  const record = recordOf(host, 'd-2')
  assert.equal(record.request.inheritContext, true)
  assert.equal(record.member.name, 'fork-worker')
})

test('a queued Fork whose provider disappears is rejected as a Fork and never becomes Spawn', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const fork = await host.callTool('Agent', { ...AGENT_ARGS, name: 'fork-worker', inherit_context: true }, root)
  assert.equal(fork.status, 'waiting-capacity')

  host.setForkProvider(null)
  host.settleActivation(0, completed('holder done'))
  await host.waitFor(() => recordOf(host, 'd-2').status === 'frozen')
  const frozen = recordOf(host, 'd-2')
  assert.equal(frozen.frozen.reason, 'fork-unavailable')
  assert.equal(frozen.frozen.code, 'FORK_UNAVAILABLE')
  assert.equal(frozen.request.inheritContext, true, 'the Fork request is preserved, not rewritten to Spawn')
  assert.equal(host.activations.length, 1, 'no Spawn was created for the queued Fork')
  assert.equal(host.startCalls.some(call => call.label.includes('d-2') && call.provider === 'spawn'), false)

  host.setForkProvider(FORK_PROVIDER)
  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-2' }, root)
  assert.equal(confirmed.state, 'running')
  const started = host.startCalls.at(-1)
  assert.equal(started.provider, 'fork')
  assert.equal(recordOf(host, 'd-2').status, 'running')
})

async function reviewedForkHost(host) {
  host.setRoleFile('project', 'reviewer.md', '---\nname: reviewer\ndescription: Reviews work.\ntools: [read]\n---\nReview carefully.')
  const role = (await host.callTool('AgentControl', { action: 'roles' }, host.root)).roles.find(item => item.name === 'reviewer')
  await host.ctx.subagentLite.approveRoleTrust({ roleName: 'reviewer', fingerprint: role.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
  return role
}

test('a Fork-origin cold resume does not require a live fork provider and still revalidates role and trust', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  const role = await reviewedForkHost(host)
  const started = await host.callTool('Agent', { ...AGENT_ARGS, role: 'reviewer', inherit_context: true, name: 'fork-worker' }, root)
  assert.equal(host.startCalls[0].provider, 'fork')
  const child = host.activations[0].child
  await host.callTool('AgentControl', { action: 'handoff', question: 'Continue?' }, child)
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => recordOf(host, 'd-1').handoff.endedAt !== null)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'blocker' }, root)

  // The fork provider disappears; the existing Fork session resumes through
  // sendMessage, not a new provider activation.
  host.setForkProvider(null)
  const queued = await host.callTool('AgentControl', { action: 'resume', delegation_id: started.delegation_id, message: 'continue' }, root)
  assert.equal(queued.state, 'queued')
  host.settleActivation(1, completed('blocker done'))
  await host.waitFor(() => recordOf(host, 'd-1').status === 'running')
  assert.equal(host.messageCalls.length, 1)
  assert.equal(host.messageCalls[0].targetId, child.id)
  assert.equal(host.startCalls.filter(call => call.label.includes('d-1')).every(call => call.provider === 'fork'), true, 'no Spawn was created for the Fork-origin delegation')
  assert.equal(host.startCalls.length, 2, 'only the original fork and the blocker were provider starts')

  host.settleActivation(2, completed('continued'))
  await host.waitFor(() => recordOf(host, 'd-1').result.version === 1)

  // Role/trust are still revalidated on continuation even without a provider.
  await host.ctx.subagentLite.revokeRoleTrust({ roleName: 'reviewer', projectRoot: host.projectRoot })
  await assert.rejects(
    host.callTool('AgentControl', { action: 'resume', delegation_id: started.delegation_id, message: 'again' }, root),
    error => error.code === 'ROLE_UNAVAILABLE' && /reviewer|trust|role/i.test(error.message),
  )
  assert.equal(host.messageCalls.length, 1, 'the unauthorized continuation was not sent')

  // A NEW Fork still requires the fork provider.
  await host.callTool('AgentControl', { action: 'accept', delegation_id: started.delegation_id, result_version: 1 }, root)
  await assert.rejects(
    host.callTool('Agent', { ...AGENT_ARGS, inherit_context: true, name: 'new-fork' }, root),
    error => error.code === 'FORK_UNAVAILABLE',
  )
  assert.equal(role.name, 'reviewer')
})
