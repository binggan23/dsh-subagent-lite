import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, completed, expectLiteError, loadedHost, notificationText } from './support.js'
import { applyTransition, createDelegationRecord, delegationKey } from '../src/core/model.js'

test('a background delegation at full capacity waits in the tree ready queue and starts when a slot frees', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root

  const holder = await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  assert.equal(holder.status, 'running')
  assert.equal(host.subagents.capacityOf(root).running, 1)

  const queued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued-worker' }, root)
  assert.equal(queued.delegation_id, 'd-2')
  assert.equal(queued.status, 'waiting-capacity')
  assert.equal(queued.wait_reason, 'capacity')
  assert.equal(queued.next_actor, 'lite')
  assert.equal(queued.background, true)
  assert.equal(queued.member_name, undefined, 'no member is invented while queued')
  assert.equal(queued.child_session_id, undefined)
  assert.equal(host.activations.length, 1, 'no second child was created while the tree is full')
  assert.equal(host.startCalls.length, 2, 'the host rejected the admission attempt; it was not persisted as a failure')
  assert.equal(host.subagents.capacityOf(root).running, 1, 'no overcommit')

  const record = host.storage.records('delegations').find(item => item.delegationId === 'd-2')
  assert.equal(record.status, 'waiting-capacity')
  assert.equal(record.childSessionId, null)
  assert.equal(record.member.name, null)
  assert.equal(typeof record.waitReason.readyAt, 'number')
  assert.equal(typeof record.waitReason.since, 'number')
  assert.equal(record.delivery.state, 'pending-delivery', 'queued work is not marked received')
  assert.equal(record.task.text, 'Review the module.', 'the prompt is kept until the host accepts it')
  const tree = host.storage.records('trees').find(item => item.treeId === root.id)
  assert.deepEqual(tree.queue.map(entry => entry.delegationId), ['d-2'])
  assert.equal(tree.queue[0].kind, 'new')

  // The host end evidence frees the slot and pumps the queue; the queued
  // request is not lost and starts in FIFO order.
  host.settleActivation(0, completed('holder done'))
  await host.waitFor(() => host.startCalls.length === 2)
  await host.waitFor(() => host.storage.records('delegations').find(item => item.delegationId === 'd-2').status === 'running')
  const running = host.storage.records('delegations').find(item => item.delegationId === 'd-2')
  assert.equal(running.member.name, 'queued-worker')
  assert.equal(host.subagents.capacityOf(root).running, 1)
  assert.equal(host.storage.records('trees').find(item => item.treeId === root.id).queue.length, 0)
  assert.equal(running.delivery.state, 'received')
  assert.equal(running.task.text, null, 'the stored prompt is cleared after acceptance')

  host.settleActivation(1, completed('queued done'))
  await host.waitFor(() => host.notifications.length === 2)
  assert.match(notificationText(host.notifications[1]), /queued done/)
})

test('two root trees keep independent ready FIFOs and capacity', async () => {
  const host = await loadedHost({ roots: 2, capacityLimit: 1 })
  const [rootA, rootB] = host.roots
  const aHolder = await host.callTool('Agent', { ...AGENT_ARGS, name: 'a-holder' }, rootA)
  const bHolder = await host.callTool('Agent', { ...AGENT_ARGS, name: 'b-holder' }, rootB)
  assert.equal(aHolder.status, 'running')
  assert.equal(bHolder.status, 'running')

  const aQueued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'a-queued' }, rootA)
  const bQueued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'b-queued' }, rootB)
  assert.equal(aQueued.status, 'waiting-capacity')
  assert.equal(bQueued.status, 'waiting-capacity')
  const treeA = host.storage.records('trees').find(tree => tree.treeId === rootA.id)
  const treeB = host.storage.records('trees').find(tree => tree.treeId === rootB.id)
  assert.deepEqual(treeA.queue.map(entry => entry.delegationId), ['d-2'])
  assert.deepEqual(treeB.queue.map(entry => entry.delegationId), ['d-2'])

  // Freeing root A's slot starts only root A's queued request.
  host.settleActivation(0, completed('a-holder done'))
  await host.waitFor(() => host.storage.records('delegations').find(record => record.treeId === rootA.id && record.delegationId === 'd-2').status === 'running')
  assert.equal(host.storage.records('delegations').find(record => record.treeId === rootB.id && record.delegationId === 'd-2').status, 'waiting-capacity')
  assert.equal(host.subagents.capacityOf(rootB).running, 1)
  assert.equal(host.storage.records('trees').find(tree => tree.treeId === rootB.id).queue.length, 1)

  host.settleActivation(1, completed('b-holder done'))
  await host.waitFor(() => host.storage.records('delegations').find(record => record.treeId === rootB.id && record.delegationId === 'd-2').status === 'running')
  assert.equal(host.subagents.capacityOf(rootA).running, 1)
  assert.equal(host.subagents.capacityOf(rootB).running, 1)
})

