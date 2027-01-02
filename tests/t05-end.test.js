import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, completed, failed, loadedHost, notificationText } from './support.js'

const TASK_ARGS = {
  role: 'general-purpose',
  lifetime: 'temporary',
  task: 'Work on the shared task.',
  task_id: 'task-1',
}

function recordOf(host, delegationId) {
  return host.storage.records('delegations').find(record => record.delegationId === delegationId)
}

async function expectDenied(action, code, pattern) {
  await assert.rejects(action, (error) => {
    assert.equal(error.code, code)
    if (pattern !== undefined) assert.match(error.message, pattern)
    return true
  })
}

test('a normal end with an in-progress task reminds the Lead once and never auto-completes or returns it', async () => {
  const host = await loadedHost({ teams: true })
  const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'bound-worker' }, host.root)
  const child = host.activations[0].child
  host.settleActivation(0, completed('done with the work, task still open'))

  await host.waitFor(() => host.notifications.length === 1)
  const text = notificationText(host.notifications[0])
  assert.match(text, /d-1/)
  assert.match(text, /Still in progress/i)
  assert.match(text, /task-1/)
  assert.match(text, /not auto-completed|not returned/i)
  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.status, 'pending-acceptance')
  assert.equal(record.result.outcome, 'success')
  assert.equal(record.openTasks.length, 1)
  assert.equal(record.openTasks[0].taskId, 'task-1')
  assert.equal(record.taskReturns.length, 0)
  const task = host.getTask('task-1')
  assert.equal(task.status, 'in_progress', 'the task is not auto-completed')
  assert.equal(task.ownerId, receipt.child_session_id, 'the task is not auto-returned')
  assert.equal(host.taskUpdates.some(update => update.action === 'release'), false)

  // A late duplicate end cannot deliver a second reminder or result.
  host.emitNativeEnd({ runId: host.activations[0].runId, id: child.id, stopReason: 'completed' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.notifications.length, 1)

  // Accepting the result is not a board action and keeps the real task state.
  const before = { task: JSON.stringify(host.getTask('task-1')), updates: host.taskUpdates.length }
  const accept = await host.callTool('AgentControl', {
    action: 'accept',
    delegation_id: receipt.delegation_id,
    result_version: 1,
  }, host.root)
  assert.equal(accept.state, 'accepted')
  assert.equal(JSON.stringify(host.getTask('task-1')), before.task, 'accept did not mutate the board')
  assert.equal(host.taskUpdates.length, before.updates)
  assert.equal(host.getTask('task-1').status, 'in_progress')
})

test('a normal end after the member completed its task has no open-task reminder', async () => {
  const host = await loadedHost({ teams: true })
  const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'bound-worker' }, host.root)
  const child = host.activations[0].child
  await host.callTool('team_task_update', {
    task_id: 'task-1',
    expected_revision: 2,
    action: 'complete',
  }, child)
  host.settleActivation(0, completed('task complete'))
  await host.waitFor(() => host.notifications.length === 1)
  const text = notificationText(host.notifications[0])
  assert.equal(/Still in progress/i.test(text), false)
  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.status, 'pending-acceptance')
  assert.equal(record.openTasks.length, 0)
  assert.equal(record.taskReturns.length, 0)
  assert.equal(host.getTask('task-1').status, 'completed')
  assert.equal(host.getTask('task-1').ownerId, receipt.child_session_id)
  assert.equal(host.taskUpdates.some(update => update.action === 'release'), false)
})

test('handoff ending an execution keeps task ownership and never returns the task', async () => {
  const host = await loadedHost({ teams: true })
  const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'bound-worker' }, host.root)
  const child = host.activations[0].child
  const handoff = await host.callTool('AgentControl', { action: 'handoff', question: 'Pick A or B?' }, child)
  assert.equal(handoff.state, 'waiting-lead')
  assert.equal(host.notifications.length, 1, 'the handoff question is the single notification')
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => recordOf(host, receipt.delegation_id).execution.endedAt !== null)
  await new Promise(resolve => setImmediate(resolve))
  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.status, 'waiting-lead')
  assert.equal(record.result.version, 0)
  assert.equal(record.taskReturns.length, 0)
  assert.equal(record.openTasks.length, 0)
  assert.equal(host.getTask('task-1').status, 'in_progress')
  assert.equal(host.getTask('task-1').ownerId, receipt.child_session_id)
  assert.equal(host.taskUpdates.some(update => update.action === 'release'), false)
  assert.equal(host.notifications.length, 1, 'handoff end adds no reminder or return report')
})

