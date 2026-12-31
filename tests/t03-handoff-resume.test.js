import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, completed, expectLiteError, loadedHost, notificationText } from './support.js'

async function started(host, args = {}) {
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker-a', ...args }, host.root)
  return { receipt, child: host.activations.at(-1).child }
}

test('a subagent can hand off only its own current work and ends that execution', async () => {
  const host = await loadedHost()
  const { receipt, child } = await started(host)

  const handoff = await host.callTool('AgentControl', { action: 'handoff', question: 'Which API should I keep stable?' }, child)
  assert.equal(handoff.action, 'handoff')
  assert.equal(handoff.state, 'waiting-lead')
  assert.equal(handoff.delegation_id, receipt.delegation_id)
  assert.equal(handoff.execution_id, receipt.execution_id)
  assert.equal(handoff.question, 'Which API should I keep stable?')
  assert.equal(handoff.next_actor, 'lead')

  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'waiting-lead')
  assert.equal(record.handoff.question, 'Which API should I keep stable?')
  assert.equal(record.handoff.executionId, receipt.execution_id)
  assert.equal(record.result.version, 0, 'handoff is not a result and starts no retention')
  assert.equal(record.retention.resultReturnedAt, null)
  assert.equal(record.member.name, 'worker-a', 'the member and child session are preserved')
  assert.equal(record.childSessionId, child.id)

  // The handoff ended the turn through the host fact, not through a fake stop.
  assert.equal(host.concludedTurns.length, 1)
  assert.equal(host.concludedTurns[0].agentId, child.id)
  assert.equal(host.interruptCalls.length, 0)

  // Background delegation: the Lead is notified exactly once with the question.
  assert.equal(host.notifications.length, 1)
  const text = notificationText(host.notifications[0])
  assert.match(text, /handed control back/i)
  assert.match(text, /Which API should I keep stable\?/)
  assert.match(text, new RegExp(receipt.delegation_id))

  // Total native end of that execution keeps waiting-lead without a result.
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => host.storage.records('delegations')[0].execution.endedAt !== null)
  const settled = host.storage.records('delegations')[0]
  assert.equal(settled.status, 'waiting-lead')
  assert.equal(settled.result.version, 0)
  assert.equal(settled.handoff.endedAt !== null, true)
  assert.equal(host.notifications.length, 1, 'no duplicate terminal notification')
})

test('handoff is refused for another member, another delegation, or a finished execution', async () => {
  const host = await loadedHost({ capacityLimit: 10 })
  const first = await started(host, { name: 'worker-one' })
  const second = await started(host, { name: 'worker-two' })

  await expectLiteError(
    host.callTool('AgentControl', { action: 'handoff', delegation_id: second.receipt.delegation_id, question: 'x' }, first.child),
    'HANDOFF_NOT_OWN_WORK',
    /own current delegation|own/i,
  )
  // A plain agent that is not a managed child has no own work.
  const outsider = host.addSubagent({ parent: host.root, name: 'outsider' })
  await expectLiteError(host.callTool('AgentControl', { action: 'handoff', question: 'x' }, outsider), 'HANDOFF_NOT_OWN_WORK', /own/i)

  // The Lead cannot hand off; a handoff needs a subagent caller.
  await expectLiteError(host.callTool('AgentControl', { action: 'handoff', question: 'x' }, host.root), 'SUBAGENT_ONLY', /subagent/i)
  await expectLiteError(host.callTool('AgentControl', { action: 'handoff', question: '   ' }, first.child), 'INVALID_ARGUMENT', /question/i)

  // After the delegation has a final result the same child cannot hand off again.
  host.settleActivation(0, completed('done'))
  await host.waitFor(() => host.storage.records('delegations')[0].result.version === 1)
  await expectLiteError(host.callTool('AgentControl', { action: 'handoff', question: 'x' }, first.child), 'HANDOFF_NOT_OWN_WORK', /pending-acceptance|not an active/i)

  // A subagent may not use any other management action.
  for (const action of ['status', 'cancel', 'stop', 'resume', 'accept', 'close', 'roles', 'result']) {
    await assert.rejects(
      host.callTool('AgentControl', { action, delegation_id: second.receipt.delegation_id, execution_id: second.receipt.execution_id, result_version: 1, question: 'x' }, second.child),
      error => ['LEAD_ONLY', 'SUBAGENT_ONLY', 'INVALID_ARGUMENT', 'ACTION_NOT_SUPPORTED'].includes(error.code),
      action,
    )
  }
  assert.equal(host.storage.records('delegations')[1].status, 'running')
})

