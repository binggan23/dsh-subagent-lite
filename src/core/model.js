/**
 * Delegation record model and storage schema for subagent-lite.
 *
 * Pure data + hand-written validation: no host imports and no runtime
 * dependencies. The domain spec mirrors the shape the host's `storageDomain`
 * consumes (`{ valueSchema: { parse(value) } }`), so it can be handed to
 * `ctx.storageDomain.open` directly.
 *
 * Forward compatibility: records carry `schemaVersion`; validators check every
 * field this version knows and deliberately ignore additional fields so later
 * tickets (roles/trust, queue, teams, retention) can add fields without a
 * migration or a version bump. A breaking change bumps `SCHEMA_VERSION` and
 * the domain version together.
 */
import { sha256Hex } from '../shared/digest.js'

/** Version stamped into every record this build writes. */
export const SCHEMA_VERSION = 1

/**
 * Storage domain identity. The host's UNIT_NAME_RE is /^[a-z][a-z0-9_]*$/, so
 * the human name `subagent-lite` is not a legal unit name; the domain uses
 * `subagent_lite` (see docs-internal/IMPLEMENTATION.md).
 */
export const DOMAIN_NAME = 'subagent_lite'
// Version 2 adds the `trust` table (role trust approvals); version 3 adds the
// `settings` table (Lite-owned queue/reminder limits); version 4 adds the
// `counters` table (per-tree Lead step counters for T07 retention). The record
// schemas themselves remain `schemaVersion: 1`, which every record carries.
export const DOMAIN_VERSION = 4
export const LAYOUT = 'per-record'

export const TABLES = Object.freeze({
  delegations: 'delegations',
  trees: 'trees',
  trust: 'trust',
  settings: 'settings',
  counters: 'counters',
})

/** Delegation status ids (English in code; Chinese labels live only in the UI). */
export const STATUS = Object.freeze({
  PENDING_VALIDATION: 'pending-validation',
  ACCEPTED: 'accepted',
  WAITING_DEPENDENCY: 'waiting-dependency',
  WAITING_CAPACITY: 'waiting-capacity',
  FROZEN: 'frozen',
  STARTING: 'starting',
  RUNNING: 'running',
  WAITING_LEAD: 'waiting-lead',
  STOPPING: 'stopping',
  PENDING_ACCEPTANCE: 'pending-acceptance',
  FAILED: 'failed',
  NEEDS_VERIFICATION: 'needs-verification',
  CLOSED: 'closed',
  ACCEPTED_RESULT: 'accepted-result',
  IN_RETENTION: 'in-retention',
  RECLAIMED: 'reclaimed',
})

export const STATUS_IDS = Object.freeze(Object.values(STATUS))

export const LIFETIMES = Object.freeze(['temporary', 'persistent'])

/** Delivery ids shared by initial work delivery and result notification. */
export const DELIVERY_STATES = Object.freeze(['none', 'pending-delivery', 'received', 'failed', 'unknown'])

/** Result notification states (same vocabulary; `none` before a result exists). */
export const NOTIFICATION_STATES = DELIVERY_STATES

/**
 * Restart recovery classification (T06). Every persisted delegation that existed
 * before this process started is classified into one of these three categories:
 * `unstarted` (no external action could have happened), `possibly-executed`
 * (a dispatch intent exists without a durable outcome), or `terminal` (a known
 * final result/closure is already persisted). `gated` recovery states still
 * require the Lead before any dispatch.
 */
export const RECOVERY_CATEGORIES = Object.freeze(['unstarted', 'possibly-executed', 'terminal'])

export const RECOVERY_STATES = Object.freeze(['pending-confirmation', 'needs-verification', 'not-required', 'confirmed', 'restored'])

export const RECOVERY_REQUIRES = Object.freeze(['lead-confirmation', 'item-verification', 'none'])

/**
 * Preset-protection state of a delegation.
 *
 * `protected` — the child session was created under a Lite-owned preset, so the
 * host refuses its cold resume once that preset is unregistered (fail-closed).
 * `unprotected` — no preset could be applied (`reason` says why); the Spawn still
 * works, but after unload a cold resume may run wider than the role.
 * `fork-gap` — the request is a Fork, which cannot carry a preset at all
 * (`agentPreset: false` on the fork provider); a warned, documented gap.
 * `unknown` — the record predates this field (an older build wrote it).
 */
export const PRESET_STATES = Object.freeze(['protected', 'unprotected', 'fork-gap', 'unknown'])

/** Host tools replaced by the managed creation entry while managed mode is active. */
export const NATIVE_CREATE_TOOL_NAMES = Object.freeze(['subagent', 'subagent_fork'])

/** Statuses that mean a final result can no longer change. */
export const TERMINAL_STATUSES = Object.freeze([
  STATUS.PENDING_ACCEPTANCE,
  STATUS.FAILED,
  STATUS.CLOSED,
  STATUS.ACCEPTED_RESULT,
  STATUS.IN_RETENTION,
  STATUS.RECLAIMED,
])

/**
 * Statuses of requests that have been accepted but not dispatched. They count
 * against the per-tree unstarted limit and are the only requests a queue pump
 * may move or dispatch.
 */
export const UNSTARTED_STATUSES = Object.freeze([
  STATUS.PENDING_VALIDATION,
  STATUS.ACCEPTED,
  STATUS.WAITING_DEPENDENCY,
  STATUS.WAITING_CAPACITY,
  STATUS.FROZEN,
])

