import test from 'node:test'
import assert from 'node:assert/strict'
import {
  UI_GROUP_ORDER,
  delegationEntry,
  groupOf,
  roleUiEntry,
  treeCollection,
  trustChangeOf,
  trustEntry,
  waitKindOf,
} from '../src/core/ui-view.js'
import { cleanupEligibility, endedCleanupTargets, isUnresolved } from '../src/core/cleanup.js'
import { STATUS, createDelegationRecord } from '../src/core/model.js'

const AT = 1_700_000_000_000

function record(overrides = {}) {
  const base = createDelegationRecord({
    delegationId: overrides.delegationId ?? 'd-1',
    treeId: overrides.treeId ?? 'root-1',
    role: { name: overrides.role ?? 'general-purpose', source: 'builtin', description: 'General purpose', trust: 'builtin' },
    lifetime: overrides.lifetime ?? 'temporary',
    request: { name: null, inheritContext: false, runInBackground: true },
    task: { text: overrides.text ?? 'Do the work', teamTaskId: overrides.teamTaskId ?? null, revision: overrides.revision ?? null },
    executionId: overrides.executionId ?? null,
    at: AT,
  })
  const merged = { ...base, ...overrides }
  // Deep-merge the sub-objects the tests tweak.
  merged.member = { ...base.member, ...(overrides.member ?? {}) }
  merged.execution = { ...base.execution, ...(overrides.execution ?? {}) }
  merged.delivery = { ...base.delivery, ...(overrides.delivery ?? {}) }
  merged.result = { ...base.result, ...(overrides.result ?? {}) }
  merged.retention = { ...base.retention, ...(overrides.retention ?? {}) }
  merged.watchdog = { ...base.watchdog, ...(overrides.watchdog ?? {}) }
  return merged
}

test('every record lands in exactly one deterministic group', () => {
  const cases = [
    [{ status: STATUS.NEEDS_VERIFICATION }, 'verify'],
    [{ status: STATUS.PENDING_VALIDATION }, 'waiting'],
    [{ status: STATUS.ACCEPTED }, 'waiting'],
    [{ status: STATUS.WAITING_DEPENDENCY }, 'waiting'],
    [{ status: STATUS.WAITING_CAPACITY }, 'waiting'],
    [{ status: STATUS.FROZEN }, 'waiting'],
    [{ status: STATUS.WAITING_LEAD }, 'waiting'],
    [{ status: STATUS.STARTING }, 'running'],
    [{ status: STATUS.RUNNING }, 'running'],
    [{ status: STATUS.STOPPING }, 'running'],
    [{ status: STATUS.PENDING_ACCEPTANCE }, 'review'],
    [{ status: STATUS.FAILED }, 'review'],
    [{ status: STATUS.CLOSED }, 'handled'],
    [{ status: STATUS.ACCEPTED_RESULT }, 'handled'],
    [{ status: STATUS.IN_RETENTION }, 'handled'],
    [{ status: STATUS.RECLAIMED }, 'handled'],
  ]
  for (const [overrides, expected] of cases) {
    const entry = record(overrides)
    assert.equal(groupOf(entry), expected, `${entry.status} should group as ${expected}`)
    assert.equal(UI_GROUP_ORDER.includes(groupOf(entry)), true)
  }
})

test('a failed record with a Lead closure is handled, without one it needs review', () => {
  const open = record({ status: STATUS.FAILED, result: { version: 1, outcome: 'failure', stopReason: 'error' } })
  assert.equal(groupOf(open), 'review')
  const closed = record({
    status: STATUS.FAILED,
    result: { version: 1, outcome: 'failure', stopReason: 'error' },
    closure: { resultVersion: 1, closedAt: AT, closedBy: 'lead' },
  })
  assert.equal(groupOf(closed), 'handled')
})

test('unknown delivery, gated recovery and task conflicts always need checking', () => {
  const unknownDelivery = record({ status: STATUS.RUNNING, delivery: { state: 'unknown' } })
  assert.equal(groupOf(unknownDelivery), 'verify')
  assert.equal(waitKindOf(unknownDelivery), 'delivery-unknown')

  const unknownNotification = record({ status: STATUS.IN_RETENTION, result: { version: 1, outcome: 'success', notification: 'unknown' } })
  assert.equal(groupOf(unknownNotification), 'verify')

  const gated = record({ status: STATUS.ACCEPTED, recovery: { category: 'possibly-executed', state: 'needs-verification', requires: 'item-verification', verify: [] } })
  assert.equal(groupOf(gated), 'verify')

  const conflict = record({ status: STATUS.FAILED, taskReturns: [{ taskId: 'task-1', outcome: 'conflict', reason: 'reassigned' }] })
  assert.equal(groupOf(conflict), 'verify')

  const blocked = record({ status: STATUS.RUNNING, taskBlocks: [{ taskId: 'task-1', reason: 'authorization lost' }] })
  assert.equal(groupOf(blocked), 'verify')
})

