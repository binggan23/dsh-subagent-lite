/**
 * Restart recovery classification (T06). Pure helpers: a persisted delegation
 * record plus optional native facts is classified into exactly one of the
 * three Lead-facing categories:
 *
 * - `unstarted`          no external action could have happened; Lead may
 *                        batch-confirm these requests.
 * - `possibly-executed`  a dispatch/send/claim/result intent exists without a
 *                        durable outcome; the Lead verifies item by item.
 * - `terminal`           a known final result/closure is already persisted;
 *                        nothing is re-dispatched, re-returned or re-counted.
 *
 * Native facts shape (all optional; `available:false` when the host could not
 * answer):
 *   {
 *     available: boolean,
 *     member: { present: boolean, live: boolean, running: boolean, name?: string|null } | null,
 *     session: { available: boolean, exists: boolean, lastRunId?: string|null,
 *                activeRunId?: string|null, lastStopReason?: string|null,
 *                lastOutputText?: string|null, runs?: number } | null,
 *     task: { available: boolean, exists?: boolean, ownerId?: string|null,
 *             status?: string|null, revision?: number|null } | null,
 *   }
 */
import { RECOVERY_CATEGORIES, RECOVERY_REQUIRES, RECOVERY_STATES, STATUS, TERMINAL_STATUSES } from './model.js'

/** States that still block dispatch until the Lead confirms. */
export const GATED_RECOVERY_STATES = Object.freeze(['pending-confirmation', 'needs-verification'])

const UNSTARTED_STATUSES = Object.freeze([
  STATUS.PENDING_VALIDATION,
  STATUS.ACCEPTED,
  STATUS.WAITING_DEPENDENCY,
  STATUS.WAITING_CAPACITY,
  STATUS.FROZEN,
])

const IN_FLIGHT_EXECUTION_STATUSES = Object.freeze([STATUS.RUNNING, STATUS.STOPPING, STATUS.WAITING_LEAD])

/** True when a persisted recovery block still gates dispatch for this record. */
export function isRecoveryGated(record) {
  const recovery = record?.recovery
  if (recovery === undefined || recovery === null) return false
  return GATED_RECOVERY_STATES.includes(recovery.state)
}

/** True when the record could have executed: a dispatch intent exists. */
export function hasDispatchIntent(record) {
  const execution = record.execution ?? {}
  return (typeof execution.id === 'string' && execution.id !== '' && execution.attempt > 0)
    || execution.startedAt !== null && execution.startedAt !== undefined
    || execution.nativeRunId !== null && execution.nativeRunId !== undefined
    || (typeof execution.reservedChildId === 'string' && execution.reservedChildId !== '')
    || (typeof record.childSessionId === 'string' && record.childSessionId !== '')
    || (record.delivery?.state === 'received')
    || (record.delivery?.state === 'unknown')
}

function pushEvidence(evidence, kind, detail, extra = {}) {
  if (evidence.length >= 8) return
  evidence.push({ kind, detail: detail ?? null, ...extra })
}