/** Statuses that hold a place in the per-tree ready queue. */
/** Lite-owned default queue/reminder/watchdog/retention settings (persisted in the settings table). */
export const DEFAULT_SETTINGS = Object.freeze({
  maxUnstartedPerTree: 100,
  capacityWaitReminderMs: 30 * 60 * 1000,
  dependencyWaitReminderMs: 120 * 60 * 1000,
  // T07: minimum retention measured in Lead model steps after the latest result.
  retentionMinLeadSteps: 50,
  // T07: Watchdog cadence and thresholds (alternatives, never additive).
  watchdogCheckMs: 5 * 60 * 1000,
  watchdogNoProgressMs: 20 * 60 * 1000,
  watchdogSameToolMs: 45 * 60 * 1000,
  // T07: auto-stop is off by default; when enabled it needs an alert, the
  // minimum wait, and the minimum number of later rechecks.
  watchdogAutoStopEnabled: false,
  watchdogAutoStopMinWaitMs: 10 * 60 * 1000,
  watchdogAutoStopChecks: 2,
  // T07: one stop-confirmation escalation reminder after this delay.
  stopEscalationMs: 5 * 60 * 1000,
})

/** Settings singleton key inside the settings table. */
export const SETTINGS_KEY = 'lite'

const GUIDANCE = Object.freeze({
  [STATUS.PENDING_VALIDATION]: ['lite', 'Lite is validating the delegation.'],
  [STATUS.ACCEPTED]: ['lite', 'The delegation is accepted and has not started; no member or session exists yet.'],
  [STATUS.WAITING_DEPENDENCY]: ['lead', 'Waiting for the bound team task dependencies; no capacity is used and no member exists yet.'],
  [STATUS.WAITING_CAPACITY]: ['lite', 'Waiting for a free subagent slot in this tree; the request is queued in the ready FIFO and no new execution has started.'],
  [STATUS.FROZEN]: ['lead', 'A condition changed; the Lead must confirm before this delegation continues.'],
  [STATUS.STARTING]: ['lite', 'Lite is starting the subagent with the host; no member name is confirmed yet.'],
  [STATUS.RUNNING]: ['subagent', 'The subagent is working. Use send_message to guide it or wait_agent to wait for it.'],
  [STATUS.WAITING_LEAD]: ['lead', 'The subagent handed control back and waits for a Lead decision.'],
  [STATUS.STOPPING]: ['subagent', 'Stop was requested; waiting for evidence that the execution ended.'],
  [STATUS.PENDING_ACCEPTANCE]: ['lead', 'Review the result with AgentControl result, then accept or close the delegation.'],
  [STATUS.FAILED]: ['lead', 'Read the failure with AgentControl result; nothing is retried automatically.'],
  [STATUS.NEEDS_VERIFICATION]: ['lead', 'A write or host action has an unknown outcome. Verify with the host before retrying; do not resubmit blindly.'],
  [STATUS.CLOSED]: ['none', 'The delegation is closed; the native session and history remain.'],
  [STATUS.ACCEPTED_RESULT]: ['none', 'The result was accepted; the native session and history remain.'],
  [STATUS.IN_RETENTION]: ['none', 'The result was reviewed and is in its minimum Lead-step retention; it is logically reclaimed when the retention elapses.'],
  [STATUS.RECLAIMED]: ['none', 'The delegation was logically reclaimed (out of the active view); the native session, history and failure evidence remain.'],
})

/** Who must act next for a status id. */
export function nextActorOf(status) {
  return GUIDANCE[status]?.[0] ?? 'lead'
}

/** One-line, bounded next step for a status id. */
export function nextStepOf(status) {
  return GUIDANCE[status]?.[1] ?? ''
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function invalid(path, expected) {
  throw new Error(`invalid subagent-lite record: ${path} must be ${expected}`)
}

function assertString(value, path) {
  if (typeof value !== 'string') invalid(path, 'a string')
  return value
}

function assertNullableString(value, path) {
  if (value !== null && typeof value !== 'string') invalid(path, 'a string or null')
  return value
}

function assertNullableNumber(value, path) {
  if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) invalid(path, 'a finite number or null')
  return value
}

function assertNumber(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(path, 'a finite number')
  return value
}

function assertBoolean(value, path) {
  if (typeof value !== 'boolean') invalid(path, 'a boolean')
  return value
}

function assertNullableBoolean(value, path) {
  if (value !== null && typeof value !== 'boolean') invalid(path, 'a boolean or null')
  return value
}

function assertRecord(value, path) {
  if (!isPlainRecord(value)) invalid(path, 'an object')
  return value
}

function assertArray(value, path) {
  if (!Array.isArray(value)) invalid(path, 'an array')
  return value
}

function assertOneOf(value, allowed, path) {
  if (!allowed.includes(value)) invalid(path, `one of ${JSON.stringify(allowed)}`)
  return value
}