test('new delegations and cold resumes share one ready FIFO ordered by ready time', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  const first = await host.callTool('Agent', { ...AGENT_ARGS, name: 'first-worker' }, root)
  const firstChild = host.activations[0].child
  await host.callTool('AgentControl', { action: 'handoff', question: 'Decide.' }, firstChild)
  host.settleChild(firstChild.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => host.storage.records('delegations')[0].handoff.endedAt !== null)
  const blocker = await host.callTool('Agent', { ...AGENT_ARGS, name: 'blocker' }, root)
  assert.equal(blocker.status, 'running')

  host.clock.advance(1000)
  const queuedNew = await host.callTool('Agent', { ...AGENT_ARGS, name: 'later-worker' }, root)
  assert.equal(queuedNew.status, 'waiting-capacity')
  host.clock.advance(1000)
  const queuedResume = await host.callTool('AgentControl', { action: 'resume', delegation_id: first.delegation_id, message: 'continue' }, root)
  assert.equal(queuedResume.state, 'queued')
  const tree = host.storage.records('trees').find(entry => entry.treeId === root.id)
  assert.deepEqual(tree.queue.map(entry => entry.delegationId), ['d-3', first.delegation_id])
  assert.equal(tree.queue[0].readyAt < tree.queue[1].readyAt, true, 'the resume is behind the earlier-ready new request')

  host.settleActivation(1, completed('blocker done'))
  await host.waitFor(() => host.storage.records('delegations').find(record => record.delegationId === 'd-3').status === 'running')
  assert.equal(host.messageCalls.length, 0, 'the earlier-ready new request starts first')
  const waitingResume = host.storage.records('delegations').find(record => record.delegationId === first.delegation_id)
  assert.equal(waitingResume.status, 'waiting-capacity')
  assert.equal(waitingResume.delivery.state, 'pending-delivery')

  host.settleActivation(2, completed('later done'))
  await host.waitFor(() => host.messageCalls.length === 1)
  assert.equal(host.messageCalls[0].targetId, firstChild.id)
})

test('a cold resume ready before a new request starts first from the shared FIFO', async () => {
  const host = await loadedHost({ capacityLimit: 1, manualTime: true })
  const root = host.root
  const first = await host.callTool('Agent', { ...AGENT_ARGS, name: 'first-worker' }, root)
  const firstChild = host.activations[0].child
  await host.callTool('AgentControl', { action: 'handoff', question: 'Decide.' }, firstChild)
  host.settleChild(firstChild.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => host.storage.records('delegations')[0].handoff.endedAt !== null)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'blocker' }, root)

  host.clock.advance(500)
  const queuedResume = await host.callTool('AgentControl', { action: 'resume', delegation_id: first.delegation_id, message: 'go first' }, root)
  assert.equal(queuedResume.state, 'queued')
  host.clock.advance(500)
  const queuedNew = await host.callTool('Agent', { ...AGENT_ARGS, name: 'later-worker' }, root)
  assert.equal(queuedNew.status, 'waiting-capacity')
  const tree = host.storage.records('trees').find(entry => entry.treeId === root.id)
  assert.deepEqual(tree.queue.map(entry => entry.delegationId), [first.delegation_id, 'd-3'])

  host.settleActivation(1, completed('blocker done'))
  await host.waitFor(() => host.messageCalls.length === 1)
  assert.equal(host.messageCalls[0].targetId, firstChild.id)
  assert.equal(host.storage.records('delegations').find(record => record.delegationId === 'd-3').status, 'waiting-capacity')

  host.settleActivation(2, completed('resumed done'))
  await host.waitFor(() => host.storage.records('delegations').find(record => record.delegationId === 'd-3').status === 'running')
})

