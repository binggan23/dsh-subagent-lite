/**
 * Pure presentation model for the Lite UI state route (T08). It turns already
 * authorized Lite records plus a small set of pre-filtered native facts into
 * the bounded JSON the panel and settings page read. No labels live here:
 * every string the UI shows comes from the client's locale dictionaries, keyed
 * by the stable ids produced below (`group`, `status`, `wait.kind`, ...).
 *
 * Permission filtering happens in the host adapter before this module runs:
 * only accessible projects and Lead trees are passed in, and a record whose
 * tree is not in `trees` is dropped here as a second, defense-in-depth check.
 */
import { nextActorOf, STATUS, TERMINAL_STATUSES } from './model.js'
import { recoveryView } from './recovery.js'
import { retentionView } from './retention.js'
import { boundText, sanitizeText } from '../shared/text.js'

/** Deterministic display groups; a delegation appears in exactly one. */
export const UI_GROUP_ORDER = Object.freeze(['verify', 'running', 'waiting', 'review', 'handled'])

const RUNNING = new Set([STATUS.STARTING, STATUS.RUNNING, STATUS.STOPPING])
const WAITING = new Set([
  STATUS.PENDING_VALIDATION,
  STATUS.ACCEPTED,
  STATUS.WAITING_DEPENDENCY,
  STATUS.WAITING_CAPACITY,
  STATUS.FROZEN,
  STATUS.WAITING_LEAD,
])
const HANDLED = new Set([STATUS.CLOSED, STATUS.ACCEPTED_RESULT, STATUS.IN_RETENTION, STATUS.RECLAIMED])
const CANCELABLE = new Set([
  STATUS.PENDING_VALIDATION,
  STATUS.ACCEPTED,
  STATUS.WAITING_DEPENDENCY,
  STATUS.WAITING_CAPACITY,
  STATUS.FROZEN,
])

const UI_LIMITS = Object.freeze({
  projects: 50,
  leads_per_project: 100,
  items_per_group: 100,
  roles: 100,
  task_returns: 20,
  open_tasks: 20,
  task_blocks: 10,
  role_body: 12000,
  diagnostic: 240,
  description: 200,
  detail: 240,
})

function bounded(value, max) {
  return typeof value === 'string' ? sanitizeText(value, max) : ''
}

function taskReturnsOf(record) {
  return Array.isArray(record.taskReturns) ? record.taskReturns : []
}

function openTasksOf(record) {
  return Array.isArray(record.openTasks) ? record.openTasks : []
}

function taskBlocksOf(record) {
  return Array.isArray(record.taskBlocks) ? record.taskBlocks : []
}

function arrayOf(value) {
  return Array.isArray(value) ? value : []
}

/** True when a task-return outcome is not a settled, safe outcome. */
function returnNeedsReview(item) {
  const outcome = item?.outcome
  return outcome !== 'returned' && outcome !== 'completed' && outcome !== 'reassigned'
}

/**
 * Deterministic group of one delegation. Priority matters: a needs-verification
 * record stays in `verify` even when an error or a result was already recorded;
 * `stopping` stays in `running`; a queued resume counts by the delegation's
 * current status. Every record lands in exactly one group.
 */
export function groupOf(record) {
  const status = record?.status
  if (status === STATUS.NEEDS_VERIFICATION) return 'verify'
  const recovery = record?.recovery
  if (recovery !== null && recovery !== undefined
    && (recovery.state === 'pending-confirmation' || recovery.state === 'needs-verification')) return 'verify'
  if (record?.delivery?.state === 'unknown' || record?.result?.notification === 'unknown') return 'verify'
  if (taskReturnsOf(record).some(returnNeedsReview)) return 'verify'
  if (taskBlocksOf(record).length > 0) return 'verify'
  if (RUNNING.has(status)) return 'running'
  if (WAITING.has(status)) return 'waiting'
  if (status === STATUS.PENDING_ACCEPTANCE) return 'review'
  if (status === STATUS.FAILED) {
    // A failure without a closure is a terminal result the Lead still has to
    // close; it is shown for review, never as handled and never as success.
    return record?.closure === null || record?.closure === undefined ? 'review' : 'handled'
  }
  if (HANDLED.has(status) || TERMINAL_STATUSES.includes(status)) return 'handled'
  return 'verify'
}