test('a foreground wait returns the handoff question and sends no duplicate notification', async () => {
  const host = await loadedHost()
  const root = host.root
  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'fg-worker', run_in_background: false }, root)
  await host.waitFor(() => host.activations.length === 1)
  const child = host.activations[0].child

  const again = host.callTool('AgentControl', { action: 'handoff', question: 'Pick A or B?' }, child)
  const receipt = await pending
  const toolReceipt = await again

  assert.equal(receipt.background, false)
  assert.equal(receipt.status, 'waiting-lead')
  assert.equal(receipt.outcome, 'handoff')
  assert.equal(receipt.question, 'Pick A or B?')
  assert.equal(receipt.delegation_id, 'd-1')
  assert.equal(toolReceipt.state, 'waiting-lead')
  assert.equal(host.notifications.length, 0, 'the foreground return is the only delivery')
  assert.equal(host.storage.records('delegations')[0].result.version, 0)
})

test('resume replies to a handoff with the same delegation and child session in a new execution', async () => {
  const host = await loadedHost()
  const { receipt, child } = await started(host)

  await host.callTool('AgentControl', { action: 'handoff', question: 'Pick the compatibility target.' }, child)
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => host.storage.records('delegations')[0].handoff.endedAt !== null)

  const resumed = await host.callTool('AgentControl', {
    action: 'resume',
    delegation_id: receipt.delegation_id,
    message: 'Keep the 0.4 API stable.',
  }, host.root)

  assert.equal(resumed.action, 'resume')
  assert.equal(resumed.state, 'running')
  assert.equal(resumed.delegation_id, receipt.delegation_id)
  assert.equal(resumed.child_session_id, child.id, 'the same child session continues')
  assert.notEqual(resumed.execution_id, receipt.execution_id)
  assert.equal(resumed.execution_id, 'r-1-2')
  assert.equal(resumed.member_name, 'worker-a', 'no new member of the same role is created')
  assert.equal(host.activations.length, 2)

  // Cold resume of the existing child session goes through the real host
  // sendMessage path (no new child id, no startActivation).
  assert.equal(host.startCalls.length, 1, 'no new child was created for the resume')
  const call = host.messageCalls.at(-1)
  assert.equal(call.targetId, child.id)
  assert.equal(call.senderId, host.root.id)
  assert.equal(call.coldResume, true)
  assert.match(call.content[0].text, /Keep the 0\.4 API stable\./)
  assert.match(call.content[0].text, /Pick the compatibility target\./)

  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'running')
  assert.equal(record.execution.id, 'r-1-2')
  assert.equal(record.execution.attempt, 2)
  assert.equal(record.handoff.answeredAt !== null, true)
  assert.equal(record.execution.history.length, 1)
  assert.equal(record.execution.history[0].executionId, 'r-1-1')
  assert.equal(record.execution.history[0].outcome, 'handoff')

  // The role enforcement session was reset for the new execution: a fresh
  // max_steps budget and preload delivery apply to the continuation.
  const enforcement = host.ctx.subagentLiteEnforcement
  assert.ok(enforcement !== undefined)
  assert.equal(enforcement._sessions.get(child.id).steps, 0)

  // The new execution settles as its own result version.
  host.settleActivation(1, completed('Kept 0.4 stable.'))
  await host.waitFor(() => host.storage.records('delegations')[0].result.version === 1)
  const settled = host.storage.records('delegations')[0]
  assert.equal(settled.status, 'pending-acceptance')
  assert.equal(settled.result.outcome, 'success')
  assert.equal(settled.execution.id, 'r-1-2')
  assert.equal(host.notifications.length, 2, 'the handoff question notice plus exactly one new result notice')
  assert.match(notificationText(host.notifications[0]), /handed control back/i)
  assert.match(notificationText(host.notifications[1]), /Kept 0\.4 stable\./)
})