function evidenceOf(record, facts, category) {
  const evidence = []
  const execution = record.execution ?? {}
  const delivery = record.delivery ?? { state: 'none' }
  const member = facts?.member ?? null
  const session = facts?.session ?? null
  const task = facts?.task ?? null
  const nativeAvailable = facts?.available === true

  if (execution.id !== null && execution.id !== undefined) {
    pushEvidence(evidence, 'execution-intent', `execution ${execution.id} attempt ${execution.attempt}${execution.intentAt !== null && execution.intentAt !== undefined ? ' was persisted as a dispatch intent' : ''}`, { ref: execution.id })
  }
  if (execution.reservedChildId !== null && execution.reservedChildId !== undefined) {
    pushEvidence(evidence, 'reserved-child', `reserved child session id ${execution.reservedChildId}`, { ref: execution.reservedChildId })
  }
  if (record.childSessionId !== null && record.childSessionId !== undefined) {
    pushEvidence(evidence, 'child-session', `recorded child session ${record.childSessionId}`, { ref: record.childSessionId })
  }
  if (execution.nativeRunId !== null && execution.nativeRunId !== undefined) {
    pushEvidence(evidence, 'native-run', `bound native run ${execution.nativeRunId}`, { ref: execution.nativeRunId })
  }
  if (delivery.state !== 'none') {
    pushEvidence(evidence, 'delivery', `delivery state ${delivery.state}${delivery.messageId ? ` (message ${delivery.messageId})` : ''}`)
  }
  if (category !== 'unstarted') {
    if (nativeAvailable && member !== null) {
      const detail = member.present
        ? `native child ${member.present ? 'is present' : 'is absent'}${member.live ? ' and live' : ' but not live'}${member.running ? ' (running)' : ''}`
        : 'native child could not be checked'
      pushEvidence(evidence, 'native-member', detail)
    } else if (!nativeAvailable) {
      pushEvidence(evidence, 'native-member', 'native member/session facts were unavailable')
    }
    if (session !== null && session.available === true) {
      if (session.activeRunId !== null && session.activeRunId !== undefined) {
        pushEvidence(evidence, 'native-run', `native run ${session.activeRunId} is active`, { ref: session.activeRunId })
      } else if (session.lastRunId !== null && session.lastRunId !== undefined && session.lastRunId !== undefined) {
        const stopped = session.lastStopReason ?? 'unknown'
        pushEvidence(evidence, 'native-run', `last native run ${session.lastRunId} ended (${stopped})`, { ref: session.lastRunId })
      }
    }
  }
  if (record.task?.teamTaskId) {
    if (task !== null && task.available === true) {
      pushEvidence(evidence, 'task', task.exists === false
        ? `team task ${record.task.teamTaskId} no longer exists`
        : `team task ${record.task.teamTaskId} owner ${task.ownerId ?? 'none'} revision ${task.revision ?? 'unknown'} status ${task.status ?? 'unknown'}`)
    } else {
      pushEvidence(evidence, 'task', `team task ${record.task.teamTaskId} required the board at intent time`)
    }
  }
  if (record.taskClaim !== undefined && record.taskClaim !== null && record.taskClaim.state !== undefined) {
    pushEvidence(evidence, 'task-claim', `task claim state ${record.taskClaim.state}${record.taskClaim.code ? ` (${record.taskClaim.code})` : ''}`)
  }
  return evidence
}

function verifyFor(category, facts) {
  if (category === 'unstarted') {
    return 'No external action is recorded for this request. Confirm the batch to revalidate and re-queue it with a new ready time; nothing is started until you confirm.'
  }
  if (category === 'terminal') {
    return 'A final result or closure is already persisted. Nothing is re-dispatched, re-returned, re-accepted or re-counted; use result to read it.'
  }
  if (facts?.available !== true) {
    return 'Native member, session and task facts were unavailable. Check the member/session catalog and the task board before confirming; nothing is recreated or resent automatically.'
  }
  return 'Check the native member/session (live or ended), the last run, and the task owner/revision, then confirm this delegation individually with AgentControl resume {delegation_id, confirm:true}. Lite never recreates, resends or reclaims automatically.'
}

/**
 * Classify one persisted record at startup (or after a recovery fact refresh).
 * Pure: no persistence, no clock.
 */