/** Validate one delegation record. Unknown additional fields are preserved. */
export function parseDelegationRecord(value) {
  assertRecord(value, 'record')
  if (value.schemaVersion !== SCHEMA_VERSION) invalid('schemaVersion', `${SCHEMA_VERSION}`)
  assertString(value.delegationId, 'delegationId')
  assertString(value.treeId, 'treeId')

  const role = assertRecord(value.role, 'role')
  assertString(role.name, 'role.name')
  assertString(role.source, 'role.source')
  assertNullableString(role.description, 'role.description')
  const trust = assertRecord(role.trust, 'role.trust')
  assertString(trust.state, 'role.trust.state')
  assertNullableString(trust.ref, 'role.trust.ref')
  if (role.projectRoot !== undefined) assertString(role.projectRoot, 'role.projectRoot')
  if (role.scope !== undefined) assertRecord(role.scope, 'role.scope')
  if (role.fingerprint !== undefined) assertString(role.fingerprint, 'role.fingerprint')
  if (role.bodyDigest !== undefined) assertString(role.bodyDigest, 'role.bodyDigest')

  assertOneOf(value.lifetime, LIFETIMES, 'lifetime')

  const request = assertRecord(value.request, 'request')
  assertNullableString(request.name, 'request.name')
  assertBoolean(request.inheritContext, 'request.inheritContext')
  assertBoolean(request.runInBackground, 'request.runInBackground')
  assertNullableString(request.model, 'request.model')
  assertNullableString(request.thinking, 'request.thinking')
  if (request.foregroundConverted !== undefined && request.foregroundConverted !== null) {
    const converted = assertRecord(request.foregroundConverted, 'request.foregroundConverted')
    assertNumber(converted.at, 'request.foregroundConverted.at')
    assertString(converted.reason, 'request.foregroundConverted.reason')
  }

  const task = assertRecord(value.task, 'task')
  assertNullableString(task.text, 'task.text')
  assertNullableString(task.teamTaskId, 'task.teamTaskId')
  assertNullableNumber(task.revision, 'task.revision')
  if (task.status !== undefined) assertNullableString(task.status, 'task.status')
  if (task.ownerId !== undefined) assertNullableString(task.ownerId, 'task.ownerId')
  if (task.ownerName !== undefined) assertNullableString(task.ownerName, 'task.ownerName')
  if (task.ready !== undefined) assertNullableBoolean(task.ready, 'task.ready')
  if (task.blockedBy !== undefined) {
    assertArray(task.blockedBy, 'task.blockedBy')
    for (const id of task.blockedBy) assertString(id, 'task.blockedBy[]')
  }
  if (task.snapshotAt !== undefined) assertNullableNumber(task.snapshotAt, 'task.snapshotAt')

  assertOneOf(value.status, STATUS_IDS, 'status')
  if (value.waitReason !== null) {
    const waitReason = assertRecord(value.waitReason, 'waitReason')
    assertString(waitReason.kind, 'waitReason.kind')
    if (waitReason.detail !== undefined) assertString(waitReason.detail, 'waitReason.detail')
    if (waitReason.since !== undefined) assertNumber(waitReason.since, 'waitReason.since')
    if (waitReason.readyAt !== undefined) assertNullableNumber(waitReason.readyAt, 'waitReason.readyAt')
    if (waitReason.reminderSentAt !== undefined) assertNullableNumber(waitReason.reminderSentAt, 'waitReason.reminderSentAt')
    if (waitReason.reminder !== undefined) assertOneOf(waitReason.reminder, ['pending', 'sent'], 'waitReason.reminder')
  }
  if (value.frozen !== undefined && value.frozen !== null) {
    const frozen = assertRecord(value.frozen, 'frozen')
    assertString(frozen.reason, 'frozen.reason')
    assertNullableString(frozen.detail, 'frozen.detail')
    assertString(frozen.code, 'frozen.code')
    assertNumber(frozen.since, 'frozen.since')
  }

  const member = assertRecord(value.member, 'member')
  assertNullableString(member.name, 'member.name')
  assertNullableString(value.childSessionId, 'childSessionId')

  const execution = assertRecord(value.execution, 'execution')
  assertNullableString(execution.id, 'execution.id')
  assertNumber(execution.attempt, 'execution.attempt')
  assertNullableString(execution.nativeRunId, 'execution.nativeRunId')
  assertNullableNumber(execution.startedAt, 'execution.startedAt')
  assertNullableNumber(execution.endedAt, 'execution.endedAt')
  if (execution.reservedChildId !== undefined) assertNullableString(execution.reservedChildId, 'execution.reservedChildId')
  if (execution.intentAt !== undefined) assertNullableNumber(execution.intentAt, 'execution.intentAt')
  if (execution.priorRunId !== undefined) assertNullableString(execution.priorRunId, 'execution.priorRunId')
  if (execution.adopted !== undefined) assertNullableBoolean(execution.adopted, 'execution.adopted')
  if (execution.history !== undefined) {
    assertArray(execution.history, 'execution.history')
    for (const [index, entry] of execution.history.entries()) {
      assertRecord(entry, `execution.history[${index}]`)
      assertString(entry.executionId, `execution.history[${index}].executionId`)
      assertNumber(entry.attempt, `execution.history[${index}].attempt`)
      assertNullableNumber(entry.startedAt, `execution.history[${index}].startedAt`)
      assertNullableNumber(entry.endedAt, `execution.history[${index}].endedAt`)
      if (entry.outcome !== undefined && entry.outcome !== null) {
        assertOneOf(entry.outcome, ['success', 'failure', 'handoff'], `execution.history[${index}].outcome`)
      }
    }
  }

  const delivery = assertRecord(value.delivery, 'delivery')
  assertOneOf(delivery.state, DELIVERY_STATES, 'delivery.state')
  assertNullableString(delivery.messageId, 'delivery.messageId')
  assertNullableNumber(delivery.updatedAt, 'delivery.updatedAt')
  if (delivery.code !== undefined) assertNullableString(delivery.code, 'delivery.code')
  if (delivery.detail !== undefined) assertNullableString(delivery.detail, 'delivery.detail')
  if (delivery.intentAt !== undefined) assertNullableNumber(delivery.intentAt, 'delivery.intentAt')

  const result = assertRecord(value.result, 'result')
  assertNumber(result.version, 'result.version')
  if (result.outcome !== null) assertOneOf(result.outcome, ['success', 'failure'], 'result.outcome')
  assertNullableString(result.stopReason, 'result.stopReason')
  if (result.failureKind !== undefined) assertNullableString(result.failureKind, 'result.failureKind')
  assertNullableString(result.summary, 'result.summary')
  assertNullableString(result.diagnostic, 'result.diagnostic')
  assertNullableNumber(result.returnedAt, 'result.returnedAt')
  assertOneOf(result.notification, NOTIFICATION_STATES, 'result.notification')
  assertNullableNumber(result.notifiedAt, 'result.notifiedAt')
  assertNullableString(result.evidenceId, 'result.evidenceId')

  const retention = assertRecord(value.retention, 'retention')
  assertNullableNumber(retention.resultReturnedAt, 'retention.resultReturnedAt')
  assertNullableNumber(retention.baseLeadStep, 'retention.baseLeadStep')
  assertNullableNumber(retention.minLeadSteps, 'retention.minLeadSteps')
  if (retention.acceptedAt !== undefined) assertNullableNumber(retention.acceptedAt, 'retention.acceptedAt')
  if (retention.closedAt !== undefined) assertNullableNumber(retention.closedAt, 'retention.closedAt')
  if (retention.reclaimedAt !== undefined) assertNullableNumber(retention.reclaimedAt, 'retention.reclaimedAt')

  if (value.watchdog !== undefined && value.watchdog !== null) {
    const watchdog = assertRecord(value.watchdog, 'watchdog')
    assertNullableString(watchdog.executionId, 'watchdog.executionId')
    assertNullableNumber(watchdog.progressAt, 'watchdog.progressAt')
    assertNullableString(watchdog.waitKind, 'watchdog.waitKind')
    if (!Number.isInteger(watchdog.rechecks) || watchdog.rechecks < 0) invalid('watchdog.rechecks', 'a non-negative integer')
    if (watchdog.alert !== undefined && watchdog.alert !== null) {
      const alert = assertRecord(watchdog.alert, 'watchdog.alert')
      assertString(alert.kind, 'watchdog.alert.kind')
      assertNumber(alert.at, 'watchdog.alert.at')
      assertNumber(alert.since, 'watchdog.alert.since')
      if (alert.tool !== undefined) assertNullableString(alert.tool, 'watchdog.alert.tool')
    }
    if (watchdog.stopRequest !== undefined && watchdog.stopRequest !== null) {
      const stopRequest = assertRecord(watchdog.stopRequest, 'watchdog.stopRequest')
      assertNumber(stopRequest.at, 'watchdog.stopRequest.at')
    }
    if (watchdog.escalation !== undefined && watchdog.escalation !== null) {
      const escalation = assertRecord(watchdog.escalation, 'watchdog.escalation')
      assertNumber(escalation.at, 'watchdog.escalation.at')
      assertString(escalation.executionId, 'watchdog.escalation.executionId')
    }
  }

  if (value.handoff !== undefined && value.handoff !== null) {
    const handoff = assertRecord(value.handoff, 'handoff')
    assertString(handoff.question, 'handoff.question')
    assertNumber(handoff.at, 'handoff.at')
    assertString(handoff.executionId, 'handoff.executionId')
    assertOneOf(handoff.notification, NOTIFICATION_STATES, 'handoff.notification')
    assertNullableNumber(handoff.notifiedAt, 'handoff.notifiedAt')
    assertNullableNumber(handoff.answeredAt, 'handoff.answeredAt')
  }
  if (value.stop !== undefined && value.stop !== null) {
    const stop = assertRecord(value.stop, 'stop')
    assertString(stop.executionId, 'stop.executionId')
    assertNumber(stop.requestedAt, 'stop.requestedAt')
    assertString(stop.requestedBy, 'stop.requestedBy')
  }
  if (value.lastStop !== undefined && value.lastStop !== null) {
    const lastStop = assertRecord(value.lastStop, 'lastStop')
    assertString(lastStop.executionId, 'lastStop.executionId')
    assertNumber(lastStop.requestedAt, 'lastStop.requestedAt')
    assertString(lastStop.requestedBy, 'lastStop.requestedBy')
  }
  if (value.cancelled !== undefined && value.cancelled !== null) {
    const cancelled = assertRecord(value.cancelled, 'cancelled')
    assertNumber(cancelled.at, 'cancelled.at')
    assertString(cancelled.by, 'cancelled.by')
  }
  if (value.acceptance !== undefined && value.acceptance !== null) {
    const acceptance = assertRecord(value.acceptance, 'acceptance')
    assertNumber(acceptance.resultVersion, 'acceptance.resultVersion')
    assertNumber(acceptance.acceptedAt, 'acceptance.acceptedAt')
    assertString(acceptance.acceptedBy, 'acceptance.acceptedBy')
  }
  if (value.closure !== undefined && value.closure !== null) {
    const closure = assertRecord(value.closure, 'closure')
    assertNumber(closure.resultVersion, 'closure.resultVersion')
    assertNumber(closure.closedAt, 'closure.closedAt')
    assertString(closure.reason, 'closure.reason')
  }
  if (value.resumeQueue !== undefined) {
    assertArray(value.resumeQueue, 'resumeQueue')
    for (const [index, entry] of value.resumeQueue.entries()) {
      assertRecord(entry, `resumeQueue[${index}]`)
      assertString(entry.requestId, `resumeQueue[${index}].requestId`)
      assertString(entry.message, `resumeQueue[${index}].message`)
      assertNumber(entry.at, `resumeQueue[${index}].at`)
    }
  }
  if (value.resumeBaseStatus !== undefined) assertNullableString(value.resumeBaseStatus, 'resumeBaseStatus')
  if (value.resumeRequestSeq !== undefined) {
    if (!Number.isInteger(value.resumeRequestSeq) || value.resumeRequestSeq < 0) {
      invalid('resumeRequestSeq', 'a non-negative integer')
    }
  }
  if (value.resumeBaseDelivery !== undefined && value.resumeBaseDelivery !== null) {
    const base = assertRecord(value.resumeBaseDelivery, 'resumeBaseDelivery')
    assertOneOf(base.state, DELIVERY_STATES, 'resumeBaseDelivery.state')
    assertNullableString(base.messageId, 'resumeBaseDelivery.messageId')
    assertNullableNumber(base.updatedAt, 'resumeBaseDelivery.updatedAt')
  }

  if (value.recovery !== undefined && value.recovery !== null) {
    const recovery = assertRecord(value.recovery, 'recovery')
    assertOneOf(recovery.category, RECOVERY_CATEGORIES, 'recovery.category')
    assertOneOf(recovery.state, RECOVERY_STATES, 'recovery.state')
    assertOneOf(recovery.requires, RECOVERY_REQUIRES, 'recovery.requires')
    assertNumber(recovery.at, 'recovery.at')
    assertString(recovery.verify, 'recovery.verify')
    assertNullableNumber(recovery.confirmedAt, 'recovery.confirmedAt')
    assertNullableString(recovery.confirmedBy, 'recovery.confirmedBy')
    if (recovery.disposition !== undefined) assertNullableString(recovery.disposition, 'recovery.disposition')
    if (recovery.detail !== undefined) assertNullableString(recovery.detail, 'recovery.detail')
    assertArray(recovery.evidence, 'recovery.evidence')
    for (const [index, item] of recovery.evidence.entries()) {
      assertRecord(item, `recovery.evidence[${index}]`)
      assertString(item.kind, `recovery.evidence[${index}].kind`)
      if (item.detail !== undefined) assertNullableString(item.detail, `recovery.evidence[${index}].detail`)
      if (item.ref !== undefined) assertNullableString(item.ref, `recovery.evidence[${index}].ref`)
      if (item.at !== undefined) assertNullableNumber(item.at, `recovery.evidence[${index}].at`)
    }
  }

  // B1 follow-up: how this delegation was protected for a cold resume. Older
  // records have no such field; they read as `unknown` and are never rewritten.
  if (value.preset !== undefined && value.preset !== null) {
    const preset = assertRecord(value.preset, 'preset')
    assertOneOf(preset.state, PRESET_STATES, 'preset.state')
    assertNullableString(preset.parentId, 'preset.parentId')
    assertNullableString(preset.presetId, 'preset.presetId')
    if (preset.reason !== undefined) assertNullableString(preset.reason, 'preset.reason')
  }

  assertArray(value.taskReturns, 'taskReturns')
  for (const [index, entry] of value.taskReturns.entries()) {
    assertRecord(entry, `taskReturns[${index}]`)
    assertString(entry.taskId, `taskReturns[${index}].taskId`)
    assertString(entry.outcome, `taskReturns[${index}].outcome`)
    assertNumber(entry.at, `taskReturns[${index}].at`)
    if (entry.revision !== undefined) assertNullableNumber(entry.revision, `taskReturns[${index}].revision`)
    if (entry.reason !== undefined) assertNullableString(entry.reason, `taskReturns[${index}].reason`)
    if (entry.evidence !== undefined) assertNullableString(entry.evidence, `taskReturns[${index}].evidence`)
  }
  if (value.taskClaim !== undefined && value.taskClaim !== null) {
    const claim = assertRecord(value.taskClaim, 'taskClaim')
    assertString(claim.state, 'taskClaim.state')
    assertNumber(claim.at, 'taskClaim.at')
    if (claim.code !== undefined) assertNullableString(claim.code, 'taskClaim.code')
    if (claim.detail !== undefined) assertNullableString(claim.detail, 'taskClaim.detail')
    if (claim.revision !== undefined) assertNullableNumber(claim.revision, 'taskClaim.revision')
    if (claim.ownerId !== undefined) assertNullableString(claim.ownerId, 'taskClaim.ownerId')
    if (claim.persistence !== undefined) assertNullableString(claim.persistence, 'taskClaim.persistence')
  }
  if (value.openTasks !== undefined) {
    assertArray(value.openTasks, 'openTasks')
    for (const [index, entry] of value.openTasks.entries()) {
      assertRecord(entry, `openTasks[${index}]`)
      assertString(entry.taskId, `openTasks[${index}].taskId`)
      if (entry.revision !== undefined) assertNullableNumber(entry.revision, `openTasks[${index}].revision`)
      if (entry.status !== undefined) assertNullableString(entry.status, `openTasks[${index}].status`)
    }
  }
  if (value.taskBlocks !== undefined) {
    assertArray(value.taskBlocks, 'taskBlocks')
    for (const [index, entry] of value.taskBlocks.entries()) {
      assertRecord(entry, `taskBlocks[${index}]`)
      assertString(entry.taskId, `taskBlocks[${index}].taskId`)
      assertNumber(entry.at, `taskBlocks[${index}].at`)
      assertString(entry.reason, `taskBlocks[${index}].reason`)
      if (entry.code !== undefined) assertNullableString(entry.code, `taskBlocks[${index}].code`)
    }
  }

  const evidence = assertArray(value.evidence, 'evidence')
  for (const [index, entry] of evidence.entries()) {
    assertRecord(entry, `evidence[${index}]`)
    assertString(entry.id, `evidence[${index}].id`)
    assertString(entry.kind, `evidence[${index}].kind`)
    assertNumber(entry.at, `evidence[${index}].at`)
    assertString(entry.reason, `evidence[${index}].reason`)
    assertString(entry.callerScope, `evidence[${index}].callerScope`)
    assertNullableString(entry.ref, `evidence[${index}].ref`)
  }

  const transitions = assertArray(value.transitions, 'transitions')
  for (const [index, item] of transitions.entries()) {
    assertRecord(item, `transitions[${index}]`)
    assertNumber(item.at, `transitions[${index}].at`)
    assertString(item.from, `transitions[${index}].from`)
    assertOneOf(item.to, STATUS_IDS, `transitions[${index}].to`)
    assertString(item.reason, `transitions[${index}].reason`)
    assertString(item.callerScope, `transitions[${index}].callerScope`)
    assertArray(item.evidenceIds, `transitions[${index}].evidenceIds`)
    for (const id of item.evidenceIds) assertString(id, `transitions[${index}].evidenceIds[]`)
  }

  assertNumber(value.createdAt, 'createdAt')
  assertNumber(value.updatedAt, 'updatedAt')
  assertNullableNumber(value.acceptedAt, 'acceptedAt')
  return value
}