/** Stable wait-reason id for the row's text line. */
export function waitKindOf(record) {
  if (record === null || record === undefined) return 'none'
  if (record.delivery?.state === 'unknown' || record?.result?.notification === 'unknown') return 'delivery-unknown'
  if (record.status === STATUS.NEEDS_VERIFICATION) return 'recovery'
  const recovery = record.recovery
  if (recovery !== null && recovery !== undefined
    && (recovery.state === 'pending-confirmation' || recovery.state === 'needs-verification')) return 'recovery'
  if (record.status === STATUS.WAITING_DEPENDENCY) return 'dependency'
  if (record.status === STATUS.WAITING_CAPACITY) return 'capacity'
  if (record.status === STATUS.FROZEN) return 'frozen'
  if (record.status === STATUS.WAITING_LEAD) return 'lead'
  if (record.status === STATUS.STOPPING) return 'stop-pending'
  if (record.status === STATUS.PENDING_VALIDATION) return 'validation'
  if (record.status === STATUS.ACCEPTED) return 'accepted'
  if (record.status === STATUS.PENDING_ACCEPTANCE) return 'acceptance'
  if (record.status === STATUS.FAILED) return 'failure'
  if (record.status === STATUS.STARTING) return 'starting'
  if (record.status === STATUS.RUNNING) return 'running'
  if (record.status === STATUS.CLOSED) return record.cancelled !== undefined && record.cancelled !== null ? 'cancelled' : 'closed'
  if (record.status === STATUS.ACCEPTED_RESULT) return 'accepted-result'
  if (record.status === STATUS.IN_RETENTION) return 'retention'
  if (record.status === STATUS.RECLAIMED) return 'reclaimed'
  return 'none'
}

function queuePositionOf(record, queueEntryIds) {
  if (record.status !== STATUS.WAITING_CAPACITY) return null
  const index = queueEntryIds.indexOf(record.delegationId)
  return index >= 0 ? index + 1 : null
}

/**
 * One bounded, verifiable row for the detail list. Identities are reported
 * exactly as stored: a queued request has no member, execution or child
 * session and therefore shows none; a completed row keeps the identifiers the
 * user can act on or verify.
 */