export function classifyRecovery(record, facts = null) {
  // (c) terminal: a known final outcome is already persisted.
  if (TERMINAL_STATUSES.includes(record.status)) {
    return {
      category: 'terminal',
      state: 'restored',
      requires: 'none',
      evidence: evidenceOf(record, facts, 'terminal'),
      verify: verifyFor('terminal', facts),
      detail: 'a terminal result or closure is already persisted',
    }
  }

  // A handoff is a known paused state: the execution ended and the pending
  // question is durable. The Lead's reply (resume message) is the decision and
  // revalidates everything; no extra restart confirmation is required.
  if (record.status === STATUS.WAITING_LEAD) {
    return {
      category: 'possibly-executed',
      state: 'not-required',
      requires: 'none',
      evidence: evidenceOf(record, facts, 'possibly-executed'),
      verify: 'The execution handed control back and its question is stored. Reply with AgentControl resume {delegation_id, message}; the same child session continues in a new execution and is revalidated first. Nothing is auto-continued.',
      detail: 'the execution handed control back and waits for a Lead decision',
    }
  }

  // In-flight execution: it definitely ran, but the outcome after the crash is
  // unknown unless native facts show the member/run or terminal state.
  if (IN_FLIGHT_EXECUTION_STATUSES.includes(record.status) || record.status === STATUS.NEEDS_VERIFICATION) {
    return {
      category: 'possibly-executed',
      state: 'needs-verification',
      requires: 'item-verification',
      evidence: evidenceOf(record, facts, 'possibly-executed'),
      verify: verifyFor('possibly-executed', facts),
      detail: record.status === STATUS.WAITING_LEAD
        ? 'the execution handed control back and waits for a Lead decision'
        : 'the execution was in flight when the process stopped',
    }
  }

  // Dispatch intent persisted (`starting`): creation/message/claim may have
  // happened. The reserved child id lets the native facts prove absence.
  if (record.status === STATUS.STARTING) {
    const reserved = record.execution?.reservedChildId ?? null
    const isCreation = record.childSessionId === null || record.childSessionId === undefined
    const nativeAvailable = facts?.available === true
    const memberPresent = facts?.member?.present === true
    const sessionExists = facts?.session?.exists === true
    const runSeen = (facts?.session?.activeRunId ?? null) !== null
      || (facts?.session?.lastRunId ?? null) !== null
    if (isCreation && nativeAvailable && !memberPresent && !sessionExists && !runSeen) {
      // The reserved child id does not exist in the native member catalog and
      // no run started: creation provably did not happen.
      const evidence = evidenceOf(record, facts, 'unstarted')
      pushEvidence(evidence, 'native-absence', `reserved child ${reserved ?? 'unknown'} is absent from the native member catalog; creation did not happen`, { ref: reserved })
      return {
        category: 'unstarted',
        state: 'pending-confirmation',
        requires: 'lead-confirmation',
        evidence,
        verify: 'The dispatch intent exists but the reserved child session was never created. Confirm to revalidate and queue it again; nothing is created until you confirm.',
        detail: 'an interrupted creation provably did not create a child',
      }
    }
    return {
      category: 'possibly-executed',
      state: 'needs-verification',
      requires: 'item-verification',
      evidence: evidenceOf(record, facts, 'possibly-executed'),
      verify: verifyFor('possibly-executed', facts),
      detail: isCreation
        ? 'an interrupted creation may have created the child and submitted the prompt'
        : 'an interrupted continuation message may already have been accepted by the host inbox',
    }
  }

  // Unstarted statuses are provably not dispatched for the pending request.
  if (UNSTARTED_STATUSES.includes(record.status)) {
    return {
      category: 'unstarted',
      state: 'pending-confirmation',
      requires: 'lead-confirmation',
      evidence: evidenceOf(record, facts, 'unstarted'),
      verify: verifyFor('unstarted', null),
      detail: record.childSessionId !== null && record.childSessionId !== undefined
        ? 'a pending continuation is queued for an existing child session; it was not dispatched'
        : 'the request was accepted but never dispatched',
    }
  }

  return {
    category: 'possibly-executed',
    state: 'needs-verification',
    requires: 'item-verification',
    evidence: evidenceOf(record, facts, 'possibly-executed'),
    verify: verifyFor('possibly-executed', facts),
    detail: `unclassified status ${record.status}`,
  }
}