/**
 * Validate one tree record. `queue` is the per-tree ready FIFO: entries carry
 * the delegation id, the ready time, the request kind and (for resumes) the
 * queued resume request id. Order in the array is the insertion order and is
 * the stable tie-break for equal ready times.
 */
export function parseTreeRecord(value) {
  assertRecord(value, 'tree record')
  if (value.schemaVersion !== SCHEMA_VERSION) invalid('schemaVersion', `${SCHEMA_VERSION}`)
  assertString(value.treeId, 'treeId')
  if (!Number.isInteger(value.nextDelegationNumber) || value.nextDelegationNumber < 0) {
    invalid('nextDelegationNumber', 'a non-negative integer')
  }
  const queue = assertArray(value.queue, 'queue')
  for (const [index, entry] of queue.entries()) {
    assertRecord(entry, `queue[${index}]`)
    assertString(entry.delegationId, `queue[${index}].delegationId`)
    assertNumber(entry.readyAt, `queue[${index}].readyAt`)
    if (entry.kind !== undefined) assertOneOf(entry.kind, ['new', 'resume'], `queue[${index}].kind`)
    if (entry.requestId !== undefined) assertString(entry.requestId, `queue[${index}].requestId`)
    if (entry.at !== undefined) assertNumber(entry.at, `queue[${index}].at`)
  }
  assertNumber(value.updatedAt, 'updatedAt')
  return value
}