test('a queued request never shows fabricated members, sessions or executions', () => {
  const queued = record({ status: STATUS.WAITING_CAPACITY, waitReason: { kind: 'waiting-capacity', since: AT, readyAt: AT + 5 } })
  const entry = delegationEntry(queued, { queue: [{ delegationId: 'd-1', readyAt: AT }, { delegationId: 'd-2', readyAt: AT + 5 }] })
  assert.equal(entry.group, 'waiting')
  assert.equal(entry.wait_kind, 'capacity')
  assert.equal(entry.queue_position, 1)
  assert.equal(Object.hasOwn(entry, 'member_name'), false)
  assert.equal(Object.hasOwn(entry, 'child_session_id'), false)
  assert.equal(Object.hasOwn(entry, 'execution_id'), false)
  assert.equal(Object.hasOwn(entry, 'session'), false)
  assert.equal(entry.can.cancel, true)
  assert.equal(entry.can.stop, false)
})

test('wait reasons are text-distinguishable ids, not one generic error', () => {
  assert.equal(waitKindOf(record({ status: STATUS.WAITING_DEPENDENCY })), 'dependency')
  assert.equal(waitKindOf(record({ status: STATUS.WAITING_CAPACITY })), 'capacity')
  assert.equal(waitKindOf(record({ status: STATUS.FROZEN })), 'frozen')
  assert.equal(waitKindOf(record({ status: STATUS.WAITING_LEAD })), 'lead')
  assert.equal(waitKindOf(record({ status: STATUS.STOPPING })), 'stop-pending')
  assert.equal(waitKindOf(record({ status: STATUS.FAILED })), 'failure')
  assert.equal(waitKindOf(record({ status: STATUS.CLOSED })), 'closed')
  const cancelled = record({ status: STATUS.CLOSED })
  cancelled.cancelled = { at: AT, by: 'user' }
  assert.equal(waitKindOf(cancelled), 'cancelled')
  const gated = record({ status: STATUS.NEEDS_VERIFICATION })
  assert.equal(waitKindOf(gated), 'recovery')
})

test('a real child session is only openable when it exists and is accessible', () => {
  const running = record({
    status: STATUS.RUNNING,
    childSessionId: 'child-1',
    member: { name: 'worker' },
    execution: { id: 'r-1-1', attempt: 1 },
  })
  const openable = delegationEntry(running, { sessionAccess: () => ({ real: true, accessible: true }) })
  assert.equal(openable.child_session_id, 'child-1')
  assert.deepEqual(openable.session, { id: 'child-1', real: true, accessible: true, openable: true })
  const hidden = delegationEntry(running, { sessionAccess: () => ({ real: true, accessible: false }) })
  assert.equal(hidden.session.openable, false)
  const missing = delegationEntry(running)
  assert.equal(missing.session.openable, false)
  assert.equal(missing.session.real, false)
})

test('a stop request is only offered for the exact running execution', () => {
  const running = record({ status: STATUS.RUNNING, childSessionId: 'child-1', execution: { id: 'r-1-1', attempt: 1 } })
  assert.deepEqual(delegationEntry(running).can, { cancel: false, stop: true })
  const stopping = record({ status: STATUS.STOPPING, childSessionId: 'child-1', execution: { id: 'r-1-1', attempt: 1 }, stop: { executionId: 'r-1-1', requestedAt: AT, requestedBy: 'lead' } })
  const entry = delegationEntry(stopping)
  assert.equal(entry.can.stop, false, 'a stopping execution does not offer a duplicate stop')
  assert.equal(entry.wait_kind, 'stop-pending')
  assert.equal(entry.group, 'running', 'stopping still occupies a slot and stays in the running group')
})