export function delegationEntry(record, { leadSteps = null, queue = [], sessionAccess = null } = {}) {
  const accessOf = typeof sessionAccess === 'function' ? sessionAccess : () => sessionAccess
  const queueIds = arrayOf(queue).map(entry => entry?.delegationId).filter(id => typeof id === 'string')
  const entry = {
    group: groupOf(record),
    delegation_id: record.delegationId,
    role: record.role?.name ?? null,
    role_description: bounded(record.role?.description ?? '', UI_LIMITS.description),
    lifetime: record.lifetime ?? null,
    status: record.status,
    wait_kind: waitKindOf(record),
    next_actor: nextActorOf(record.status),
    created_at: record.createdAt ?? null,
    updated_at: record.updatedAt ?? null,
  }
  if (record.member?.name !== null && record.member?.name !== undefined) entry.member_name = record.member.name
  if (record.execution?.id !== null && record.execution?.id !== undefined) entry.execution_id = record.execution.id
  if (record.childSessionId !== null && record.childSessionId !== undefined) {
    entry.child_session_id = record.childSessionId
    const access = accessOf(record) ?? null
    entry.session = {
      id: record.childSessionId,
      real: access?.real === true,
      accessible: access?.accessible === true,
      openable: access?.real === true && access?.accessible === true,
    }
  }
  if (record.task?.teamTaskId !== null && record.task?.teamTaskId !== undefined) {
    entry.task_id = record.task.teamTaskId
    if (record.task.revision !== null && record.task.revision !== undefined) entry.task_revision = record.task.revision
  }
  if (record.result?.version > 0) entry.result_version = record.result.version
  entry.delivery = {
    state: record.delivery?.state ?? 'none',
    notification: record.result?.notification ?? 'none',
  }
  entry.external_only = false
  entry.origin = record.execution?.adopted === true ? 'adopted' : 'lite'
  const position = queuePositionOf(record, queueIds)
  if (position !== null) entry.queue_position = position
  if (record.waitReason?.readyAt !== null && record.waitReason?.readyAt !== undefined) entry.ready_at = record.waitReason.readyAt
  if (record.waitReason?.since !== null && record.waitReason?.since !== undefined) entry.waiting_since = record.waitReason.since
  if (record.frozen !== null && record.frozen !== undefined) {
    entry.frozen = {
      reason: bounded(record.frozen.reason ?? '', UI_LIMITS.detail),
      ...(record.frozen.code === undefined ? {} : { code: String(record.frozen.code).slice(0, 60) }),
      ...(record.frozen.detail === null || record.frozen.detail === undefined
        ? {}
        : { detail: bounded(record.frozen.detail, UI_LIMITS.detail) }),
    }
  }
  if (record.handoff?.question !== null && record.handoff?.question !== undefined) {
    entry.handoff_question = bounded(record.handoff.question, UI_LIMITS.diagnostic)
  }
  if (record.stop !== null && record.stop !== undefined) {
    entry.stop_requested_by = record.stop.requestedBy ?? 'lead'
    if (record.stop.executionId !== null && record.stop.executionId !== undefined) entry.stop_execution_id = record.stop.executionId
  }
  const recovery = recoveryView(record.recovery)
  if (recovery !== undefined) entry.recovery = recovery
  const returns = taskReturnsOf(record)
  if (returns.length > 0) {
    entry.task_returns = returns.slice(-UI_LIMITS.task_returns).map(item => ({
      task_id: item?.taskId ?? null,
      outcome: item?.outcome ?? 'unknown',
      ...(item?.revision === undefined || item?.revision === null ? {} : { revision: item.revision }),
      ...(item?.reason === undefined || item?.reason === null ? {} : { reason: bounded(item.reason, UI_LIMITS.detail) }),
    }))
    entry.task_return_summary = summarizeReturns(returns)
  }
  const open = openTasksOf(record)
  if (open.length > 0) {
    entry.open_tasks = open.slice(-UI_LIMITS.open_tasks).map(item => ({
      task_id: item?.taskId ?? null,
      ...(item?.revision === undefined || item?.revision === null ? {} : { revision: item.revision }),
    }))
  }
  const blocks = taskBlocksOf(record)
  if (blocks.length > 0) {
    entry.task_blocks = blocks.slice(-UI_LIMITS.task_blocks).map(item => ({
      task_id: item?.taskId ?? null,
      ...(item?.code === undefined ? {} : { code: String(item.code).slice(0, 60) }),
      ...(item?.reason === undefined || item?.reason === null ? {} : { reason: bounded(item.reason, UI_LIMITS.detail) }),
    }))
  }
  if (record.taskClaim !== undefined && record.taskClaim !== null) {
    entry.task_claim = {
      state: record.taskClaim.state ?? 'unknown',
      ...(record.taskClaim.code === undefined ? {} : { code: String(record.taskClaim.code).slice(0, 60) }),
      ...(record.taskClaim.returnPending === true ? { return_pending: true } : {}),
    }
  }
  const retention = retentionView(record, leadSteps)
  if (retention !== undefined) {
    entry.retention = {
      state: retention.state,
      ...(retention.remaining_lead_steps === null || retention.remaining_lead_steps === undefined
        ? {}
        : { remaining_lead_steps: retention.remaining_lead_steps }),
      min_lead_steps: retention.min_lead_steps,
      reviewed: retention.reviewed,
      review_kind: retention.review_kind,
      result_returned_at: retention.result_returned_at,
    }
  }
  const watchdog = record.watchdog
  if (watchdog !== null && watchdog !== undefined) {
    const alert = watchdog.alert
    const escalation = watchdog.escalation
    if ((alert !== null && alert !== undefined) || (escalation !== null && escalation !== undefined)
      || watchdog.stopRequest !== null && watchdog.stopRequest !== undefined) {
      entry.watchdog = {
        ...(alert !== null && alert !== undefined
          ? { alert_kind: alert.kind ?? null, alert_at: alert.at ?? null, ...(alert.tool ? { tool: String(alert.tool) } : {}) }
          : {}),
        ...(escalation !== null && escalation !== undefined
          ? { escalated_at: escalation.at ?? null, escalated_execution_id: escalation.executionId ?? null }
          : {}),
        ...(watchdog.stopRequest !== null && watchdog.stopRequest !== undefined ? { auto_stop_requested_at: watchdog.stopRequest.at ?? null } : {}),
      }
    }
  }
  // B1 follow-up: cold-resume protection, so the panel can show whether this
  // delegation's child is fail-closed and warn about the Fork gap.
  if (record.preset !== null && record.preset !== undefined && record.preset.state !== 'unknown') {
    entry.preset_protection = record.preset.state === 'protected'
    entry.preset_state = record.preset.state
    if (typeof record.preset.presetId === 'string' && record.preset.presetId !== '') entry.preset_id = bounded(record.preset.presetId, UI_LIMITS.detail)
    if (typeof record.preset.reason === 'string' && record.preset.reason !== '') entry.preset_unprotected_reason = bounded(record.preset.reason, UI_LIMITS.diagnostic)
  }
  if (record.request?.inheritContext === true) {
    entry.fork_protection_warning = true
  }
  if (record.acceptance !== null && record.acceptance !== undefined) entry.accepted_version = record.acceptance.resultVersion
  if (record.closure !== null && record.closure !== undefined) entry.closed_version = record.closure.resultVersion
  if (record.result?.stopReason !== null && record.result?.stopReason !== undefined) entry.error_code = String(record.result.stopReason).slice(0, 60)
  if (record.result?.diagnostic !== null && record.result?.diagnostic !== undefined) {
    entry.diagnostic = bounded(record.result.diagnostic, UI_LIMITS.diagnostic)
  }
  const queuedResume = arrayOf(record.resumeQueue).length > 0
  const activeWithQueuedResume = (record.status === STATUS.RUNNING || record.status === STATUS.STOPPING) && queuedResume
  entry.can = {
    cancel: (CANCELABLE.has(record.status)
      && record.childSessionId === null)
      || (CANCELABLE.has(record.status)
        && (queuedResume || record.status === STATUS.FROZEN))
      || activeWithQueuedResume,
    stop: record.status === STATUS.RUNNING && record.execution?.id !== null && record.execution?.id !== undefined,
  }
  // A waiting request never claims a live execution; a queued new request (no
  // child session) also shows neither member nor session. A queued resume of
  // an existing child session keeps its session reference only.
  if (entry.group === 'waiting') {
    delete entry.execution_id
    if (record.childSessionId === null || record.childSessionId === undefined) {
      delete entry.member_name
      delete entry.child_session_id
      delete entry.session
    }
  }
  if (entry.status === STATUS.STARTING && (record.childSessionId === null || record.childSessionId === undefined)) {
    delete entry.member_name
    delete entry.child_session_id
    delete entry.session
  }
  return entry
}