/**
 * Choose the delivery state a pre-restart record has after re-reading native
 * facts. Never turns an unproven delivery into `received`; never resends.
 */
export function recoveredDeliveryState(record, facts) {
  const delivery = record.delivery ?? { state: 'none', messageId: null, updatedAt: null }
  if (delivery.state !== 'pending-delivery') return delivery
  const isCreation = record.childSessionId === null || record.childSessionId === undefined
  const session = facts?.session ?? null
  const priorRunId = record.execution?.priorRunId ?? null
  const activeRunId = session?.activeRunId ?? null
  const lastRunId = session?.lastRunId ?? null
  if (!isCreation) {
    // A continuation message: only a new native run proves the inbox accepted it.
    if (session?.available === true && (activeRunId !== null || (lastRunId !== null && lastRunId !== priorRunId))) {
      return { ...delivery, state: 'received', updatedAt: delivery.updatedAt }
    }
    return { ...delivery, state: 'unknown', updatedAt: delivery.updatedAt }
  }
  const childExists = facts?.member?.present === true || session?.exists === true
  if (session?.available === true && (activeRunId !== null || lastRunId !== null)) {
    return { ...delivery, state: 'received', updatedAt: delivery.updatedAt }
  }
  if (childExists) {
    // Created, but the initial prompt acceptance could not be proven.
    return { ...delivery, state: 'unknown', updatedAt: delivery.updatedAt }
  }
  return delivery
}

/** Build the persisted recovery block from a classification. */
export function buildRecoveryBlock(classification, at) {
  if (!RECOVERY_CATEGORIES.includes(classification.category)) {
    throw new Error(`subagent-lite: invalid recovery category ${JSON.stringify(classification.category)}`)
  }
  if (!RECOVERY_STATES.includes(classification.state)) {
    throw new Error(`subagent-lite: invalid recovery state ${JSON.stringify(classification.state)}`)
  }
  if (!RECOVERY_REQUIRES.includes(classification.requires)) {
    throw new Error(`subagent-lite: invalid recovery requirement ${JSON.stringify(classification.requires)}`)
  }
  const evidence = (classification.evidence ?? []).slice(0, 8).map(item => ({
    kind: String(item.kind),
    detail: item.detail === undefined || item.detail === null ? null : String(item.detail).slice(0, 240),
    ...(item.ref === undefined || item.ref === null ? {} : { ref: String(item.ref).slice(0, 120) }),
  }))
  return {
    category: classification.category,
    state: classification.state,
    requires: classification.requires,
    at,
    evidence,
    verify: String(classification.verify ?? '').slice(0, 600),
    confirmedAt: null,
    confirmedBy: null,
    disposition: null,
    detail: classification.detail === undefined || classification.detail === null ? null : String(classification.detail).slice(0, 240),
  }
}

/** Bounded view of a record's recovery block for AgentControl status. */
export function recoveryView(recovery) {
  if (recovery === undefined || recovery === null) return undefined
  return {
    category: recovery.category,
    state: recovery.state,
    requires: recovery.requires,
    ...(recovery.confirmedAt === null || recovery.confirmedAt === undefined ? {} : { confirmed_at: recovery.confirmedAt }),
    ...(recovery.confirmedBy === null || recovery.confirmedBy === undefined ? {} : { confirmed_by: recovery.confirmedBy }),
    ...(recovery.disposition === null || recovery.disposition === undefined ? {} : { disposition: recovery.disposition }),
    verify: recovery.verify,
    evidence: (recovery.evidence ?? []).slice(0, 6).map(item => ({
      kind: item.kind,
      ...(item.detail === null || item.detail === undefined ? {} : { detail: item.detail }),
      ...(item.ref === null || item.ref === undefined ? {} : { ref: item.ref }),
    })),
  }
}

/** True when the record is a pre-restart record still awaiting the Lead. */
export function needsLeadRecovery(record) {
  return isRecoveryGated(record)
}