test('a started execution never offers cancel (cancel does not become stop)', () => {
  const accepted = record({ status: STATUS.ACCEPTED })
  assert.equal(delegationEntry(accepted).can.cancel, true)
  const starting = record({ status: STATUS.STARTING, execution: { id: 'r-1-1', attempt: 1 } })
  assert.equal(delegationEntry(starting).can.cancel, false)
  const running = record({ status: STATUS.RUNNING, childSessionId: 'child-1', execution: { id: 'r-1-1', attempt: 1 } })
  assert.equal(delegationEntry(running).can.cancel, false)
})

test('tree collection groups once, counts the full set and caps items per group', () => {
  const records = [
    record({ delegationId: 'd-1', status: STATUS.RUNNING, childSessionId: 'c1' }),
    record({ delegationId: 'd-2', status: STATUS.WAITING_DEPENDENCY }),
    record({ delegationId: 'd-3', status: STATUS.PENDING_ACCEPTANCE, result: { version: 1, outcome: 'success' } }),
    record({ delegationId: 'd-4', status: STATUS.RECLAIMED, result: { version: 1, outcome: 'success' } }),
    record({ delegationId: 'd-5', status: STATUS.NEEDS_VERIFICATION }),
  ]
  const view = treeCollection(records, { leadSteps: 3 })
  assert.deepEqual(view.counts, { verify: 1, running: 1, waiting: 1, review: 1, handled: 1, total: 5 })
  const seen = view.groups.flatMap(group => group.items.map(item => item.delegation_id))
  assert.deepEqual(seen.sort(), ['d-1', 'd-2', 'd-3', 'd-4', 'd-5'])
  assert.deepEqual(view.groups.map(group => group.id), ['verify', 'running', 'waiting', 'review', 'handled'])

  const capped = treeCollection(Array.from({ length: 7 }, (_, index) => record({
    delegationId: `d-${index + 1}`,
    status: STATUS.WAITING_CAPACITY,
  })), { limits: { ...{ items_per_group: 3 } } })
  const waiting = capped.groups.find(group => group.id === 'waiting')
  assert.equal(waiting.items.length, 3)
  assert.equal(waiting.total, 7)
  assert.equal(capped.counts.waiting, 7)
  assert.equal(capped.truncated, true)
})

test('roles expose read-only source, effective config and body, and a trust diff', () => {
  const role = {
    name: 'reviewer',
    description: 'Review changes',
    source: 'project',
    available: false,
    effective: false,
    trust: 'stale',
    fingerprint: 'fp-new',
    bodyDigest: 'body-new',
    instructions: '# Rule\nCheck the diff.',
    scope: {
      tools: { mode: 'list', names: ['read', 'grep', 'bash'] },
      skills: { mode: 'list', names: ['lint'] },
      preload: ['lint'],
      model: 'anthropic/claude',
      thinking: 'high',
      maxSteps: 20,
      skillSources: { lint: 'project-skills' },
    },
    approval: {
      fingerprint: 'fp-old',
      bodyDigest: 'body-old',
      approvedAt: AT,
      scope: {
        tools: { mode: 'list', names: ['read', 'grep'] },
        skills: { mode: 'list', names: ['lint'] },
        preload: [],
        model: 'anthropic/claude',
        thinking: 'high',
        maxSteps: 20,
        skillSources: { lint: 'user-skills' },
      },
    },
  }
  const entry = roleUiEntry(role)
  assert.equal(entry.name, 'reviewer')
  assert.equal(entry.source, 'project')
  assert.equal(entry.fingerprint, 'fp-new')
  assert.equal(entry.body.includes('Check the diff'), true)
  assert.deepEqual(entry.config.tools, { mode: 'list', names: ['read', 'grep', 'bash'] })
  assert.equal(entry.config.max_steps, 20)
  assert.equal(entry.approved.fingerprint, 'fp-old')

  const change = trustChangeOf(role)
  const kinds = change.changes.map(item => item.kind)
  assert.equal(kinds.includes('body'), true)
  assert.equal(kinds.includes('tools_added'), true)
  assert.equal(kinds.includes('preload_added'), true)
  assert.equal(kinds.includes('skill_source'), true)
  assert.equal(change.changes.find(item => item.kind === 'tools_added').names.includes('bash'), true)
})

test('an unchanged trusted role has no trust diff to review', () => {
  const scope = { tools: { mode: 'list', names: ['read'] }, skills: { mode: 'inherit' }, preload: [], model: null, thinking: null, maxSteps: null, skillSources: {} }
  const role = {
    name: 'reviewer',
    source: 'project',
    available: true,
    effective: true,
    trust: 'trusted',
    bodyDigest: 'same',
    instructions: 'Body',
    scope,
    approval: { fingerprint: 'same', bodyDigest: 'same', approvedAt: AT, scope },
  }
  assert.equal(trustChangeOf(role), null)
})