function summarizeReturns(returns) {
  const summary = { returned: 0, completed: 0, reassigned: 0, conflict: 0, unknown: 0 }
  for (const item of returns) {
    const outcome = item?.outcome
    if (outcome === 'returned') summary.returned += 1
    else if (outcome === 'completed') summary.completed += 1
    else if (outcome === 'reassigned') summary.reassigned += 1
    else if (outcome === 'conflict') summary.conflict += 1
    else summary.unknown += 1
  }
  return summary
}

/**
 * Group a tree's records. Every accessible record appears exactly once; items
 * are ordered by delegation number then creation time so the server output is
 * deterministic. Counts are computed on the full set, independent of the
 * per-group display cap, so a truncated list still shows the true count.
 */
export function treeCollection(records, { leadSteps = null, queue = [], sessionAccessOf = null, limits = UI_LIMITS } = {}) {
  const counts = { verify: 0, running: 0, waiting: 0, review: 0, handled: 0, total: 0 }
  const byGroup = new Map(UI_GROUP_ORDER.map(id => [id, []]))
  const sorted = [...records].sort((left, right) => {
    const leftNumber = Number(String(left.delegationId).replace(/^d-/, ''))
    const rightNumber = Number(String(right.delegationId).replace(/^d-/, ''))
    if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber) && leftNumber !== rightNumber) return leftNumber - rightNumber
    return String(left.delegationId).localeCompare(String(right.delegationId))
  })
  for (const record of sorted) {
    const group = groupOf(record)
    counts[group] += 1
    counts.total += 1
    byGroup.get(group).push(record)
  }
  const groups = []
  let truncated = false
  for (const id of UI_GROUP_ORDER) {
    const members = byGroup.get(id)
    if (members.length === 0) continue
    const shown = members.slice(0, limits.items_per_group)
    if (shown.length < members.length) truncated = true
    groups.push({
      id,
      total: members.length,
      items: shown.map(record => delegationEntry(record, {
        leadSteps,
        queue,
        sessionAccess: sessionAccessOf === null ? null : sessionAccessOf(record),
      })),
    })
  }
  return { groups, counts, truncated }
}

