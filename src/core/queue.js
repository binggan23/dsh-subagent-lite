/**
 * Pure helpers for the per-tree ready FIFO and the wait/freeze metadata shared
 * by the delegation service and later reconciliation (T06/T07). No host access
 * and no timers: the service owns persistence and scheduling.
 */
import { READY_QUEUE_STATUSES, STATUS, UNSTARTED_STATUSES } from './model.js'

export function isUnstartedStatus(status) {
  return UNSTARTED_STATUSES.includes(status)
}

export function isWaitingStatus(status) {
  return READY_QUEUE_STATUSES.includes(status)
}

/** Ready-queue entries sorted by ready time; insertion order is the stable tie-break. */
export function readyQueueOf(tree) {
  const queue = Array.isArray(tree?.queue) ? tree.queue : []
  return queue
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => (a.entry.readyAt - b.entry.readyAt) || (a.index - b.index))
    .map(item => item.entry)
}

/**
 * Append one ready-queue entry. The entry is appended (not sorted into place)
 * so equal ready times stay in insertion order. Returns a new tree record and
 * a flag telling whether anything changed.
 */
export function enqueueReady(tree, { delegationId, kind = 'new', readyAt, requestId, at }) {
  const queue = Array.isArray(tree.queue) ? tree.queue : []
  const existing = queue.find(entry => entry.delegationId === delegationId
    && (entry.kind ?? 'new') === kind
    && (entry.requestId ?? null) === (requestId ?? null))
  if (existing !== undefined) return { tree, added: false }
  const entry = {
    delegationId,
    kind,
    readyAt,
    ...(requestId === undefined || requestId === null ? {} : { requestId }),
    at: at ?? readyAt,
  }
  return { tree: { ...tree, queue: [...queue, entry], updatedAt: at ?? readyAt }, added: true }
}

/** Remove every ready-queue entry belonging to a delegation. */
export function removeReady(tree, delegationId) {
  const queue = Array.isArray(tree?.queue) ? tree.queue : []
  const kept = queue.filter(entry => entry.delegationId !== delegationId)
  if (kept.length === queue.length) return { tree, removed: false }
  return { tree: { ...tree, queue: kept, updatedAt: tree.updatedAt }, removed: true }
}

/** Wait metadata for one waiting phase. A new phase resets reminder state. */
export function startWait(kind, at, { readyAt = null, detail } = {}) {
  return {
    kind,
    ...(detail === undefined || detail === null ? {} : { detail }),
    since: at,
    readyAt,
    reminderSentAt: null,
    reminder: 'pending',
  }
}

/** Frozen metadata naming the missing condition the Lead must see. */
export function startFrozen(reason, detail, code, at) {
  return {
    reason,
    detail: detail ?? null,
    code: code ?? reason,
    since: at,
  }
}

/** Snapshot the native team task facts a delegations is bound to. */
export function taskSnapshotOf(task, at) {
  return {
    revision: task.revision ?? null,
    status: task.status ?? null,
    ownerId: task.ownerId ?? null,
    ownerName: task.ownerName ?? null,
    ready: task.ready ?? null,
    blockedBy: Array.isArray(task.blockedBy) ? [...task.blockedBy] : [],
    snapshotAt: at,
  }
}

/** Number of accepted but not dispatched requests in one tree. */
export function unstartedCount(records) {
  return records.filter(record => isUnstartedStatus(record.status)).length
}

/** Whether a delegation holds a non-terminal claim on its bound team task. */
export function holdsTaskActivity(record) {
  return record.task?.teamTaskId !== null
    && record.task?.teamTaskId !== undefined
    && ![
      STATUS.PENDING_ACCEPTANCE,
      STATUS.FAILED,
      STATUS.CLOSED,
      STATUS.ACCEPTED_RESULT,
      STATUS.IN_RETENTION,
      STATUS.RECLAIMED,
    ].includes(record.status)
}
