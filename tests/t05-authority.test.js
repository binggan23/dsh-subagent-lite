import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, loadedHost, notificationText } from './support.js'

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

function roleFile({ name, tools = ['read'] }) {
  return ['---', `name: ${name}`, `description: The ${name} role.`, `tools: ${JSON.stringify(tools)}`, '---', '', 'Role body.'].join('\n')
}

async function boundRoleHost() {
  const host = await loadedHost({ teams: true })
  host.setRoleFile('project', 'board-role.md', roleFile({ name: 'board-role' }))
  const roles = await host.callTool('AgentControl', { action: 'roles' }, host.root)
  const role = roles.roles.find(item => item.name === 'board-role' && item.source === 'project')
  await host.ctx.subagentLite.approveRoleTrust({ roleName: 'board-role', fingerprint: role.fingerprint, projectRoot: host.projectRoot, approvedBy: 'user' })
  const receipt = await host.callTool('Agent', {
    role: 'board-role',
    lifetime: 'temporary',
    task: 'Bound role work.',
    task_id: 'task-1',
    name: 'bound-role-worker',
  }, host.root)
  return { host, receipt, child: host.activations[0].child }
}

test('a bound member completes its authorized task natively, which unlocks downstream without Lead acceptance', async () => {
  const host = await loadedHost({ teams: true, capacityLimit: 2 })
  const root = host.root
  host.addTask({ id: 'task-2', subject: 'review', blockedBy: ['task-1'] })
  const waiting = await host.callTool('Agent', { ...AGENT_ARGS, task_id: 'task-2', name: 'reviewer' }, root)
  assert.equal(waiting.status, 'waiting-dependency')
  const first = await host.callTool('Agent', { ...TASK_ARGS, name: 'developer' }, root)
  assert.equal(first.status, 'running')
  const developer = host.activations[0].child
  assert.equal(host.visibleToolNames(developer).includes('team_task_update'), true)
  assert.equal(host.visibleToolNames(developer).includes('team_task_get'), true)

  const read = await host.callTool('team_task_get', { task_id: 'task-1' }, developer)
  assert.equal(read.id, 'task-1')
  assert.equal(read.revision, 2)
  assert.equal(read.owner, 'developer')
  const completed = await host.callTool('team_task_update', {
    task_id: 'task-1',
    expected_revision: 2,
    action: 'complete',
  }, developer)
  assert.equal(completed.status, 'completed')
  assert.equal(completed.revision, 3)

  await host.waitFor(() => recordOf(host, waiting.delegation_id).status === 'running')
  const reviewer = recordOf(host, waiting.delegation_id)
  assert.equal(reviewer.member.name, 'reviewer')
  assert.equal(host.getTask('task-2').ownerId, reviewer.childSessionId, 'the downstream member claims its own task')
  assert.equal(recordOf(host, first.delegation_id).status, 'running', 'no Lead acceptance was needed to unlock the dependency')
  assert.equal(host.notifications.length, 0, 'a native completion is not a result acceptance or a return')

  // The task board state stays real: completed, owner still the member.
  assert.equal(host.getTask('task-1').ownerId, first.child_session_id)
  assert.equal(host.getTask('task-1').status, 'completed')
})