/**
 * Bounded read-only view of one role catalog entry for the settings page.
 * The body is shown verbatim (bounded) because the user approves exactly the
 * definition they see; nothing here is editable.
 */
export function roleUiEntry(role, { limits = UI_LIMITS } = {}) {
  const entry = {
    name: role.name,
    description: bounded(role.description ?? '', 400),
    source: role.source,
    available: role.available !== false,
    effective: role.effective === true,
    trust: role.trust ?? 'unknown',
    invalid: role.invalid === true,
  }
  if (role.fingerprint !== null && role.fingerprint !== undefined) entry.fingerprint = role.fingerprint
  if (role.reason !== undefined && role.reason !== null) entry.diagnostic = bounded(role.reason, 400)
  if (role.approvedAt !== undefined) entry.approved_at = role.approvedAt
  if (role.previousFingerprint !== undefined && role.previousFingerprint !== null) entry.previous_fingerprint = role.previousFingerprint
  if (role.narrowedFrom !== undefined) entry.narrowed_from = role.narrowedFrom
  if (role.scope !== null && role.scope !== undefined) {
    entry.config = {
      tools: role.scope.tools?.mode === 'inherit'
        ? { mode: 'inherit' }
        : { mode: 'list', names: arrayOf(role.scope.tools?.names).slice(0, 100) },
      skills: role.scope.skills?.mode === 'inherit'
        ? { mode: 'inherit' }
        : { mode: 'list', names: arrayOf(role.scope.skills?.names).slice(0, 100) },
      preload_skills: arrayOf(role.scope.preload).slice(0, 100),
      model: role.scope.model ?? null,
      thinking: role.scope.thinking ?? null,
      max_steps: role.scope.maxSteps ?? null,
    }
  }
  if (typeof role.instructions === 'string' && role.instructions !== '') {
    const full = role.instructions
    entry.body = boundText(full, limits.role_body)
    entry.body_truncated = full.length > limits.role_body
  }
  if (role.approval !== undefined && role.approval !== null) {
    entry.approved = {
      fingerprint: role.approval.fingerprint,
      approved_at: role.approval.approvedAt ?? null,
      ...(role.approval.bodyDigest === undefined ? {} : { body_digest: role.approval.bodyDigest }),
      ...(role.approval.scope === undefined ? {} : { config: scopeConfig(role.approval.scope, limits) }),
    }
  }
  return entry
}