test('resume on an active execution is queued and serialized, producing separate ordered results', async () => {
  const host = await loadedHost()
  const { receipt, child } = await started(host)

  const first = await host.callTool('AgentControl', { action: 'resume', delegation_id: receipt.delegation_id, message: 'reply one' }, host.root)
  assert.equal(first.state, 'queued')
  assert.equal(first.wait_reason, 'execution-active')
  assert.equal(host.startCalls.length, 1, 'no second execution started while the first is running')

  // A second concurrent resume request is queued behind the first.
  const second = await host.callTool('AgentControl', { action: 'resume', delegation_id: receipt.delegation_id, message: 'reply two' }, host.root)
  assert.equal(second.state, 'queued')
  const record = host.storage.records('delegations')[0]
  assert.equal(record.resumeQueue.length, 2)

  // The running execution ends; the first queued resume drains in order.
  host.settleActivation(0, completed('first done'))
  await host.waitFor(() => host.messageCalls.length === 1)
  const secondCall = host.messageCalls[0]
  assert.equal(secondCall.targetId, child.id)
  assert.match(secondCall.content[0].text, /reply one/)
  assert.equal(host.storage.records('delegations')[0].execution.id, 'r-1-2')
  assert.equal(host.storage.records('delegations')[0].resumeQueue.length, 1)

  // Second execution ends; the second queued resume starts and keeps the same
  // delegation and child session with a third execution id.
  host.settleActivation(1, completed('second done'))
  await host.waitFor(() => host.messageCalls.length === 2)
  assert.match(host.messageCalls[1].content[0].text, /reply two/)
  assert.equal(host.storage.records('delegations')[0].execution.id, 'r-1-3')
  assert.equal(host.storage.records('delegations')[0].resumeQueue.length, 0)

  host.settleActivation(2, completed('third done'))
  await host.waitFor(() => host.storage.records('delegations')[0].result.version === 3)
  const final = host.storage.records('delegations')[0]
  assert.equal(final.status, 'pending-acceptance')
  assert.deepEqual(final.execution.history.map(item => item.executionId), ['r-1-1', 'r-1-2', 'r-1-3'])
  assert.deepEqual(final.execution.history.map(item => item.resultVersion), [1, 2, 3])
  assert.equal(host.notifications.length, 3, 'each execution result is delivered once, in order')
  const texts = host.notifications.map(notificationText)
  assert.match(texts[0], /first done/)
  assert.match(texts[1], /second done/)
  assert.match(texts[2], /third done/)
})