test('a bound member can only complete its authorized task, never target other tasks or expand board authority', async () => {
  const host = await loadedHost({ teams: true })
  const root = host.root
  host.addTask({ id: 'task-2', subject: 'other work' })
  const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'bound-worker' }, root)
  const child = host.activations[0].child
  const task2Before = host.getTask('task-2')
  const task1Before = host.getTask('task-1')
  const updatesBefore = host.taskUpdates.length

  // Another member's task: complete is refused before any native write.
  await expectDenied(host.callTool('team_task_update', {
    task_id: 'task-2',
    expected_revision: task2Before.revision,
    action: 'complete',
  }, child), 'TASK_TOOL_DENIED', /authorized|task-1/i)

  // Every other board action on its own task is refused as well.
  for (const action of ['claim', 'release', 'edit', 'set_dependencies', 'reopen', 'delete', 'reassign']) {
    const current = host.getTask('task-1')
    const args = {
      task_id: 'task-1',
      expected_revision: current.revision,
      action,
      ...(action === 'reassign' ? { owner: 'other-worker' } : {}),
      ...(action === 'set_dependencies' ? { blocked_by: ['task-2'] } : {}),
      ...(action === 'edit' ? { subject: 'rewritten by the worker' } : {}),
    }
    await expectDenied(host.callTool('team_task_update', args, child), 'TASK_TOOL_DENIED', /not allowed|complete/i)
    await expectDenied(host.callToolBypassingMask('team_task_update', args, child), 'TASK_TOOL_DENIED', /not allowed|complete/i)
  }
  assert.equal(host.taskUpdates.length, updatesBefore, 'no disallowed action reached the native board writer')
  assert.deepEqual(host.getTask('task-2'), task2Before, 'the other task is untouched')
  assert.deepEqual(host.getTask('task-1'), task1Before, 'the authorized task is untouched')
  assert.equal(host.getTask('task-1').revision, 2)

  // It also cannot create tasks or interrupt other members.
  for (const name of ['team_task_create', 'interrupt_agent', 'Agent']) {
    assert.equal(host.visibleToolNames(child).includes(name), false, `${name} is hidden`)
  }
  await expectDenied(host.callToolBypassingMask('team_task_create', { subject: 'x', description: 'y' }, child), 'ROLE_MANAGEMENT_DENIED', /management|delegation/i)
  await expectDenied(host.callTool('AgentControl', { action: 'status' }, child), 'LEAD_ONLY', /Lead|tree root/i)
})

test('an unbound role-managed subagent still has no board update authority, but board reads stay available', async () => {
  const host = await loadedHost({ teams: true })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'plain-worker' }, host.root)
  assert.equal(receipt.status, 'running')
  const child = host.activations[0].child
  assert.equal(host.visibleToolNames(child).includes('team_task_update'), false)
  assert.equal(host.visibleToolNames(child).includes('team_task_get'), true, 'team_task_get is read-only collaboration')
  const task = await host.callTool('team_task_get', { task_id: 'task-1' }, child)
  assert.equal(task.id, 'task-1')
  await expectDenied(host.callToolBypassingMask('team_task_update', {
    task_id: 'task-1',
    expected_revision: task.revision,
    action: 'complete',
  }, child), 'ROLE_MANAGEMENT_DENIED', /management|delegation/i)
  assert.equal(host.getTask('task-1').revision, 1)
})

test('returning the task while the member is still live blocks its business work and reports, without reclaiming', async () => {
  const host = await loadedHost({ teams: true })
  const receipt = await host.callTool('Agent', { ...TASK_ARGS, name: 'bound-worker' }, host.root)
  const child = host.activations[0].child
  assert.equal((await host.callTool('read', {}, child)).ok, true)

  // The Lead/another scheduler returns the task to unowned pending.
  host.updateTask('task-1', { status: 'pending', ownerId: null })
  await expectDenied(host.callTool('read', {}, child), 'TASK_AUTHORIZATION_LOST', /no longer owned|returned/i)
  await expectDenied(host.callToolBypassingMask('write', {}, child), 'TASK_AUTHORIZATION_LOST', /no longer (owned|authorizes)/i)
  assert.equal(host.visibleToolNames(child).includes('team_task_update'), false, 'board updates are hidden once the task authorization is lost')
  await expectDenied(host.callToolBypassingMask('team_task_update', {
    task_id: 'task-1',
    expected_revision: host.getTask('task-1').revision,
    action: 'complete',
  }, child), 'TASK_AUTHORIZATION_LOST', /no longer owned|returned|no longer authorizes/i)
  assert.equal(host.sideEffects.writes, 0, 'old work did not touch the workspace')
  assert.equal(host.getTask('task-1').ownerId ?? null, null, 'the task was not reclaimed')
  assert.equal(host.getTask('task-1').status, 'pending')
  await host.waitFor(() => host.notifications.length === 1)
  const text = notificationText(host.notifications[0])
  assert.match(text, /task-1/)
  assert.match(text, /not reclaimed/i)
  assert.match(text, /inbox/i)
  const record = recordOf(host, receipt.delegation_id)
  assert.equal(record.taskBlocks.length, 1)
  assert.equal(record.taskBlocks[0].taskId, 'task-1')
  assert.equal(record.taskBlocks[0].code, 'TASK_AUTHORIZATION_LOST')
  assert.equal(record.evidence.some(entry => entry.kind === 'task-work-blocked'), true)
})