/** Validate the Lite-owned settings singleton. */
export function parseSettingsRecord(value) {
  assertRecord(value, 'settings record')
  if (value.schemaVersion !== SCHEMA_VERSION) invalid('schemaVersion', `${SCHEMA_VERSION}`)
  if (!Number.isInteger(value.revision) || value.revision < 1) invalid('revision', 'a positive integer')
  if (!Number.isInteger(value.maxUnstartedPerTree) || value.maxUnstartedPerTree < 1) {
    invalid('maxUnstartedPerTree', 'a positive integer')
  }
  if (!Number.isInteger(value.capacityWaitReminderMs) || value.capacityWaitReminderMs < 1) {
    invalid('capacityWaitReminderMs', 'a positive integer (milliseconds)')
  }
  if (!Number.isInteger(value.dependencyWaitReminderMs) || value.dependencyWaitReminderMs < 1) {
    invalid('dependencyWaitReminderMs', 'a positive integer (milliseconds)')
  }
  // T07 fields are optional on records written before this build.
  if (value.retentionMinLeadSteps !== undefined) {
    if (!Number.isInteger(value.retentionMinLeadSteps) || value.retentionMinLeadSteps < 0) {
      invalid('retentionMinLeadSteps', 'a non-negative integer')
    }
  }
  for (const key of ['watchdogCheckMs', 'watchdogNoProgressMs', 'watchdogSameToolMs', 'watchdogAutoStopMinWaitMs', 'stopEscalationMs']) {
    if (value[key] !== undefined && (!Number.isInteger(value[key]) || value[key] < 1)) {
      invalid(key, 'a positive integer (milliseconds)')
    }
  }
  if (value.watchdogAutoStopEnabled !== undefined) assertBoolean(value.watchdogAutoStopEnabled, 'watchdogAutoStopEnabled')
  if (value.watchdogAutoStopChecks !== undefined) {
    if (!Number.isInteger(value.watchdogAutoStopChecks) || value.watchdogAutoStopChecks < 1) {
      invalid('watchdogAutoStopChecks', 'a positive integer')
    }
  }
  assertString(value.updatedBy, 'updatedBy')
  assertNumber(value.updatedAt, 'updatedAt')
  return value
}