test('cleanup is blocked while unresolved work, unknown delivery or security links exist', () => {
  const running = record({ delegationId: 'd-1', status: STATUS.RUNNING, childSessionId: 'c1' })
  const plan = cleanupEligibility({ records: [running], trust: [] })
  assert.equal(plan.eligible, false)
  assert.equal(plan.blocked.some(item => item.reason === 'unresolved-work'), true)
  assert.equal(plan.blocked.find(item => item.reason === 'unresolved-work').delegation_ids[0], 'd-1')
  assert.equal(plan.actions.all.allowed, false)

  const unknownDelivery = record({ delegationId: 'd-2', status: STATUS.RECLAIMED, delivery: { state: 'unknown' }, result: { version: 1, outcome: 'success' } })
  const second = cleanupEligibility({ records: [unknownDelivery], trust: [] })
  assert.equal(second.blocked.some(item => item.reason === 'delivery-unknown'), true)

  const security = record({ delegationId: 'd-3', status: STATUS.CLOSED, taskReturns: [{ taskId: 'task-1', outcome: 'unverified' }] })
  const third = cleanupEligibility({ records: [security], trust: [] })
  assert.equal(third.blocked.some(item => item.reason === 'security-association'), true)

  const storageDown = cleanupEligibility({ records: [], trust: [], storageOk: false })
  assert.equal(storageDown.blocked.some(item => item.reason === 'storage-unavailable'), true)
})

test('cleanup is allowed once every record is resolved and no security link remains', () => {
  const handled = record({ delegationId: 'd-1', status: STATUS.RECLAIMED, result: { version: 1, outcome: 'success', notification: 'received' } })
  const closed = record({
    delegationId: 'd-2',
    status: STATUS.CLOSED,
    result: { version: 1, outcome: 'failure', notification: 'received' },
    closure: { resultVersion: 1, closedAt: AT },
  })
  const plan = cleanupEligibility({ records: [handled, closed], trust: [{ projectId: '/p', roleName: 'reviewer' }] })
  assert.equal(plan.eligible, true)
  assert.deepEqual(plan.blocked, [])
  assert.equal(plan.actions.all.allowed, true)
  assert.equal(plan.removable.ended, 2)
  assert.equal(plan.removable.trust, 1)
  assert.deepEqual(endedCleanupTargets([handled, closed]).map(item => item.delegationId), ['d-1', 'd-2'])
})

test('ended cleanup keeps unresolved, unknown-delivery and security-linked records', () => {
  const resolved = record({ delegationId: 'd-1', status: STATUS.ACCEPTED_RESULT, result: { version: 1, outcome: 'success', notification: 'received' } })
  const pending = record({ delegationId: 'd-2', status: STATUS.PENDING_ACCEPTANCE, result: { version: 1, outcome: 'success' } })
  const unknown = record({ delegationId: 'd-3', status: STATUS.IN_RETENTION, delivery: { state: 'unknown' }, result: { version: 1, outcome: 'success' } })
  const targets = endedCleanupTargets([resolved, pending, unknown])
  assert.deepEqual(targets.map(item => item.delegationId), ['d-1'])
  assert.equal(isUnresolved(pending), true)
  assert.equal(isUnresolved(resolved), false)
})

test('trust entries carry the project and the reviewed change for the settings page', () => {
  const role = {
    name: 'reviewer',
    description: 'Reviews',
    source: 'project',
    available: false,
    effective: false,
    trust: 'stale',
    fingerprint: 'fp-new',
    bodyDigest: 'body-new',
    instructions: 'New body',
    scope: { tools: { mode: 'inherit' }, skills: { mode: 'inherit' }, preload: [], model: null, thinking: null, maxSteps: null, skillSources: {} },
    approval: {
      fingerprint: 'fp-old',
      bodyDigest: 'body-old',
      approvedAt: AT,
      scope: { tools: { mode: 'inherit' }, skills: { mode: 'inherit' }, preload: [], model: null, thinking: null, maxSteps: null, skillSources: {} },
    },
  }
  const entry = trustEntry(role, '/project')
  assert.equal(entry.project_id, '/project')
  assert.equal(entry.fingerprint, 'fp-new')
  assert.equal(entry.change.changes.some(item => item.kind === 'body'), true)
  assert.equal(entry.approved.fingerprint, 'fp-old')
})