test('a native creation racing Lite for the last slot never overcommits and never loses the Lite request', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  const hold = host.holdNextStart()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'lite-worker' }, root)
  await host.waitFor(() => host.startCalls.length === 1)
  assert.equal(host.startCalls[0].label.startsWith('subagent-lite'), true)

  // The host admits a native child before the held Lite admission runs.
  const native = await host.nativeStart({ name: 'native-worker' })
  assert.equal(host.subagents.capacityOf(root).running, 1)
  hold.release()
  const receipt = await pending
  assert.equal(receipt.status, 'waiting-capacity', 'the admission rejection is a queue, not a failure')
  assert.equal(receipt.delegation_id, 'd-1')
  assert.equal(receipt.background, true)
  assert.equal(host.subagents.capacityOf(root).running, 1, 'no overcommit')
  const queued = host.storage.records('delegations')[0]
  assert.equal(queued.status, 'waiting-capacity')
  assert.equal(queued.member.name, null)
  assert.equal(queued.childSessionId, null)
  assert.equal(host.storage.records('trees')[0].queue.length, 1)

  // When the native execution ends, the Lite request is not lost: it starts.
  host.settleChild(native.childId, completed('native done'))
  await host.waitFor(() => host.storage.records('delegations')[0].status === 'running')
  assert.equal(host.subagents.capacityOf(root).running, 1)
  const running = host.storage.records('delegations')[0]
  assert.equal(running.member.name, 'lite-worker')
  assert.equal(host.storage.records('trees')[0].queue.length, 0)
})

test('a foreground request racing the last slot converts to background instead of persisting a failure', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  const hold = host.holdNextStart()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'fg-worker', run_in_background: false }, root)
  await host.waitFor(() => host.startCalls.length === 1)
  const native = await host.nativeStart({ name: 'native-worker' })
  hold.release()
  const receipt = await pending
  assert.equal(receipt.status, 'waiting-capacity')
  assert.equal(receipt.background, true)
  assert.equal(receipt.converted_to_background, true)
  assert.equal(receipt.queue_reason, 'waiting-capacity')
  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'waiting-capacity', 'no FAILED delegation is persisted for the admission race')
  assert.equal(record.result.version, 0)

  host.settleChild(native.childId, completed('native done'))
  await host.waitFor(() => host.storage.records('delegations')[0].status === 'running')
  host.settleActivation(1, completed('fg done'))
  await host.waitFor(() => host.notifications.length === 1)
  assert.match(notificationText(host.notifications[0]), /fg done/)
})

