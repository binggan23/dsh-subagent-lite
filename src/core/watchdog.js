/**
 * Watchdog pure rules (T07). No clock, no storage, no host imports: the
 * service feeds it the observed progress state of one Lite execution and the
 * current settings, and gets back the anomaly (if any) to report.
 *
 * The documented rule (spec §8, Q67–Q68):
 *
 * - Checks run every `watchdogCheckMs` (default 5 minutes) while at least one
 *   Lite execution is active.
 * - A recognized wait (approval, user answer, teammate wait) is never an
 *   anomaly and suspends the no-progress clock.
 * - While a tool call is continuously in flight the 20-minute no-progress
 *   threshold never applies. Instead the same-tool rule applies: 45 minutes
 *   from the first dispatch of the continuous same-tool chain. The thresholds
 *   are alternatives, never additive.
 * - Otherwise the execution is stalled when it has had no visible progress
 *   for `watchdogNoProgressMs` (default 20 minutes).
 * - An anomaly is reported once; real progress clears it and starts a new
 *   baseline.
 */

/** Alert kinds persisted on the delegation record. */
export const WATCHDOG_ALERT_KINDS = Object.freeze(['no-progress', 'same-tool'])

/** Recognized pending waits excluded from "no progress" anomalies. */
export const WATCHDOG_WAIT_KINDS = Object.freeze(['approval-or-user', 'teammate'])

/** Tools whose in-flight call is a recognized teammate wait. */
export const WATCHDOG_WAIT_TOOL_NAMES = Object.freeze(['wait_agent'])

/** Delegation statuses that hold an active Lite execution under Watchdog. */
export const WATCHDOG_TARGET_STATUSES = Object.freeze(['starting', 'running'])

/** Bound on stored rechecks after an alert (the stop decision needs only a few). */
export const WATCHDOG_MAX_RECHECKS = 1000

/** Fresh in-memory progress state for one execution. */
export function emptyProgressState() {
  return {
    executionId: null,
    progressAt: null,
    chain: null, // { name, since } — continuous same-tool dispatch chain
    inFlight: [], // [{ callId, name, since }]
    waits: [], // [{ id, kind, since }]
  }
}

/** Empty durable watchdog block for a delegation record. */
export function emptyWatchdogBlock() {
  return {
    executionId: null,
    progressAt: null,
    alert: null, // { kind, at, since }
    rechecks: 0,
    waitKind: null,
    stopRequest: null, // { at }
    escalation: null, // { at, executionId }
  }
}

export function isWaitToolName(name) {
  return WATCHDOG_WAIT_TOOL_NAMES.includes(name)
}

/** Add a recognized wait; a duplicate id is ignored. */
export function addWait(state, { id, kind, at }) {
  if (state.waits.some(wait => wait.id === id)) return false
  state.waits.push({ id, kind, since: at })
  return true
}

/** End a recognized wait; ending the last wait resumes the no-progress clock. */
export function endWait(state, id, at) {
  const index = state.waits.findIndex(wait => wait.id === id)
  if (index < 0) return false
  state.waits.splice(index, 1)
  if (state.waits.length === 0) state.progressAt = at
  return true
}

/** A visible progress signal: reset the no-progress clock and the tool chain. */
export function markProgress(state, at) {
  state.progressAt = at
  state.chain = null
}

/**
 * A tool dispatch is visible progress: it resets the no-progress clock (and any
 * earlier alert), and starts/extends the continuous same-tool chain whose
 * 45-minute rule replaces the 20-minute rule while the call is in flight.
 * A known wait tool (`wait_agent`) becomes a teammate wait instead.
 */
export function markToolCall(state, { callId, name, at }) {
  if (isWaitToolName(name)) {
    state.progressAt = at
    addWait(state, { id: `tool:${callId}`, kind: 'teammate', at })
    return
  }
  state.progressAt = at
  state.inFlight = state.inFlight.filter(item => item.callId !== callId)
  state.inFlight.push({ callId, name, since: at })
  if (state.chain !== null && state.chain.name === name) return
  state.chain = { name, since: at }
}

/** A tool result ends its in-flight call and the continuous same-tool chain. */
export function markToolResult(state, { callId, at }) {
  const waitId = `tool:${callId}`
  if (state.waits.some(wait => wait.id === waitId)) {
    endWait(state, waitId, at)
    return
  }
  state.inFlight = state.inFlight.filter(item => item.callId !== callId)
  state.chain = null
  state.progressAt = at
}

/**
 * Evaluate one execution against the thresholds.
 * @returns `{ waitKind, anomaly }` where anomaly is `{ kind, since, elapsedMs, tool? }`
 *          or null. A recognized wait is never an anomaly.
 */
export function evaluateWatchdog({ state, settings, at }) {
  const wait = state.waits[0]
  if (wait !== undefined) return { waitKind: wait.kind, anomaly: null }
  if (state.chain !== null) {
    const elapsed = at - state.chain.since
    if (elapsed >= settings.watchdogSameToolMs) {
      return {
        waitKind: null,
        anomaly: { kind: 'same-tool', since: state.chain.since, elapsedMs: elapsed, tool: state.chain.name },
      }
    }
    // A tool call is in flight: the 20-minute rule is replaced by the 45-minute
    // same-tool rule and never added to it.
    return { waitKind: null, anomaly: null }
  }
  const since = state.progressAt
  const elapsed = at - since
  if (elapsed >= settings.watchdogNoProgressMs) {
    return { waitKind: null, anomaly: { kind: 'no-progress', since, elapsedMs: elapsed } }
  }
  return { waitKind: null, anomaly: null }
}

/**
 * True when this execution already has an outstanding alert. One alert covers
 * the whole stalled episode until real progress (or a recognized wait) clears
 * it; a kind change inside the same episode never re-alerts.
 */
export function alertCovers(watchdog, executionId) {
  if (watchdog === null || watchdog === undefined || watchdog.alert === null || watchdog.alert === undefined) return false
  return watchdog.executionId === executionId
}

/** Whether the auto-stop gate is satisfied for a persisted alert. */
export function autoStopDue({ watchdog, executionId, at, settings }) {
  if (settings.watchdogAutoStopEnabled !== true) return false
  const alert = watchdog?.alert
  if (alert === null || alert === undefined) return false
  if (watchdog.executionId !== executionId) return false
  if (at - alert.at < settings.watchdogAutoStopMinWaitMs) return false
  return (watchdog.rechecks ?? 0) >= settings.watchdogAutoStopChecks
}