/** Build the settings record from a complete, validated settings value. */
export function createSettingsRecord({
  maxUnstartedPerTree,
  capacityWaitReminderMs,
  dependencyWaitReminderMs,
  retentionMinLeadSteps = DEFAULT_SETTINGS.retentionMinLeadSteps,
  watchdogCheckMs = DEFAULT_SETTINGS.watchdogCheckMs,
  watchdogNoProgressMs = DEFAULT_SETTINGS.watchdogNoProgressMs,
  watchdogSameToolMs = DEFAULT_SETTINGS.watchdogSameToolMs,
  watchdogAutoStopEnabled = DEFAULT_SETTINGS.watchdogAutoStopEnabled,
  watchdogAutoStopMinWaitMs = DEFAULT_SETTINGS.watchdogAutoStopMinWaitMs,
  watchdogAutoStopChecks = DEFAULT_SETTINGS.watchdogAutoStopChecks,
  stopEscalationMs = DEFAULT_SETTINGS.stopEscalationMs,
  revision = 1,
  updatedBy = 'default',
  at,
}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    maxUnstartedPerTree,
    capacityWaitReminderMs,
    dependencyWaitReminderMs,
    retentionMinLeadSteps,
    watchdogCheckMs,
    watchdogNoProgressMs,
    watchdogSameToolMs,
    watchdogAutoStopEnabled,
    watchdogAutoStopMinWaitMs,
    watchdogAutoStopChecks,
    stopEscalationMs,
    revision,
    updatedBy,
    updatedAt: at,
  }
}