test('the default unstarted limit rejects the 101st request with no side effects', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  const treeId = root.id
  for (let index = 1; index <= 100; index++) {
    const delegationId = `d-${index}`
    let record = createDelegationRecord({
      delegationId,
      treeId,
      role: { name: 'general-purpose', source: 'builtin', description: null, trust: { state: 'builtin', ref: null }, projectRoot: host.projectRoot },
      lifetime: 'temporary',
      request: { name: `seeded-${index}`, inheritContext: false, runInBackground: true, model: null, thinking: null },
      task: { text: 'seeded', teamTaskId: null, revision: null },
      at: 1000,
    })
    record = applyTransition(record, { to: 'accepted', at: 1000, reason: 'acceptance-committed', callerScope: 'lead', evidence: { kind: 'acceptance-committed', ref: null } }).record
    record = applyTransition(record, { to: 'waiting-capacity', at: 1000, reason: 'ready-queued', callerScope: 'lite', evidence: { kind: 'ready-queued', ref: delegationId } }).record
    record.waitReason = { kind: 'capacity', since: 1000, readyAt: 1000, reminderSentAt: null, reminder: 'pending' }
    host.storage.tableMap('delegations').set(delegationKey(treeId, delegationId), record)
  }
  const before = { delegations: host.storage.records('delegations').length, startCalls: host.startCalls.length, notifications: host.notifications.length, agents: host.facts().agentCount }
  await expectLiteError(
    host.callTool('Agent', { ...AGENT_ARGS, name: 'overflow' }, root),
    'QUEUE_LIMIT_REACHED',
    /limit|100/i,
  )
  assert.equal(host.storage.records('delegations').length, before.delegations, 'no record is written')
  assert.equal(host.startCalls.length, before.startCalls)
  assert.equal(host.notifications.length, before.notifications)
  assert.equal(host.facts().agentCount, before.agents)
})

test('the unstarted limit is configurable through the Lite settings', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  const settings = await host.ctx.subagentLite.updateSettings({ max_unstarted_per_tree: 2 })
  assert.equal(settings.revision, 1)
  assert.equal(settings.max_unstarted_per_tree, 2)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const first = await host.callTool('Agent', { ...AGENT_ARGS, name: 'q1' }, root)
  const second = await host.callTool('Agent', { ...AGENT_ARGS, name: 'q2' }, root)
  assert.equal(first.status, 'waiting-capacity')
  assert.equal(second.status, 'waiting-capacity')
  const before = host.storage.records('delegations').length
  await expectLiteError(host.callTool('Agent', { ...AGENT_ARGS, name: 'q3' }, root), 'QUEUE_LIMIT_REACHED', /2|limit/i)
  assert.equal(host.storage.records('delegations').length, before)
  await host.callTool('AgentControl', { action: 'cancel', delegation_id: 'd-2' }, root)
  const third = await host.callTool('Agent', { ...AGENT_ARGS, name: 'q3' }, root)
  assert.equal(third.status, 'waiting-capacity')
})

test('a foreground dependency wait converts to background and its later result is notified once', async () => {
  const host = await loadedHost({ teams: true, manualTime: true })
  const root = host.root
  host.addTask({ id: 'task-2', subject: 'review', blockedBy: ['task-1'] })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-2', run_in_background: false }, root)
  assert.equal(receipt.delegation_id, 'd-1')
  assert.equal(receipt.status, 'waiting-dependency')
  assert.equal(receipt.background, true)
  assert.equal(receipt.converted_to_background, true)
  assert.equal(receipt.queue_reason, 'waiting-dependency')
  assert.equal(receipt.next_actor, 'lead')
  assert.match(receipt.message, /converted to background/i)
  assert.equal(host.activations.length, 0, 'dependency waiting uses no capacity')
  assert.equal(host.subagents.capacityOf(root).running, 0)
  assert.equal(host.getTask('task-2').ownerId ?? null, null, 'waiting does not reserve the task owner')
  assert.equal(host.storage.records('trees')[0].queue.length, 0, 'dependency waiting is not in the ready FIFO')

  host.completeTask('task-1')
  await host.waitFor(() => host.storage.records('delegations')[0].status === 'running')
  host.settleActivation(0, completed('dependency work done'))
  await host.waitFor(() => host.notifications.length === 1)
  assert.match(notificationText(host.notifications[0]), /dependency work done/)
  assert.equal(host.notifications.length, 1)
})

