/**
 * Minimum-retention and logical-reclaim rules (T07). Pure: the service feeds
 * the persisted delegation record and the current Lead step counter.
 *
 * A temporary delegation is logically reclaimed only when BOTH conditions
 * hold for its latest result:
 *
 * 1. the Lead reviewed it: accepted a successful result, or closed a failed
 *    result that has no successful result (T03 accept/close); and
 * 2. the minimum retention elapsed, measured as Lead model steps since the
 *    latest result was returned (`retention.baseLeadStep` +
 *    `retention.minLeadSteps` captured when that result was returned, so a
 *    later settings change is never retroactive).
 *
 * Reclaim is logical: status becomes `reclaimed`, the record leaves the active
 * view, and the native child session/history and failure evidence are kept.
 */

/** The review that covers the latest result version, or null. */
export function reviewOf(record) {
  const version = record?.result?.version ?? 0
  if (version <= 0) return null
  const acceptance = record.acceptance
  if (acceptance !== null && acceptance !== undefined && acceptance.resultVersion === version) {
    return { kind: 'accepted', at: acceptance.acceptedAt }
  }
  const closure = record.closure
  if (closure !== null && closure !== undefined && closure.resultVersion === version) {
    return { kind: 'closed', at: closure.closedAt }
  }
  return null
}

/** True when this record captured a retention threshold and baseline. */
export function hasRetentionBaseline(retention) {
  return retention !== null && retention !== undefined
    && retention.resultReturnedAt !== null && retention.resultReturnedAt !== undefined
    && Number.isInteger(retention.minLeadSteps)
    && Number.isInteger(retention.baseLeadStep)
}

/**
 * Whether the minimum Lead-step retention captured for the result elapsed.
 * A record that never captured a threshold (written before T07) is never
 * treated as elapsed: the service stamps a fresh baseline instead.
 */
export function retentionSatisfied(retention, leadSteps) {
  if (!hasRetentionBaseline(retention)) return false
  const min = retention.minLeadSteps
  if (min <= 0) return true
  if (!Number.isFinite(leadSteps)) return false
  return leadSteps - retention.baseLeadStep >= min
}

/** Lead steps remaining before the retention elapses (0 when elapsed). */
export function retentionRemaining(retention, leadSteps) {
  if (retention === null || retention === undefined || retention.resultReturnedAt === null || retention.resultReturnedAt === undefined) return null
  if (!hasRetentionBaseline(retention)) return null
  const min = retention.minLeadSteps
  if (min <= 0) return 0
  if (!Number.isFinite(leadSteps)) return null
  return Math.max(0, retention.baseLeadStep + min - leadSteps)
}

/**
 * Decide whether a record can be logically reclaimed now.
 * Persistent agents are never auto-reclaimed (their session stays resumable).
 */
export function reclaimDecision(record, leadSteps) {
  if (record?.lifetime !== 'temporary') return { reclaim: false, reason: 'persistent' }
  if (!['in-retention', 'accepted-result', 'closed'].includes(record.status)) {
    return { reclaim: false, reason: 'status' }
  }
  if ((record.result?.version ?? 0) <= 0) return { reclaim: false, reason: 'no-result' }
  const review = reviewOf(record)
  if (review === null) return { reclaim: false, reason: 'review-required' }
  if (!retentionSatisfied(record.retention, leadSteps)) return { reclaim: false, reason: 'retention-pending' }
  return { reclaim: true, review }
}

/** Bounded retention view for AgentControl status/result. */
export function retentionView(record, leadSteps) {
  const retention = record?.retention
  if (retention === null || retention === undefined) return undefined
  if (retention.resultReturnedAt === null || retention.resultReturnedAt === undefined) return undefined
  const review = reviewOf(record)
  const remaining = retentionRemaining(retention, leadSteps)
  const reclaimedAt = retention.reclaimedAt ?? null
  const state = reclaimedAt !== null
    ? 'reclaimed'
    : review === null
      ? 'review-required'
      : remaining === null
        ? 'not-captured'
        : remaining === 0
          ? 'satisfied'
          : 'pending'
  return {
    state,
    result_returned_at: retention.resultReturnedAt,
    base_lead_step: Number.isInteger(retention.baseLeadStep) ? retention.baseLeadStep : null,
    min_lead_steps: Number.isInteger(retention.minLeadSteps) ? retention.minLeadSteps : null,
    lead_steps: Number.isFinite(leadSteps) ? leadSteps : null,
    remaining_lead_steps: remaining,
    reviewed: review !== null,
    review_kind: review?.kind ?? null,
    ...(reclaimedAt === null ? {} : { reclaimed_at: reclaimedAt }),
  }
}