test('a task reassigned to another member blocks the old member and keeps the new owner', async () => {
  const host = await loadedHost({ teams: true })
  await host.callTool('Agent', { ...TASK_ARGS, name: 'old-worker' }, host.root)
  const child = host.activations[0].child
  const other = host.addSubagent({ parent: host.root, name: 'new-worker' })
  host.updateTask('task-1', { ownerId: other.id, status: 'in_progress' })
  await expectDenied(host.callTool('read', {}, child), 'TASK_AUTHORIZATION_LOST', /another member|no longer owned/i)
  assert.equal(host.getTask('task-1').ownerId, other.id)
  assert.equal(host.sideEffects.businessCalls, 0)
  await host.waitFor(() => host.notifications.length === 1)
  assert.match(notificationText(host.notifications[0]), /no longer authorized/i)
})

test('a task completed or made unverifiable while the member runs blocks business work and reports once', async () => {
  const host = await loadedHost({ teams: true })
  await host.callTool('Agent', { ...TASK_ARGS, name: 'bound-worker' }, host.root)
  const child = host.activations[0].child
  host.completeTask('task-1')
  await expectDenied(host.callTool('read', {}, child), 'TASK_AUTHORIZATION_LOST', /completed/i)
  await host.waitFor(() => host.notifications.length === 1)
  assert.match(notificationText(host.notifications[0]), /task-1/)
  // A second attempt does not spam the Lead.
  await expectDenied(host.callTool('read', {}, child), 'TASK_AUTHORIZATION_LOST', /completed|authorization/i)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.notifications.length, 1, 'the blocked old work is reported once')

  const disabled = await loadedHost({ teams: true })
  await disabled.callTool('Agent', { ...TASK_ARGS, name: 'bound-worker' }, disabled.root)
  const child2 = disabled.activations[0].child
  disabled.setTeamsEnabled(false)
  await expectDenied(disabled.callTool('read', {}, child2), 'TASK_AUTHORIZATION_UNVERIFIED', /verif|team/i)
  await disabled.waitFor(() => disabled.notifications.length === 1)
  assert.equal(disabled.sideEffects.businessCalls, 0)
})

test('a deleted, invalid or untrusted role denies the bound member its board completion', async () => {
  const cases = [
    {
      name: 'deleted',
      invalidate: (host) => host.deleteRoleFile('project', 'board-role.md'),
      pattern: /no longer available|deleted|invalid|untrusted/i,
    },
    {
      name: 'invalid',
      invalidate: (host) => host.setRoleFile('project', 'board-role.md', roleFile({ name: 'board-role', tools: ['telepathy'] })),
      pattern: /no longer available|invalid|not available/i,
    },
    {
      name: 'untrusted',
      invalidate: (host) => host.ctx.subagentLite.revokeRoleTrust({ roleName: 'board-role', projectRoot: host.projectRoot }),
      pattern: /no longer available|untrusted|trust/i,
    },
  ]
  for (const entry of cases) {
    const { host, child } = await boundRoleHost()
    assert.equal(host.visibleToolNames(child).includes('team_task_update'), true)
    await host.callTool('read', {}, child)
    entry.invalidate(host)
    const args = { task_id: 'task-1', expected_revision: 2, action: 'complete' }
    await expectDenied(host.callTool('team_task_update', args, child), 'ROLE_TOOL_DENIED', entry.pattern)
    await expectDenied(host.callToolBypassingMask('team_task_update', args, child), 'ROLE_TOOL_DENIED', entry.pattern)
    assert.equal(host.getTask('task-1').status, 'in_progress', `${entry.name}: the task was not completed`)
    assert.equal(host.getTask('task-1').revision, 2, `${entry.name}: no board write happened`)
    assert.equal(host.getTask('task-1').ownerId, child.id)
    assert.equal(host.taskUpdates.filter(update => update.action === 'complete').length, 0)
    await expectDenied(host.callToolBypassingMask('read', {}, child), 'ROLE_TOOL_DENIED', /role|no longer available/i)
  }
})