test('cancelling a queued new request leaves no child session and no queue entry', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const queued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  assert.equal(queued.status, 'waiting-capacity')
  const cancel = await host.callTool('AgentControl', { action: 'cancel', delegation_id: queued.delegation_id }, root)
  assert.equal(cancel.state, 'cancelled')
  assert.equal(cancel.cancellation, 'before-dispatch')
  const record = host.storage.records('delegations').find(item => item.delegationId === queued.delegation_id)
  assert.equal(record.status, 'closed')
  assert.equal(record.childSessionId, null)
  assert.equal(record.task.text, null, 'the stored prompt copy is cleared on cancellation')
  assert.equal(host.storage.records('trees')[0].queue.length, 0)
  host.settleActivation(0, completed('holder done'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.activations.length, 1, 'no child was ever created for the cancelled request')
  assert.equal(host.notifications.length, 1)
})

test('resident native messaging is not queued or blocked by Lite capacity waits', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const queued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  assert.equal(queued.status, 'waiting-capacity')
  const child = host.activations[0].child
  const messageId = await host.subagents.sendMessage(root, child.id, [{ type: 'text', text: 'progress please' }], { signal: host.signal })
  assert.equal(typeof messageId, 'string')
  assert.equal(child.steers.length, 1)
  assert.equal(host.messageCalls.length, 1)
  assert.equal(host.messageCalls[0].coldResume, false, 'a resident member is messaged, not cold-resumed')
  assert.equal(host.storage.records('trees')[0].queue.length, 1, 'the Lite queue is unchanged')
  assert.equal(host.storage.records('delegations').find(record => record.delegationId === 'd-2').status, 'waiting-capacity')
})

test('aborting a foreground wait only requests stopping its matching execution and settles by the real outcome', async () => {
  const host = await loadedHost()
  const root = host.root
  const background = await host.callTool('Agent', { ...AGENT_ARGS, name: 'bg-worker' }, root)
  assert.equal(background.status, 'running')
  const controller = new AbortController()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'fg-worker', run_in_background: false }, root, { signal: controller.signal })
  await host.waitFor(() => host.activations.length === 2)
  const foregroundChild = host.activations[1].child
  controller.abort()
  const receipt = await pending
  assert.equal(receipt.delegation_id, 'd-2')
  assert.equal(receipt.status, 'stopping')
  assert.equal(receipt.background, true)
  assert.equal(receipt.execution_id, 'r-2-1')
  assert.match(receipt.message, /stop was requested|interrupted/i)
  assert.match(receipt.message, /background notification/i)
  assert.equal(host.interruptCalls.length, 1, 'the abort requests a stop of the matching execution')
  assert.equal(host.interruptCalls[0].targetSessionId, foregroundChild.id)
  assert.equal(host.interruptCalls[0].authority.kind, 'ancestor')
  assert.equal(host.activations[0].child.id, host.storage.records('delegations')[0].childSessionId)
  const stopping = host.storage.records('delegations').find(record => record.delegationId === 'd-2')
  assert.equal(stopping.status, 'stopping')
  assert.equal(stopping.stop.executionId, 'r-2-1')
  assert.equal(stopping.member.name, 'fg-worker', 'ownership is retained while stopping')
  assert.equal(stopping.childSessionId, foregroundChild.id)
  assert.equal(host.subagents.capacityOf(root).running, 2, 'the stopping execution keeps its slot')
  assert.equal(host.storage.records('delegations').find(record => record.delegationId === 'd-1').status, 'running', 'the background member is not stopped')
  assert.equal(host.notifications.length, 0, 'the result has not arrived yet')

  host.settleActivation(1, { output: [], stopReason: 'aborted' })
  await host.waitFor(() => host.notifications.length === 1)
  const text = notificationText(host.notifications[0])
  assert.match(text, /d-2/)
  assert.match(text, /aborted|fail/i)
  const outcome = host.storage.records('delegations').find(record => record.delegationId === 'd-2')
  assert.equal(outcome.status, 'failed', 'the stop settles by its real outcome')
  assert.equal(outcome.result.stopReason, 'aborted')
  assert.equal(outcome.result.notification, 'received')
  assert.equal(outcome.result.version, 1)
  assert.equal(host.storage.records('delegations').find(record => record.delegationId === 'd-1').status, 'running')

  host.settleActivation(0, completed('bg done'))
  await host.waitFor(() => host.notifications.length === 2)
  assert.match(notificationText(host.notifications[1]), /bg done/)
})