test('a resume queued behind a running execution offers cancel but never offers a second stop', () => {
  const running = record({ status: STATUS.RUNNING, childSessionId: 'child-1', execution: { id: 'r-1-1', attempt: 1 } })
  assert.equal(delegationEntry(running).can.cancel, false, 'a bare running execution is not cancellable')
  const withQueue = record({ status: STATUS.RUNNING, childSessionId: 'child-1', execution: { id: 'r-1-1', attempt: 1 } })
  withQueue.resumeQueue = [{ requestId: 'q-1', message: 'do more', at: AT }]
  const entry = delegationEntry(withQueue)
  assert.equal(entry.can.cancel, true, 'the queued resume behind the execution can be withdrawn')
  assert.equal(entry.can.stop, true, 'the running execution can still be stopped separately')
  const stopping = record({ status: STATUS.STOPPING, childSessionId: 'child-1', execution: { id: 'r-1-1', attempt: 1 }, stop: { executionId: 'r-1-1', requestedAt: AT, requestedBy: 'lead' } })
  stopping.resumeQueue = [{ requestId: 'q-1', message: 'do more', at: AT }]
  const stoppingEntry = delegationEntry(stopping)
  assert.equal(stoppingEntry.can.cancel, true, 'a queued resume behind a stopping execution is still withdrawable')
  assert.equal(stoppingEntry.can.stop, false)
})

test('a reviewed result in its minimum retention is grouped as handled and labelled as retention', () => {
  const retained = record({
    status: STATUS.IN_RETENTION,
    result: { version: 1, outcome: 'success', stopReason: 'completed', returnedAt: AT },
    retention: { resultReturnedAt: AT, baseLeadStep: 0, minLeadSteps: 50, acceptedAt: AT + 1, closedAt: null, reclaimedAt: null },
    acceptance: { resultVersion: 1, acceptedAt: AT + 1, acceptedBy: 'lead' },
  })
  const entry = delegationEntry(retained, { leadSteps: 12 })
  assert.equal(entry.group, 'handled')
  assert.equal(entry.wait_kind, 'retention', 'the retention phase has its own text-distinguishable kind')
  assert.equal(entry.retention.state, 'pending')
  assert.equal(entry.retention.remaining_lead_steps, 38)
  assert.equal(entry.can.cancel, false)
  // A legacy record still sitting in accepted-result/closed keeps its labels.
  assert.equal(delegationEntry({ ...retained, status: STATUS.ACCEPTED_RESULT }).wait_kind, 'accepted-result')
  assert.equal(delegationEntry({ ...retained, status: STATUS.CLOSED }).wait_kind, 'closed')
})

test('a delegation entry carries preset protection and the Fork gap for the panel', () => {
  const protectedEntry = delegationEntry(record({
    preset: { state: 'protected', parentId: 'standard', presetId: 'lite:standard', reason: null },
  }))
  assert.equal(protectedEntry.preset_protection, true)
  assert.equal(protectedEntry.preset_state, 'protected')
  assert.equal(protectedEntry.preset_id, 'lite:standard')
  assert.equal(protectedEntry.fork_protection_warning, undefined, 'a Spawn is not a Fork')

  const unprotected = delegationEntry(record({
    delegationId: 'd-2',
    preset: { state: 'unprotected', parentId: null, presetId: null, reason: 'no agent-preset registry' },
  }))
  assert.equal(unprotected.preset_protection, false)
  assert.equal(unprotected.preset_state, 'unprotected')
  assert.match(unprotected.preset_unprotected_reason, /no agent-preset registry/)

  const fork = delegationEntry(record({
    delegationId: 'd-3',
    request: { name: null, inheritContext: true, runInBackground: true },
    preset: { state: 'fork-gap', parentId: null, presetId: null, reason: 'a Fork cannot carry a preset' },
  }))
  assert.equal(fork.preset_protection, false)
  assert.equal(fork.preset_state, 'fork-gap')
  assert.equal(fork.fork_protection_warning, true, 'the panel must be able to warn about the Fork gap')

  // A record written before this field existed carries no claim either way.
  const legacy = delegationEntry(record({ delegationId: 'd-4', preset: undefined }))
  assert.equal(legacy.preset_protection, undefined)
  assert.equal(legacy.fork_protection_warning, undefined)
})