/**
 * One trust approval for a project role. The approval is bound to the project,
 * the role name and the authorization fingerprint the user saw; a new scope
 * (expansion, model provider, skill source, body) yields a new fingerprint and
 * therefore requires a fresh approval.
 */
export function parseTrustRecord(value) {
  assertRecord(value, 'trust record')
  if (value.schemaVersion !== SCHEMA_VERSION) invalid('schemaVersion', `${SCHEMA_VERSION}`)
  assertString(value.projectId, 'projectId')
  assertString(value.roleName, 'roleName')
  assertString(value.fingerprint, 'fingerprint')
  assertRecord(value.scope, 'scope')
  assertString(value.bodyDigest, 'bodyDigest')
  assertOneOf(value.state, ['trusted', 'revoked'], 'state')
  assertNullableString(value.previousFingerprint, 'previousFingerprint')
  assertString(value.approvedBy, 'approvedBy')
  assertNumber(value.approvedAt, 'approvedAt')
  assertNumber(value.updatedAt, 'updatedAt')
  return value
}

/**
 * Per-tree Lead step counter (T07). Retention is measured in Lead model steps
 * after a result was returned, so the counter must survive a restart: it lives
 * in its own table so a queue write to the tree singleton can never race it.
 */
export function parseCounterRecord(value) {
  assertRecord(value, 'counter record')
  if (value.schemaVersion !== SCHEMA_VERSION) invalid('schemaVersion', `${SCHEMA_VERSION}`)
  assertString(value.treeId, 'treeId')
  if (!Number.isInteger(value.leadSteps) || value.leadSteps < 0) invalid('leadSteps', 'a non-negative integer')
  assertNumber(value.updatedAt, 'updatedAt')
  return value
}

/** Build the Lead step counter record for one tree. */
export function createCounterRecord({ treeId, leadSteps = 0, at }) {
  return { schemaVersion: SCHEMA_VERSION, treeId, leadSteps, updatedAt: at }
}

/** Plain domain spec handed to `ctx.storageDomain.open`. */
export const STORAGE_SPEC = Object.freeze({
  name: DOMAIN_NAME,
  version: DOMAIN_VERSION,
  // Version 1 records (delegations/trees) are still valid under version 4;
  // version 2 added `trust`, version 3 added `settings` and version 4 adds
  // `counters` (per-tree Lead step counters).
  compatibleVersions: Object.freeze([1, 2, 3]),
  layout: LAYOUT,
  tables: {
    [TABLES.delegations]: {
      valueSchema: { parse: parseDelegationRecord },
    },
    [TABLES.trees]: {
      valueSchema: { parse: parseTreeRecord },
    },
    [TABLES.trust]: {
      valueSchema: { parse: parseTrustRecord },
    },
    [TABLES.settings]: {
      valueSchema: { parse: parseSettingsRecord },
    },
    [TABLES.counters]: {
      valueSchema: { parse: parseCounterRecord },
    },
  },
})

/**
 * Fail loud at module/use time on a spec the host would reject (the host's
 * `defineDomain` performs the same checks; this build cannot import it).
 */
export function validateStorageSpec(spec = STORAGE_SPEC) {
  const unitName = /^[a-z][a-z0-9_]*$/
  if (!unitName.test(spec.name)) throw new Error(`subagent-lite: invalid storage domain name ${JSON.stringify(spec.name)}`)
  if (!Number.isInteger(spec.version) || spec.version < 0) throw new Error('subagent-lite: storage domain version must be a non-negative integer')
  if (spec.layout !== 'single' && spec.layout !== 'per-record') throw new Error('subagent-lite: invalid storage layout')
  if (spec.compatibleVersions !== undefined) {
    if (!Array.isArray(spec.compatibleVersions)) throw new Error('subagent-lite: compatibleVersions must be an array')
    for (const version of spec.compatibleVersions) {
      if (!Number.isInteger(version) || version < 0 || version >= spec.version) {
        throw new Error(`subagent-lite: compatibleVersions entries must be non-negative integers below the domain version ${spec.version}`)
      }
    }
  }
  for (const [name, table] of Object.entries(spec.tables)) {
    if (!unitName.test(name)) throw new Error(`subagent-lite: invalid storage table name ${JSON.stringify(name)}`)
    if (typeof table?.valueSchema?.parse !== 'function') throw new Error(`subagent-lite: table ${name} needs a valueSchema.parse`)
  }
  return spec
}

/** Stable key of one delegation record within the per-record table. */
export function delegationKey(treeId, delegationId) {
  return `${treeId}__${delegationId}`
}

/** Stable key of one trust record (project + role). */
export function trustKey(projectId, roleName) {
  return `trust_${sha256Hex(`${projectId}\u0000${roleName}`)}`
}