test('resume revalidates the role and trust and rejects a deleted or untrusted role', async () => {
  const host = await loadedHost()
  host.setRoleFile('project', 'reviewer.md', '---\nname: reviewer\ndescription: Reviews work.\ntools: [read]\n---\nReview carefully.')
  const project = (await host.callTool('AgentControl', { action: 'roles' }, host.root)).roles.find(role => role.name === 'reviewer')
  await host.ctx.subagentLite.approveRoleTrust({ roleName: 'reviewer', fingerprint: project.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
  const { receipt, child } = await started(host, { role: 'reviewer', name: 'reviewer-a' })

  await host.callTool('AgentControl', { action: 'handoff', question: 'Proceed?' }, child)
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => host.storage.records('delegations')[0].handoff.endedAt !== null)

  const resume = (extra) => host.callTool('AgentControl', { action: 'resume', delegation_id: receipt.delegation_id, message: 'yes', ...extra }, host.root)
  assert.equal((await resume()).state, 'running')
  host.settleActivation(1, completed('resumed once'))
  await host.waitFor(() => host.storage.records('delegations')[0].status === 'pending-acceptance')

  // A second continuation after trust is withdrawn is rejected.
  host.ctx.subagentLite.revokeRoleTrust({ roleName: 'reviewer', projectRoot: host.projectRoot })
  const before = host.facts()
  await expectLiteError(resume(), 'ROLE_UNAVAILABLE', /reviewer|trust|role/i)
  assert.equal(host.messageCalls.length, 1, 'no third execution was sent')
  assert.equal(host.facts().notifications, before.notifications)

  host.deleteRoleFile('project', 'reviewer.md')
  await expectLiteError(resume(), 'ROLE_UNAVAILABLE', /reviewer|role/i)
  assert.equal(host.messageCalls.length, 1)
})

test('resume rejects an unknown delegation, no child session, and cross-tree targets', async () => {
  const host = await loadedHost({ roots: 2, capacityLimit: 1 })
  const [rootA, rootB] = host.roots
  const { receipt } = await started(host)

  await expectLiteError(host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-404', message: 'x' }, host.root), 'DELEGATION_NOT_FOUND', /d-404/)
  await expectLiteError(host.callTool('AgentControl', { action: 'resume', delegation_id: receipt.delegation_id, message: 'x' }, rootB), 'CROSS_TREE_DENIED', /tree/i)

  // A delegation whose start was refused has no child session and is not resumable.
  host.failNextStart(Object.assign(new Error('provider unavailable'), { name: 'SubagentError', code: 'HOST_UNAVAILABLE' }))
  const refused = await host.callTool('Agent', { ...AGENT_ARGS, name: 'refused' }, host.root)
  assert.equal(refused.status, 'failed')
  await expectLiteError(host.callTool('AgentControl', { action: 'resume', delegation_id: refused.delegation_id, message: 'x' }, host.root), 'NOT_RESUMABLE', /no child session/i)
  assert.equal(host.storage.records('delegations').length, 2)
})

test('resume resets the per-execution max_steps budget instead of carrying the exhausted one', async () => {
  const host = await loadedHost()
  host.setRoleFile('project', 'bounded.md', '---\nname: bounded\ndescription: Bounded work.\ntools: [read]\nmax_steps: 1\n---\nWork in one step.')
  const role = (await host.callTool('AgentControl', { action: 'roles' }, host.root)).roles.find(item => item.name === 'bounded')
  await host.ctx.subagentLite.approveRoleTrust({ roleName: 'bounded', fingerprint: role.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, role: 'bounded', name: 'budget-worker' }, host.root)
  const child = host.activations[0].child

  assert.equal((await host.runModelStep(child)).entered, true)
  assert.equal((await host.runModelStep(child)).entered, false, 'the first execution exhausted its budget')

  await host.callTool('AgentControl', { action: 'handoff', question: 'More work needed; continue?' }, child)
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => typeof host.storage.records('delegations')[0].handoff.endedAt === 'number')

  const resumed = await host.callTool('AgentControl', { action: 'resume', delegation_id: receipt.delegation_id, question: 'Yes, continue.' }, host.root)
  assert.equal(resumed.state, 'running')
  assert.equal(resumed.execution_id, 'r-1-2')

  // A new execution gets a fresh step budget: a step is allowed again even
  // though the previous execution had already exhausted its one-step cap.
  assert.equal((await host.runModelStep(child)).entered, true, 'the new execution starts with a fresh budget')

  host.settleActivation(1, { output: [{ type: 'text', text: 'Continued.' }], stopReason: 'completed' })
  await host.waitFor(() => host.storage.records('delegations')[0].result.version === 1)
  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'pending-acceptance')
  assert.equal(record.result.outcome, 'success')
  assert.equal(record.execution.id, 'r-1-2')
})

test('a resume requested before the handoff end evidence is queued and starts when the host confirms the end', async () => {
  const host = await loadedHost()
  const { receipt, child } = await started(host)
  await host.callTool('AgentControl', { action: 'handoff', question: 'Proceed?' }, child)

  const queued = await host.callTool('AgentControl', { action: 'resume', delegation_id: receipt.delegation_id, message: 'Proceed now.' }, host.root)
  assert.equal(queued.state, 'queued')
  assert.equal(queued.wait_reason, 'execution-active')
  assert.equal(queued.status, 'waiting-lead')
  assert.equal(host.messageCalls.length, 0, 'the same member is never run concurrently')
  assert.equal(host.storage.records('delegations')[0].resumeQueue.length, 1)

  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => host.messageCalls.length === 1)
  assert.equal(host.messageCalls[0].targetId, child.id)
  assert.match(host.messageCalls[0].content[0].text, /Proceed now\./)
  await host.waitFor(() => host.storage.records('delegations')[0].execution.id === 'r-1-2')
  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'running')
  assert.equal(record.resumeQueue.length, 0)
  assert.equal(record.execution.history[0].outcome, 'handoff')
})