test('a drained queued resume that fails to start notifies the Lead once instead of being silent', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  const first = await host.callTool('Agent', { ...AGENT_ARGS, name: 'first-worker' }, root)
  const firstChild = host.activations[0].child
  await host.callTool('AgentControl', { action: 'handoff', question: 'Decide.' }, firstChild)
  host.settleChild(firstChild.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => host.storage.records('delegations')[0].handoff.endedAt !== null)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'blocker' }, root)
  const queued = await host.callTool('AgentControl', { action: 'resume', delegation_id: first.delegation_id, message: 'go' }, root)
  assert.equal(queued.state, 'queued')

  // A provably pre-dispatch send rejection (same-tree sender/target check).
  host.subagents.failNextSend(Object.assign(new Error('the target is not a member of this tree'), { name: 'SubagentError', code: 'UNAUTHORIZED' }))
  host.settleActivation(1, completed('blocker done'))
  await host.waitFor(() => host.notifications.length === 3)
  const texts = host.notifications.map(notificationText)
  assert.match(texts[0], /handed control back/i)
  assert.match(texts[1], /blocker done/)
  assert.match(texts[2], /d-1/)
  assert.match(texts[2], /fail|UNAUTHORIZED/i)
  const record = host.storage.records('delegations').find(item => item.delegationId === first.delegation_id)
  assert.equal(record.status, 'failed')
  assert.equal(record.result.version, 1)
  assert.equal(record.result.notification, 'received', 'the failure has a real delivery, never notification none')
  assert.equal(record.execution.id, 'r-1-2')
  assert.equal(host.storage.records('trees')[0].queue.length, 0)
})

test('a queued new request whose start fails later notifies the Lead once', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const queued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  assert.equal(queued.status, 'waiting-capacity')
  host.failNextStart(Object.assign(new Error('no subagent provider is registered'), { name: 'SubagentError', code: 'NO_PROVIDER' }))
  host.settleActivation(0, completed('holder done'))
  await host.waitFor(() => host.notifications.length === 2)
  const texts = host.notifications.map(notificationText)
  assert.match(texts[0], /holder done/)
  assert.match(texts[1], /d-2/)
  assert.match(texts[1], /NO_PROVIDER|fail/i)
  const record = host.storage.records('delegations').find(item => item.delegationId === 'd-2')
  assert.equal(record.status, 'failed')
  assert.equal(record.result.notification, 'received')
  assert.equal(host.storage.records('trees')[0].queue.length, 0)
})

test('a stale native end from the previous execution cannot settle a cold resume', async () => {
  const host = await loadedHost()
  const root = host.root
  const first = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  const child = host.activations[0].child
  const oldRun = host.activations[0].runId
  host.settleActivation(0, completed('first done'))
  await host.waitFor(() => host.storage.records('delegations')[0].result.version === 1)

  const resumed = await host.callTool('AgentControl', { action: 'resume', delegation_id: first.delegation_id, message: 'continue' }, root)
  assert.equal(resumed.state, 'running')
  assert.equal(host.messageCalls.length, 1)
  assert.equal(host.messageCalls[0].coldResume, true)
  const running = host.storage.records('delegations')[0]
  assert.equal(running.execution.id, 'r-1-2')
  const newRun = host.activations[1].runId
  assert.equal(running.execution.nativeRunId, newRun)

  host.emitNativeEnd({ runId: oldRun, id: child.id, stopReason: 'error', output: [{ type: 'text', text: 'stale failure' }] })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  const stillRunning = host.storage.records('delegations')[0]
  assert.equal(stillRunning.status, 'running', 'the old run end did not settle the new execution')
  assert.equal(stillRunning.result.version, 1)
  assert.equal(host.notifications.length, 1, 'only the first result was notified')

  host.settleActivation(1, completed('second done'))
  await host.waitFor(() => host.storage.records('delegations')[0].result.version === 2)
  assert.equal(host.notifications.length, 2)
  assert.match(notificationText(host.notifications[1]), /second done/)
})