/** Build a trust approval record. */
export function createTrustRecord({ projectId, roleName, fingerprint, scope, bodyDigest, previousFingerprint = null, approvedBy, at }) {
  return {
    schemaVersion: SCHEMA_VERSION,
    projectId,
    roleName,
    fingerprint,
    scope,
    bodyDigest,
    previousFingerprint,
    state: 'trusted',
    approvedBy,
    approvedAt: at,
    updatedAt: at,
  }
}

/** Numeric suffix of a delegation id (`d-12` -> 12), or 0. */
export function delegationNumber(delegationId) {
  const match = /^d-(\d+)$/.exec(typeof delegationId === 'string' ? delegationId : '')
  return match === null ? 0 : Number(match[1])
}

/** Next tree-local delegation number, never reusing a stored or counted id. */
export function nextDelegationNumber(records, tree) {
  let max = tree?.nextDelegationNumber ?? 0
  for (const record of records) max = Math.max(max, delegationNumber(record.delegationId))
  return max + 1
}

/** Lite execution id for one attempt of a delegation (`r-1-1`). */
export function executionIdFor(delegationId, attempt) {
  return `r-${delegationNumber(delegationId)}-${attempt}`
}

/** Build a fresh delegation record in `pending-validation`. */
export function createDelegationRecord({ delegationId, treeId, role, lifetime, request, task, executionId, at }) {
  return {
    schemaVersion: SCHEMA_VERSION,
    delegationId,
    treeId,
    role: {
      name: role.name,
      source: role.source,
      description: role.description ?? null,
      trust: {
        state: role.trust?.state ?? role.trust ?? 'builtin',
        ref: role.trust?.ref ?? null,
      },
      ...(role.projectRoot === undefined ? {} : { projectRoot: role.projectRoot }),
      ...(role.scope === undefined || role.scope === null ? {} : { scope: role.scope }),
      ...(role.fingerprint === undefined || role.fingerprint === null ? {} : { fingerprint: role.fingerprint }),
      ...(role.bodyDigest === undefined || role.bodyDigest === null ? {} : { bodyDigest: role.bodyDigest }),
    },
    lifetime,
    request: {
      name: request.name ?? null,
      inheritContext: request.inheritContext === true,
      runInBackground: request.runInBackground !== false,
      model: request.model ?? null,
      thinking: request.thinking ?? null,
      foregroundConverted: null,
    },
    task: {
      text: task.text ?? null,
      teamTaskId: task.teamTaskId ?? null,
      revision: task.revision ?? null,
      status: task.status ?? null,
      ownerId: task.ownerId ?? null,
      ownerName: task.ownerName ?? null,
      ready: task.ready ?? null,
      blockedBy: task.blockedBy ?? [],
      snapshotAt: task.snapshotAt ?? null,
    },
    status: STATUS.PENDING_VALIDATION,
    waitReason: null,
    frozen: null,
    member: { name: null },
    childSessionId: null,
    execution: {
      id: executionId ?? null,
      attempt: executionId === undefined || executionId === null ? 0 : 1,
      nativeRunId: null,
      startedAt: null,
      endedAt: null,
      reservedChildId: null,
      intentAt: null,
      priorRunId: null,
      adopted: false,
      history: [],
    },
    delivery: { state: 'none', messageId: null, updatedAt: null },
    result: {
      version: 0,
      outcome: null,
      stopReason: null,
      summary: null,
      diagnostic: null,
      returnedAt: null,
      notification: 'none',
      notifiedAt: null,
      evidenceId: null,
    },
    retention: { resultReturnedAt: null, baseLeadStep: null, minLeadSteps: null, acceptedAt: null, closedAt: null, reclaimedAt: null },
    watchdog: {
      executionId: null,
      progressAt: null,
      alert: null,
      rechecks: 0,
      waitKind: null,
      stopRequest: null,
      escalation: null,
    },
    taskClaim: null,
    openTasks: [],
    taskBlocks: [],
    handoff: null,
    stop: null,
    lastStop: null,
    acceptance: null,
    closure: null,
    resumeQueue: [],
    resumeBaseStatus: null,
    resumeBaseDelivery: null,
    resumeRequestSeq: 0,
    preset: { state: 'unknown', parentId: null, presetId: null, reason: null },
    taskReturns: [],
    evidence: [],
    transitions: [],
    createdAt: at,
    updatedAt: at,
    acceptedAt: null,
  }
}

/** Build the per-tree singleton record. */
export function createTreeRecord(treeId, at) {
  return {
    schemaVersion: SCHEMA_VERSION,
    treeId,
    nextDelegationNumber: 0,
    queue: [],
    updatedAt: at,
  }
}

/**
 * Append a state transition (with reason, evidence reference, time and caller
 * scope) and return a new record; the input is never mutated.
 */
export function applyTransition(record, { to, at, reason, callerScope, evidence }) {
  if (!STATUS_IDS.includes(to)) throw new Error(`subagent-lite: unknown status ${JSON.stringify(to)}`)
  const next = structuredClone(record)
  const entry = {
    id: `e-${next.evidence.length + 1}`,
    kind: evidence?.kind ?? 'transition',
    at,
    reason,
    callerScope,
    ref: evidence?.ref ?? null,
  }
  next.evidence.push(entry)
  next.transitions.push({
    at,
    from: record.status,
    to,
    reason,
    callerScope,
    evidenceIds: [entry.id],
  })
  next.status = to
  next.updatedAt = at
  return { record: next, evidenceId: entry.id }
}