test('requested stopping with an aborted end does not return the task', async () => {
  const host = await loadedHost({ teams: true })
  const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'bound-worker' }, host.root)
  const stop = await host.callTool('AgentControl', {
    action: 'stop',
    delegation_id: receipt.delegation_id,
    execution_id: receipt.execution_id,
  }, host.root)
  assert.equal(stop.status, 'stopping')
  const runId = host.activations[0].runId
  host.emitNativeEnd({ runId, id: receipt.child_session_id, stopReason: 'aborted' })
  await host.waitFor(() => recordOf(host, receipt.delegation_id).status === 'failed')
  await new Promise(resolve => setImmediate(resolve))
  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.result.stopReason, 'aborted')
  assert.equal(record.result.failureKind ?? null, null, 'an aborted stop is not a terminal failure kind')
  assert.equal(record.taskReturns.length, 0)
  assert.equal(host.getTask('task-1').status, 'in_progress', 'requested stopping keeps ownership')
  assert.equal(host.getTask('task-1').ownerId, receipt.child_session_id)
  assert.equal(host.taskUpdates.some(update => update.action === 'release'), false)
  assert.equal(host.notifications.length, 1)
  assert.equal(/Task return attempt/i.test(notificationText(host.notifications[0])), false)
})

test('aborting a foreground wait does not return the task; the later normal end only reminds', async () => {
  const host = await loadedHost({ teams: true })
  const controller = new AbortController()
  const pending = host.callTool('Agent', { ...TASK_ARGS, name: 'fg-worker', run_in_background: false }, host.root, { signal: controller.signal })
  await host.waitFor(() => host.activations.length === 1)
  const child = host.activations[0].child
  controller.abort()
  const receipt = await pending
  assert.match(receipt.message, /interrupted/i)
  assert.equal(host.getTask('task-1').ownerId, child.id)
  assert.equal(host.getTask('task-1').status, 'in_progress')

  host.settleActivation(0, completed('still working, wait ended'))
  await host.waitFor(() => host.notifications.length === 1)
  const record = host.storage.records('delegations')[0]
  assert.equal(record.status, 'pending-acceptance')
  assert.equal(record.taskReturns.length, 0)
  assert.equal(host.getTask('task-1').ownerId, child.id, 'the task was not returned by the cancelled foreground wait')
  assert.equal(host.taskUpdates.some(update => update.action === 'release'), false)
  assert.match(notificationText(host.notifications[0]), /Still in progress/i)
})

test('closing a failed claim never mutates the native board', async () => {
  const host = await loadedHost({ teams: true })
  const hold = host.holdNextTaskUpdate()
  const pending = host.callTool('Agent', { ...TASK_ARGS, name: 'bound-worker' }, host.root)
  await host.waitFor(() => host.activations.length === 1)
  const other = host.addSubagent({ parent: host.root, name: 'other-worker' })
  host.claimTask('task-1', other)
  hold.release()
  const receipt = await pending
  assert.equal(receipt.status, 'failed')

  const before = { task: JSON.stringify(host.getTask('task-1')), updates: host.taskUpdates.length }
  const close = await host.callTool('AgentControl', {
    action: 'close',
    delegation_id: receipt.delegation_id,
    result_version: 1,
  }, host.root)
  assert.equal(close.state, 'closed')
  assert.equal(close.status, 'in-retention')
  assert.equal(JSON.stringify(host.getTask('task-1')), before.task, 'close did not complete or return the task')
  assert.equal(host.taskUpdates.length, before.updates)
  assert.equal(host.getTask('task-1').ownerId, other.id)
})