test('multiple queued resumes at capacity keep one FIFO entry and drain in order', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  const first = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  const child = host.activations[0].child
  await host.callTool('AgentControl', { action: 'handoff', question: 'Decide.' }, child)
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => host.storage.records('delegations')[0].handoff.endedAt !== null)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'blocker' }, root)

  const one = await host.callTool('AgentControl', { action: 'resume', delegation_id: first.delegation_id, message: 'first reply' }, root)
  const two = await host.callTool('AgentControl', { action: 'resume', delegation_id: first.delegation_id, message: 'second reply' }, root)
  assert.equal(one.state, 'queued')
  assert.equal(two.state, 'queued')
  assert.equal(host.storage.records('trees')[0].queue.length, 1, 'one ready-queue entry per delegation')
  assert.equal(host.storage.records('delegations')[0].resumeQueue.length, 2)
  assert.equal(host.storage.records('delegations')[0].delivery.state, 'pending-delivery')

  host.settleActivation(1, completed('blocker done'))
  await host.waitFor(() => host.messageCalls.length === 1)
  assert.match(host.messageCalls[0].content[0].text, /first reply/)
  assert.equal(host.storage.records('delegations')[0].resumeQueue.length, 1)
  assert.equal(host.storage.records('delegations')[0].resumeQueue[0].message, 'second reply')

  host.settleActivation(2, completed('first resumed done'))
  await host.waitFor(() => host.messageCalls.length === 2)
  assert.match(host.messageCalls[1].content[0].text, /second reply/)
  assert.equal(host.storage.records('delegations')[0].resumeQueue.length, 0)
})

test('resume request ids are monotonic so a third reply queued while the first resumes is not dropped', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  const first = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  const child = host.activations[0].child
  await host.callTool('AgentControl', { action: 'handoff', question: 'Decide.' }, child)
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => host.storage.records('delegations')[0].handoff.endedAt !== null)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'blocker' }, root)

  const firstReply = await host.callTool('AgentControl', { action: 'resume', delegation_id: first.delegation_id, message: 'one' }, root)
  const secondReply = await host.callTool('AgentControl', { action: 'resume', delegation_id: first.delegation_id, message: 'two' }, root)
  assert.equal(firstReply.state, 'queued')
  assert.equal(secondReply.state, 'queued')
  let queue = host.storage.records('delegations').find(record => record.delegationId === first.delegation_id).resumeQueue
  assert.deepEqual(queue.map(entry => entry.requestId), ['q-1', 'q-2'])
  assert.equal(host.storage.records('delegations').find(record => record.delegationId === first.delegation_id).resumeRequestSeq, 2)

  // The blocker ends; the first reply starts and is still running when the
  // Lead queues a third reply behind it.
  host.settleActivation(1, completed('blocker done'))
  await host.waitFor(() => host.messageCalls.length === 1)
  assert.match(host.messageCalls[0].content[0].text, /one/)
  const running = host.storage.records('delegations').find(record => record.delegationId === first.delegation_id)
  assert.equal(running.status, 'running')
  assert.equal(running.resumeQueue.length, 1)
  assert.equal(running.resumeRequestSeq, 2)

  const thirdReply = await host.callTool('AgentControl', { action: 'resume', delegation_id: first.delegation_id, message: 'three' }, root)
  assert.equal(thirdReply.state, 'queued')
  queue = host.storage.records('delegations').find(record => record.delegationId === first.delegation_id).resumeQueue
  assert.deepEqual(queue.map(entry => entry.requestId), ['q-2', 'q-3'], 'the third reply gets a fresh id instead of reusing q-2')
  assert.equal(host.storage.records('delegations').find(record => record.delegationId === first.delegation_id).resumeRequestSeq, 3)

  // Drain: q-2 starts and removes only q-2; q-3 must remain and be sent once.
  host.settleActivation(2, completed('one done'))
  await host.waitFor(() => host.messageCalls.length === 2)
  assert.match(host.messageCalls[1].content[0].text, /two/)
  queue = host.storage.records('delegations').find(record => record.delegationId === first.delegation_id).resumeQueue
  assert.deepEqual(queue.map(entry => entry.requestId), ['q-3'])

  host.settleActivation(3, completed('two done'))
  await host.waitFor(() => host.messageCalls.length === 3)
  assert.match(host.messageCalls[2].content[0].text, /three/)
  assert.equal(host.storage.records('delegations').find(record => record.delegationId === first.delegation_id).resumeQueue.length, 0)
  assert.deepEqual(host.messageCalls.map(call => call.content[0].text.match(/Lead decision or new instruction:\n([^\n]+)/)[1]), ['one', 'two', 'three'])
})