function scopeConfig(scope, limits) {
  return {
    tools: scope.tools?.mode === 'inherit'
      ? { mode: 'inherit' }
      : { mode: 'list', names: arrayOf(scope.tools?.names).slice(0, 100) },
    skills: scope.skills?.mode === 'inherit'
      ? { mode: 'inherit' }
      : { mode: 'list', names: arrayOf(scope.skills?.names).slice(0, 100) },
    preload_skills: arrayOf(scope.preload).slice(0, 100),
    model: scope.model ?? null,
    thinking: scope.thinking ?? null,
    max_steps: scope.maxSteps ?? null,
  }
}

/**
 * Describe what changed between the approved definition and the current one
 * for the read-only trust review. Returns `null` when there is no approval to
 * compare or nothing changed.
 */
export function trustChangeOf(role) {
  const approval = role?.approval
  if (approval === undefined || approval === null || approval.scope === undefined) return null
  const approved = approval.scope
  const current = role.scope
  const changes = []
  const approvedBody = approval.bodyDigest ?? ''
  const currentBody = role.bodyDigest ?? ''
  if (approvedBody !== currentBody) changes.push({ kind: 'body' })
  if ((approved.model ?? null) !== (current?.model ?? null)) {
    changes.push({ kind: 'model', from: approved.model ?? null, to: current?.model ?? null })
  }
  if ((approved.thinking ?? null) !== (current?.thinking ?? null)) {
    changes.push({ kind: 'thinking', from: approved.thinking ?? null, to: current?.thinking ?? null })
  }
  if (approved.maxSteps !== (current?.maxSteps ?? null)) {
    changes.push({ kind: 'max_steps', from: approved.maxSteps ?? null, to: current?.maxSteps ?? null })
  }
  const listChange = (key, name) => {
    const before = approved[key]
    const after = current?.[key]
    if (before?.mode !== after?.mode) {
      changes.push({ kind: name, from: before?.mode === 'inherit' ? 'inherit' : arrayOf(before?.names), to: after?.mode === 'inherit' ? 'inherit' : arrayOf(after?.names) })
      return
    }
    if (before?.mode !== 'list') return
    const added = arrayOf(after?.names).filter(item => !arrayOf(before?.names).includes(item))
    const removed = arrayOf(before?.names).filter(item => !arrayOf(after?.names).includes(item))
    if (added.length > 0) changes.push({ kind: `${name}_added`, names: added.slice(0, 50) })
    if (removed.length > 0) changes.push({ kind: `${name}_removed`, names: removed.slice(0, 50) })
  }
  listChange('tools', 'tools')
  listChange('skills', 'skills')
  const beforePreload = arrayOf(approved.preload)
  const afterPreload = arrayOf(current?.preload)
  const preloadAdded = afterPreload.filter(name => !beforePreload.includes(name))
  const preloadRemoved = beforePreload.filter(name => !afterPreload.includes(name))
  if (preloadAdded.length > 0) changes.push({ kind: 'preload_added', names: preloadAdded.slice(0, 50) })
  if (preloadRemoved.length > 0) changes.push({ kind: 'preload_removed', names: preloadRemoved.slice(0, 50) })
  const approvedSources = approved.skillSources ?? {}
  const currentSources = current?.skillSources ?? {}
  const sourceChanges = []
  for (const name of new Set([...Object.keys(approvedSources), ...Object.keys(currentSources)])) {
    if (approvedSources[name] !== currentSources[name]) {
      sourceChanges.push({ name, from: approvedSources[name] ?? null, to: currentSources[name] ?? null })
    }
  }
  if (sourceChanges.length > 0) changes.push({ kind: 'skill_source', items: sourceChanges.slice(0, 50) })
  if (changes.length === 0) return null
  return { changes, summary: [...new Set(changes.map(item => item.kind))].slice(0, 20) }
}

/** Bounded approval block used by the settings page for trust operations. */
export function trustEntry(role, projectId, { limits = UI_LIMITS } = {}) {
  const entry = roleUiEntry(role, { limits })
  entry.project_id = projectId
  const change = trustChangeOf(role)
  if (change !== null) entry.change = change
  return entry
}