test('a terminal Lite failure with a task returns the task before notifying, keeping the real failure', async () => {
  const host = await loadedHost({ teams: true })
  const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'bound-worker' }, host.root)
  host.settleActivation(0, failed('provider failed after retries'))
  await host.waitFor(() => host.notifications.length === 1)
  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.status, 'failed')
  assert.equal(record.result.stopReason, 'error')
  assert.equal(record.result.failureKind, 'error')
  assert.equal(record.taskReturns.length, 1)
  assert.equal(record.taskReturns[0].taskId, 'task-1')
  assert.equal(record.taskReturns[0].outcome, 'returned')
  const task = host.getTask('task-1')
  assert.equal(task.status, 'pending')
  assert.equal(task.ownerId ?? null, null)
  const text = notificationText(host.notifications[0])
  assert.match(text, /Task return attempt/i)
  assert.match(text, /task-1: returned/)
  assert.match(text, /nothing was rerun or rolled back/i)
  assert.equal(record.result.diagnostic, 'provider failed after retries')

  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: receipt.delegation_id }, host.root)
  assert.equal(result.state, 'final')
  assert.equal(result.task_returns.length, 1)
  assert.equal(result.task_returns[0].taskId, 'task-1')
  assert.equal(result.task_returns[0].outcome, 'returned')
  for (const key of ['taskId', 'revision', 'outcome', 'reason', 'at', 'evidence']) {
    assert.equal(Object.hasOwn(result.task_returns[0], key), true, `task_returns item has ${key}`)
  }
})

test('a foreground terminal failure returns the itemized task return in its one tool receipt', async () => {
  const host = await loadedHost({ teams: true })
  const pending = host.callTool('Agent', { ...TASK_ARGS, name: 'fg-worker', run_in_background: false }, host.root)
  await host.waitFor(() => host.activations.length === 1)
  host.settleActivation(0, failed('foreground failure'))
  const receipt = await pending
  assert.equal(receipt.background, false)
  assert.equal(receipt.status, 'failed')
  assert.equal(receipt.outcome, 'failure')
  assert.equal(receipt.task_returns.length, 1)
  assert.equal(receipt.task_returns[0].taskId, 'task-1')
  assert.equal(receipt.task_returns[0].outcome, 'returned')
  assert.equal(host.notifications.length, 0, 'the tool receipt is the single terminal delivery')
  assert.equal(host.getTask('task-1').status, 'pending')
  assert.equal(host.getTask('task-1').ownerId ?? null, null)
  const rendered = host.renderTool('Agent', { ...TASK_ARGS, name: 'fg-worker', run_in_background: false }, receipt)
    .map(block => block.text).join('\n')
  assert.match(rendered, /Task return task-1: returned/)
  assert.match(rendered, /foreground failure/)
})

test('a later execution replaces the open-task reminder and never reports a stale in-progress task', async () => {
  const host = await loadedHost({ teams: true })
  const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'bound-worker' }, host.root)
  const child = host.activations[0].child
  host.settleActivation(0, completed('first pass with an open task'))
  await host.waitFor(() => host.notifications.length === 1)
  assert.equal(recordOf(host, receipt.delegation_id).openTasks.length, 1)
  assert.match(notificationText(host.notifications[0]), /Still in progress/i)

  const resumed = await host.callTool('AgentControl', {
    action: 'resume',
    delegation_id: receipt.delegation_id,
    message: 'finish the task',
  }, host.root)
  assert.equal(resumed.state, 'running')
  assert.deepEqual(recordOf(host, receipt.delegation_id).openTasks, [], 'a new execution clears the previous reminder')
  await host.callTool('team_task_update', {
    task_id: 'task-1',
    expected_revision: 2,
    action: 'complete',
  }, child)
  host.settleActivation(1, completed('second pass after completion'))
  await host.waitFor(() => host.notifications.length === 2)

  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.status, 'pending-acceptance')
  assert.deepEqual(record.openTasks, [], 'the second normal end persists an empty open-task list')
  assert.equal(record.taskReturns.length, 0)
  const text = notificationText(host.notifications[1])
  assert.equal(/Still in progress/i.test(text), false, 'no stale open-task reminder')
  assert.equal(/task-1@r/i.test(text), false)
  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: receipt.delegation_id }, host.root)
  assert.equal(result.open_tasks, undefined)
  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: receipt.delegation_id }, host.root)
  assert.equal(status.delegation.open_tasks, undefined)
})