test('a caller abort while the result write is in flight still delivers the result once to the Lead', async () => {
  const host = await loadedHost()
  const root = host.root
  const controller = new AbortController()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'race-worker', run_in_background: false }, root, { signal: controller.signal })
  await host.waitFor(() => host.activations.length === 1)

  const hold = host.storage.holdNextWrite({ table: 'delegations' })
  host.settleActivation(0, completed('race done'))
  await hold.started
  // The settlement already computed "foreground" and is paused in its result
  // write; the caller aborts in exactly that window.
  controller.abort()
  hold.release()
  const receipt = await pending

  await host.waitFor(() => host.notifications.length === 1)
  assert.match(notificationText(host.notifications[0]), /race done/)
  assert.equal(receipt.delegation_id, 'd-1')
  assert.equal(receipt.background, true)
  assert.match(receipt.message, /delivered once|background notification/i)
  const record = host.storage.records('delegations')[0]
  assert.equal(record.result.version, 1)
  assert.equal(record.result.notification, 'received', 'the result is not left as received without a delivery')
  assert.equal(host.interruptCalls.length, 0, 'the execution already settled; no stop is requested')
  assert.equal(host.notifications.length, 1, 'delivered exactly once')
})

test('a failed ready-queue write does not strand a queued request: pump reconciliation retries the durable entry', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  // Fail both tree writes of the next request: the best-effort tree counter
  // hint and the ready-queue entry itself.
  host.storage.failNextWrite({ table: 'trees', mode: 'known', times: 2 })
  const queued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, root)
  assert.equal(queued.status, 'waiting-capacity')
  const record = host.storage.records('delegations').find(item => item.delegationId === 'd-2')
  assert.equal(record.status, 'waiting-capacity')
  assert.equal(typeof record.waitReason.readyAt, 'number', 'the durable record keeps the ready time for retry')

  // The record is the durable retry source: pump reconciliation re-adds the
  // missing FIFO entry without another Agent call.
  await host.waitFor(() => host.storage.records('trees').find(tree => tree.treeId === root.id).queue.length === 1)
  const tree = host.storage.records('trees').find(item => item.treeId === root.id)
  assert.equal(tree.queue[0].delegationId, 'd-2')
  assert.equal(tree.queue[0].kind, 'new')

  host.settleActivation(0, completed('holder done'))
  await host.waitFor(() => host.storage.records('delegations').find(item => item.delegationId === 'd-2').status === 'running')
  assert.equal(host.storage.records('delegations').find(item => item.delegationId === 'd-2').member.name, 'queued')
})
