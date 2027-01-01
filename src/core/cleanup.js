/**
 * Lite-owned cleanup eligibility and execution (T08). Cleanup only ever
 * touches the Lite storage domain: it removes Lite delegation records, Lite
 * queue/counter rows and Lite trust rows. It never deletes native sessions,
 * boards, role files or native history, and it refuses to remove anything that
 * is still unresolved or that a security association still depends on.
 *
 * Three user actions exist, each with its own confirmation in the UI:
 * - `ended`   remove Lite records of reviewed/ended delegations only;
 * - `trust`   reset the stored role trust for one project (Lite rows only);
 * - `all`     wipe every Lite record — blocked while any unresolved work,
 *             unknown delivery or required security association exists.
 */
import { STATUS, TERMINAL_STATUSES, TABLES } from './model.js'

/** Reasons that block a full cleanup; every entry names what must be resolved. */
export const CLEANUP_BLOCKS = Object.freeze([
  'unresolved-work',
  'delivery-unknown',
  'security-association',
  'storage-unavailable',
])

const UNRESOLVED = new Set([
  STATUS.PENDING_VALIDATION,
  STATUS.ACCEPTED,
  STATUS.WAITING_DEPENDENCY,
  STATUS.WAITING_CAPACITY,
  STATUS.FROZEN,
  STATUS.STARTING,
  STATUS.RUNNING,
  STATUS.WAITING_LEAD,
  STATUS.STOPPING,
  STATUS.PENDING_ACCEPTANCE,
  STATUS.NEEDS_VERIFICATION,
])

const ENDED = new Set([
  STATUS.CLOSED,
  STATUS.ACCEPTED_RESULT,
  STATUS.IN_RETENTION,
  STATUS.RECLAIMED,
])

const SECURITY_BLOCK_REASONS = new Set([
  'TASK_AUTHORIZATION_LOST',
  'TASK_RETURN_BLOCKED',
  'DELIVERY_UNKNOWN',
])

function arrayOf(value) {
  return Array.isArray(value) ? value : []
}

/** True when this record still needs a Lead decision or an external outcome. */
export function isUnresolved(record) {
  const status = record?.status
  if (status === STATUS.FAILED) {
    // A failure without a Lead closure still has to be reviewed.
    return record?.closure === null || record?.closure === undefined
  }
  if (UNRESOLVED.has(status)) return true
  if (record?.recovery !== null && record?.recovery !== undefined
    && (record.recovery.state === 'pending-confirmation' || record.recovery.state === 'needs-verification')) return true
  return false
}

/** True when Lite cannot prove whether a message reached the target. */
function deliveryUnknown(record) {
  if (record?.delivery?.state === 'unknown') return true
  if (record?.result?.notification === 'unknown') return true
  if (arrayOf(record?.resumeQueue).some(item => item?.delivery === 'unknown')) return true
  if (record?.taskClaim?.uncertain === true) return true
  return false
}

/** True when a security-relevant association still depends on this record. */
function hasSecurityAssociation(record) {
  if (arrayOf(record?.taskBlocks).length > 0) return true
  if (record?.taskClaim?.returnPending === true) return true
  for (const item of arrayOf(record?.taskReturns)) {
    if (SECURITY_BLOCK_REASONS.has(item?.outcome)) return true
    if (item?.outcome === 'unverified' || item?.outcome === 'unknown') return true
  }
  return false
}

/**
 * Decide what cleanup may do. Inputs are already Lite-owned: the delegation
 * records of every tree the caller may see, the trust rows for the selected
 * project only, and whether storage answered at all.
 *
 * @param {object} request
 * @param {object[]} request.records - Lite delegation records (all visible trees).
 * @param {object[]} request.trust - Lite trust rows for the selected project.
 * @param {boolean} [request.storageOk=true] - whether the store could be read.
 * @returns {{eligible: boolean, blocked: object[], actions: object, removable: object}}
 */
export function cleanupEligibility({ records = [], trust = [], storageOk = true } = {}) {
  const blocked = []
  if (storageOk !== true) {
    blocked.push({ reason: 'storage-unavailable', count: 0 })
  }
  const unresolved = records.filter(isUnresolved)
  if (unresolved.length > 0) {
    blocked.push({
      reason: 'unresolved-work',
      count: unresolved.length,
      delegation_ids: unresolved.slice(0, 20).map(record => record.delegationId),
    })
  }
  const unknown = records.filter(record => isUnresolved(record) === false && deliveryUnknown(record))
  if (unknown.length > 0) {
    blocked.push({
      reason: 'delivery-unknown',
      count: unknown.length,
      delegation_ids: unknown.slice(0, 20).map(record => record.delegationId),
    })
  }
  const associated = records.filter(record => hasSecurityAssociation(record))
  if (associated.length > 0) {
    blocked.push({
      reason: 'security-association',
      count: associated.length,
      delegation_ids: associated.slice(0, 20).map(record => record.delegationId),
    })
  }
  const ended = records.filter(record => ENDED.has(record?.status)
    && isUnresolved(record) === false
    && deliveryUnknown(record) === false
    && hasSecurityAssociation(record) === false)
  return {
    eligible: blocked.length === 0,
    blocked,
    removable: {
      ended: ended.length,
      total: records.length,
      trust: trust.length,
    },
    actions: {
      ended: { allowed: ended.length > 0, count: ended.length },
      trust: { allowed: trust.length > 0, count: trust.length },
      all: { allowed: blocked.length === 0, count: records.length + trust.length },
    },
  }
}

/** Terminal Lite records that a full cleanup would remove. */
export function cleanupTargets(records, trust) {
  return {
    delegations: records.map(record => ({ treeId: record.treeId, delegationId: record.delegationId })),
    trust: trust.map(row => ({ projectId: row.projectId, roleName: row.roleName })),
  }
}

/**
 * Records that `ended` cleanup may remove: reviewed or closed Lite records
 * only. Unresolved, unknown-delivery and security-linked records are kept even
 * when their status looks terminal.
 */
export function endedCleanupTargets(records) {
  return records
    .filter(record => TERMINAL_STATUSES.includes(record?.status)
      && (ENDED.has(record.status) || (record.status === STATUS.FAILED && record.closure !== null && record.closure !== undefined))
      && isUnresolved(record) === false
      && deliveryUnknown(record) === false
      && hasSecurityAssociation(record) === false)
    .map(record => ({ treeId: record.treeId, delegationId: record.delegationId }))
}

export const CLEANUP_TABLE = TABLES
