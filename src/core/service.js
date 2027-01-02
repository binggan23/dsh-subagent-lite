/**
 * The managed delegation service: the public boundary the Agent and
 * AgentControl tool handlers call. Owns acceptance, persistence-before-dispatch,
 * the per-tree ready FIFO, dependency/capacity waiting, freeze/unfreeze,
 * reminders, background result settlement, notification, and the bounded views.
 * All host access goes through injected ports (`clock`, `store`, `host`,
 * `roles`, `scheduler`).
 */
import { describeError, errorCodeOf, LiteError } from './errors.js'
import {
  applyTransition,
  createCounterRecord,
  createDelegationRecord,
  createSettingsRecord,
  createTreeRecord,
  DEFAULT_SETTINGS,
  delegationKey,
  delegationNumber,
  executionIdFor,
  nextActorOf,
  nextDelegationNumber,
  nextStepOf,
  SETTINGS_KEY,
  STATUS,
  TABLES,
  TERMINAL_STATUSES,
  trustKey,
} from './model.js'
import {
  cleanupEligibility,
  endedCleanupTargets,
} from './cleanup.js'
import {
  enqueueReady,
  holdsTaskActivity,
  isUnstartedStatus,
  readyQueueOf,
  removeReady,
  startFrozen,
  startWait,
  taskSnapshotOf,
  unstartedCount,
} from './queue.js'
import { buildContinuationPrompt, buildPromptText } from './prompt.js'
import { roleView } from './roles.js'
import { catalogSkillNames, intersectPermission, isBusinessToolName } from './authority.js'
import { IMPLEMENTED_CONTROL_ACTIONS, validateAgentArgs } from './validation.js'
import { boundText, LIMITS, sanitizeText, textFromContentBlocks } from '../shared/text.js'
import {
  buildRecoveryBlock,
  classifyRecovery,
  isRecoveryGated,
  recoveredDeliveryState,
  recoveryView,
} from './recovery.js'
import {
  addWait,
  alertCovers,
  autoStopDue,
  emptyProgressState,
  emptyWatchdogBlock,
  endWait,
  evaluateWatchdog,
  markProgress,
  markToolCall,
  markToolResult,
} from './watchdog.js'
import {
  hasRetentionBaseline,
  reclaimDecision,
  retentionView,
  reviewOf,
} from './retention.js'

const PUMP_TICK_MS = 5 * 60 * 1000
const FORK_QUEUE_WARNING = 'This Fork inherits the Lead conversation history at its actual start; messages added while it waits in the queue may be included. The currently unfinished step and its tool batch are excluded; the role hard constraints are re-checked at start.'
/**
 * B1-Fork: a Fork child cannot carry a Lite-owned agent preset (the fork
 * provider sets `agentPreset:false`), so the fail-closed protection a Spawn gets
 * does not apply. The Lead is warned on every Fork receipt instead of being
 * left to discover it.
 */
const FORK_PROTECTION_WARNING = 'A Fork child cannot carry the Lite preset: after this plugin is unloaded or disconnected, a cold resume of it may run wider than its role (live constraints still hold while loaded). Use Spawn for fail-closed cold resume.'
const MAX_UNSTARTED_CEILING = 1000
const MAX_REMINDER_MS = 30 * 24 * 60 * 60 * 1000
/** T07 bounds: retention steps, auto-stop rechecks and the persisted recheck list. */
const MAX_RETENTION_STEPS = 100000
const MAX_AUTO_STOP_CHECKS = 100
/** Hard floors: auto-stop always waits at least 10 minutes and 2 checks. */
const AUTO_STOP_MIN_WAIT_FLOOR_MS = 10 * 60 * 1000
const AUTO_STOP_MIN_CHECKS = 2
const WATCHDOG_RECHECKS_KEEP = 200

/** Confirmed terminal failure kinds that trigger task return reconciliation. */
const TERMINAL_FAILURE_KINDS = Object.freeze([
  'error',
  'refusal',
  'max-tokens',
  'step-budget-exhausted',
  'watchdog-stop-confirmed',
])

/** Map a native/Lite stop reason to a terminal failure kind, or null. */
function terminalFailureKindOf(stopReason) {
  if (typeof stopReason !== 'string') return null
  if (TERMINAL_FAILURE_KINDS.includes(stopReason)) return stopReason
  return null
}

const TASK_RETURN_REASON_MAX = 240
const TASK_RETURNS_KEEP = 60
const TASK_BLOCKS_KEEP = 20
/** Bounds for in-memory one-shot bookkeeping (oldest entries are evicted). */
const RECONCILED_TOKEN_LIMIT = 600
const BLOCKED_REPORT_LIMIT = 300

function rememberBoundedToken(set, token, limit) {
  if (set.has(token)) return
  set.add(token)
  while (set.size > limit) {
    const oldest = set.values().next().value
    set.delete(oldest)
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Host start/send error codes that prove the request was rejected before any
 * child existed or any message was accepted. Only these become a definite
 * `failed` delegation. Every other start/send error is ambiguous: the host may
 * have created the child or accepted the message and then failed to report
 * it, so the intent is preserved as needs-verification for the Lead to check.
 */
const PROVABLY_PRE_DISPATCH_CODES = Object.freeze([
  'UNAUTHORIZED',
  'UNSUPPORTED_CAPABILITY',
  'NO_PROVIDER',
  'INVALID_AGENT_NAME',
  'DUPLICATE_AGENT_NAME',
  'EXEC_HOST_CWD_UNSUPPORTED',
  'INVALID_ARGUMENT',
  'INVALID_REQUEST',
])

function isProvablyPreDispatch(error) {
  const code = errorCodeOf(error)
  if (typeof code !== 'string' || code === '') return false
  if (PROVABLY_PRE_DISPATCH_CODES.includes(code)) return true
  // Model resolution rejects before any host start.
  return code.startsWith('MODEL_')
}

/**
 * Create the Lite service over injected ports.
 * @param {object} ports - `clock`, `store`, `host`, `roles`, `scheduler`, `ids`,
 *   optional `log`.
 * @param {{ now: () => number }} ports.clock - all timestamps.
 * @param {{ read: Function, list: Function, write: Function, remove: Function, isUnknownOutcome: Function }} ports.store - persistence; `isUnknownOutcome(error)` decides unknown vs known write failure.
 * @param {object} ports.host - host adapter (subagents, tasks, notifications, native facts, ...).
 * @param {object} ports.roles - role catalog and trust store.
 * @param {{ setTimeout: (fn: Function, ms: number) => Function }} ports.scheduler - timers.
 * @param {{ reserveChildId: () => string }} ports.ids - required child-session id port. The pure core has no clock or randomness of its own: the host adapter supplies `node:crypto.randomUUID()`, tests supply a deterministic counter. Missing or malformed ports fail fast at construction.
 * @param {Function} [ports.log] - `(level, message, error)` logging sink.
 * @returns the managed delegation API.
 */
export function createLiteService({ clock, store, host, roles, scheduler, log = () => {}, ids }) {
  const chains = new Map()
  /** Reserved child session ids for creations (internal until the host confirms). */
  if (ids === undefined || ids === null || typeof ids.reserveChildId !== 'function') {
    throw new LiteError('INVALID_PORT', 'subagent-lite: createLiteService requires an `ids` port with reserveChildId(). The pure core has no clock or randomness of its own; the host adapter supplies node:crypto randomUUID and tests supply a deterministic counter.')
  }
  const idPort = ids
  /** Set once the startup recovery classification over persisted work has run. */
  let startupReconciled = false
  /** Latest bounded host capability/notice snapshot (set by the host adapter). */
  let capabilitySnapshot = null
  /** Trees already told about a capability loss (bounded one-shot dedupe). */
  const capabilityLossNotified = new Set()
  const notified = new Set()
  /** Foreground waiters keyed by tree/delegation/execution. */
  const waiters = new Map()
  /** Frozen-request notices already sent, keyed by tree/delegation/since (bounded). */
  const freezeNotified = new Set()
  /** Native `subagent/start` facts keyed by child session id, consumed at start. */
  const nativeStarts = new Map()
  /** Executions with a live activation watcher (their result is the end evidence). */
  const watched = new Set()
  /** Native `subagent/end` facts for watched executions, merged into settlement. */
  const nativeEnds = new Map()
  /** Native board snapshot captured at `subagent/end` time, keyed `session|run`. */
  const endSnapshots = new Map()
  /** Run ids bound to a Lite execution token from a native `subagent/start`. */
  const boundRuns = new Map()
  /** Child sessions whose next native start belongs to the pending execution token. */
  const pendingRunBind = new Map()
  const handoffNotified = new Set()
  /** Latest Lead caller per tree, used for notifications and dispatch. */
  const callersByTree = new Map()
  /** Reminder timers keyed `tree|delegation|kind|since`. */
  const reminderTimers = new Map()
  /** Latest native `subagent/start` per member session, in start order. */
  const memberRunStarts = new Map()
  let runSeq = 0
  let retrySeq = 0
  /** Reconciliation attempts already started, keyed by run/execution/member. */
  const reconciledTokens = new Set()
  /** One-shot blocked-old-work reports, keyed by tree/member/task/code. */
  const blockedWorkReports = new Set()
  let tickCancel = null
  let disposed = false
  /** False once the plugin starts stopping: no new delegation or continuation is accepted. */
  let accepting = true
  /** Summary of the one shutdown pass, exposed through the user API while it runs. */
  let shutdownState = null
  let settingsCache = null
  /** Watchdog progress state per execution token (tree|delegation|execution). */
  const progressStates = new Map()
  /** Child session id -> execution token, so host session events reach a record. */
  const progressByChild = new Map()
  /** One Watchdog check timer; armed only while a Lite execution is active. */
  let watchdogTimer = null
  /** One-shot stop-confirmation escalation timers keyed tree|delegation|execution|requestedAt. */
  const escalationTimers = new Map()
  /** Trees with a Lead-step counter write in flight (serialized per tree). */
  const leadStepChains = new Map()
  const startSignal = new AbortController().signal
  const timers = scheduler ?? { setTimeout: () => () => {} }
  const now = () => clock.now()
  const schedule = (fn, delay) => timers.setTimeout(fn, Math.max(0, delay))

  function tokenOf(treeId, delegationId, executionId) {
    return `${treeId}|${delegationId}|${executionId ?? ''}`
  }

  /**
   * Allocate a monotonically increasing per-delegation resume request id.
   * Ids must never be reused while an earlier request is still queued or in
   * flight: removal is by exact id, so a reused id could withdraw the wrong
   * message. Older records without `resumeRequestSeq` fall back to the
   * highest id still present in `resumeQueue`.
   */
  function reserveResumeRequestId(record) {
    let max = Number.isInteger(record.resumeRequestSeq) ? record.resumeRequestSeq : 0
    for (const entry of record.resumeQueue ?? []) {
      const match = /^q-(\d+)$/.exec(typeof entry.requestId === 'string' ? entry.requestId : '')
      if (match !== null) max = Math.max(max, Number(match[1]))
    }
    const seq = max + 1
    return { requestId: `q-${seq}`, seq }
  }

  function createWaiter(token, signal) {
    let resolve
    const promise = new Promise((done) => { resolve = done })
    const waiter = {
      promise,
      resolved: false,
      aborted: false,
      resolve: (record) => {
        if (waiter.resolved) return
        waiter.resolved = true
        if (waiter.offAbort !== undefined) waiter.offAbort()
        waiters.delete(token)
        resolve(record)
      },
      abort: () => {
        if (waiter.resolved) return
        waiter.resolved = true
        waiter.aborted = true
        waiter.offAbort = undefined
        waiters.delete(token)
        resolve({ aborted: true })
      },
    }
    waiters.set(token, waiter)
    if (signal !== undefined && signal !== null && typeof signal.addEventListener === 'function') {
      if (signal.aborted === true) {
        waiter.abort()
      } else {
        const onAbort = () => waiter.abort()
        signal.addEventListener('abort', onAbort, { once: true })
        waiter.offAbort = () => {
          try {
            signal.removeEventListener('abort', onAbort)
          } catch {
            // A signal implementation without removeEventListener is ignored.
          }
        }
      }
    }
    return waiter
  }

  function resolveWaiter(token, record) {
    const waiter = waiters.get(token)
    if (waiter !== undefined) waiter.resolve(record)
  }

  function dropWaiter(token) {
    const waiter = waiters.get(token)
    if (waiter !== undefined) {
      waiter.resolved = true
      if (waiter.offAbort !== undefined) waiter.offAbort()
      waiters.delete(token)
    }
  }

  function rememberNativeStart(info) {
    if (info === null || typeof info !== 'object' || typeof info.id !== 'string') return
    nativeStarts.set(info.id, info)
    while (nativeStarts.size > 200) {
      const oldest = nativeStarts.keys().next().value
      nativeStarts.delete(oldest)
    }
  }

  function claimNativeStart(childId) {
    const info = nativeStarts.get(childId)
    if (info === undefined) return null
    nativeStarts.delete(childId)
    return info
  }

  function withTreeLock(treeId, task) {
    const previous = chains.get(treeId) ?? Promise.resolve()
    const run = previous.then(task, task)
    chains.set(treeId, run.then(() => undefined, () => undefined))
    return run
  }

  function assertLead(caller, action) {
    if (caller === undefined || caller === null) {
      throw new LiteError('CALLER_REQUIRED', `Agent or AgentControl ${action} requires a calling agent (exec.agent was undefined).`)
    }
    if (caller.rootId !== caller.id) {
      throw new LiteError('LEAD_ONLY', `Only the tree root (Lead) may ${action}; a subagent cannot delegate work, manage other members, or query another tree.`)
    }
  }


  // ---- restart recovery (T06) --------------------------------------------

  let startupPromise = null
  /** Last startup reconciliation failure (bounded); null once reconciliation succeeded. */
  let startupReconcileError = null

  function emptyNativeFacts() {
    return { available: false, member: null, session: null, task: null }
  }

  async function nativeFactsFor(record) {
    if (typeof host.nativeFacts !== 'function') return emptyNativeFacts()
    try {
      const facts = await host.nativeFacts({
        treeId: record.treeId,
        childSessionId: record.childSessionId ?? null,
        reservedChildId: record.execution?.reservedChildId ?? null,
        taskId: record.task?.teamTaskId ?? null,
      })
      if (facts === null || facts === undefined || typeof facts !== 'object') return emptyNativeFacts()
      return {
        available: facts.available === true,
        member: facts.member ?? null,
        session: facts.session ?? null,
        task: facts.task ?? null,
      }
    } catch (error) {
      log('warn', `subagent-lite: could not read native facts for ${record.delegationId}`, error)
      return emptyNativeFacts()
    }
  }

  /**
   * Ensure pre-restart work was classified exactly once for this instance.
   * Fail-closed: dispatch stays blocked until every persisted record was
   * classified and its recovery gate recorded successfully. A failure never
   * marks the reconciliation as done; the next Lead action or pump retries.
   */
  async function reconcileStartup() {
    if (startupReconciled) return
    if (startupPromise === null) {
      startupPromise = (async () => {
        try {
          const result = await runStartupRecovery()
          if (result.ok === true) {
            startupReconciled = true
            startupReconcileError = null
          } else {
            startupReconcileError = {
              code: result.code ?? 'RECOVERY_CLASSIFICATION_FAILED',
              detail: result.detail ?? 'restart reconciliation did not finish',
              at: now(),
              delegations: (result.failures ?? []).slice(0, 20),
            }
            log('error', `subagent-lite: restart reconciliation failed (${startupReconcileError.code}); dispatch stays blocked until it succeeds`, { failures: startupReconcileError.delegations })
          }
        } catch (error) {
          // Any unexpected error keeps dispatch blocked; it never unblocks the
          // not-yet-classified records.
          startupReconcileError = {
            code: 'RECOVERY_CLASSIFICATION_FAILED',
            detail: describeError(error),
            at: now(),
            delegations: [],
          }
          log('error', 'subagent-lite: restart reconciliation threw; dispatch stays blocked', error)
        } finally {
          startupPromise = null
        }
      })()
    }
    return startupPromise
  }

  async function runStartupRecovery() {
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch (error) {
      // Storage is unreadable: block dispatch instead of pretending nothing
      // exists. The next call/retry lists again.
      log('warn', 'subagent-lite: could not list delegations for restart recovery; new dispatch stays blocked until the store is readable', error)
      return {
        ok: false,
        code: 'RECOVERY_READ_FAILED',
        detail: `the delegation table could not be read: ${describeError(error)}`,
        failures: [],
      }
    }
    const failures = []
    for (const record of all) {
      if (record === null || typeof record !== 'object'
        || typeof record.delegationId !== 'string' || typeof record.treeId !== 'string'
        || record.execution === null || record.execution === undefined) {
        failures.push({
          delegation_id: record !== null && typeof record === 'object' && typeof record.delegationId === 'string' ? record.delegationId : null,
          code: 'RECOVERY_RECORD_INVALID',
          detail: 'a stored delegation record is malformed and could not be classified',
        })
        continue
      }
      try {
        const key = delegationKey(record.treeId, record.delegationId)
        const facts = await nativeFactsFor(record)
        const classification = classifyRecovery(record, facts)
        const at = now()
        const next = structuredClone(record)
        next.recovery = buildRecoveryBlock(classification, at)
        if (classification.category === 'possibly-executed' && next.delivery.state === 'pending-delivery') {
          next.delivery = recoveredDeliveryState(record, facts)
          if (next.delivery.state === 'unknown' && !next.recovery.evidence.some(item => item.kind === 'delivery-unknown')) {
            next.recovery.evidence.push({ kind: 'delivery-unknown', detail: 'the dispatch intent was persisted but the host acceptance of the prompt/message could not be proven; it will not be resent', ref: null })
          }
        }
        if (classification.category === 'terminal') {
          // A pending result notification across a restart is unproven delivery:
          // never resend it; the Lead can read the persisted result instead.
          if (next.result?.notification === 'pending-delivery') {
            next.result = { ...next.result, notification: 'unknown', notifiedAt: null }
          }
          if (next.handoff?.notification === 'pending-delivery') {
            next.handoff = { ...next.handoff, notification: 'unknown', notifiedAt: null }
          }
        }
        next.updatedAt = at
        try {
          await persistRecord(key, next)
        } catch (error) {
          failures.push({ delegation_id: record.delegationId, code: 'RECOVERY_WRITE_FAILED', detail: describeError(error) })
          continue
        }
        if (isRecoveryGated(next)) {
          // Gated work never waits in the ready FIFO behind new work: it is
          // re-entered with a fresh ready time only after Lead confirmation.
          await removeQueueEntry(record.treeId, record.delegationId)
        }
      } catch (error) {
        failures.push({ delegation_id: record.delegationId, code: 'RECOVERY_CLASSIFICATION_FAILED', detail: describeError(error) })
      }
    }
    if (failures.length > 0) {
      return {
        ok: false,
        code: failures[0].code,
        detail: `${failures.length} delegation(s) could not be classified: ${failures[0].detail}`,
        failures,
      }
    }
    // A stop request that was still awaiting end evidence when the process
    // stopped keeps its one-shot escalation: re-arm it for the remaining
    // window (recovery gating is preserved; the reminder is not end evidence).
    await armPendingStopEscalations()
    return { ok: true, failures: [] }
  }

  /** Arm one escalation timer for every stopping record without a sent one. */
  async function armPendingStopEscalations() {
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch {
      return
    }
    for (const record of all) {
      if (record.status !== STATUS.STOPPING) continue
      const stop = record.stop
      if (stop === null || stop === undefined) continue
      const watchdog = record.watchdog ?? emptyWatchdogBlock()
      if (watchdog.escalation !== null && watchdog.escalation !== undefined
        && watchdog.escalation.executionId === record.execution.id) continue
      await armStopEscalation(record)
    }
  }

  function recoveryStatusView() {
    return {
      reconciled: startupReconciled === true,
      ...(startupReconcileError === null ? {} : {
        error: {
          code: startupReconcileError.code,
          detail: String(startupReconcileError.detail ?? '').slice(0, 240),
          at: startupReconcileError.at,
          delegations: (startupReconcileError.delegations ?? []).slice(0, 10).map(item => ({
            delegation_id: item.delegation_id ?? null,
            code: item.code,
            detail: String(item.detail ?? '').slice(0, 240),
          })),
        },
      }),
    }
  }

  function recoveryNotices() {
    if (startupReconciled) return []
    return [{
      code: 'RECOVERY_UNRESOLVED',
      severity: 'error',
      capability: 'recovery',
      message: `Restart reconciliation of saved delegations has not completed (${startupReconcileError?.code ?? 'RECOVERY_PENDING'}): dispatch stays blocked until it succeeds; saved records are kept and a Lead action retries it.`,
    }]
  }

  function recoveryConfirmed(record, at, disposition, extra = {}) {
    const recovery = record.recovery ?? { category: 'unstarted', state: 'pending-confirmation', requires: 'lead-confirmation', at, evidence: [], verify: '' }
    return {
      ...recovery,
      state: 'confirmed',
      confirmedAt: at,
      confirmedBy: 'lead',
      disposition,
      ...extra,
    }
  }

  async function recoveryQueuedReceipt(record) {
    const receipt = {
      action: 'resume',
      state: 'queued',
      delegation_id: record.delegationId,
      status: record.status,
      role: record.role.name,
      lifetime: record.lifetime,
      background: true,
      next_actor: nextActorOf(record.status),
      wait_reason: record.waitReason?.kind ?? record.status,
      queue_reason: record.status === STATUS.WAITING_DEPENDENCY ? 'waiting-dependency' : 'waiting-capacity',
      ...taskFieldsOf(record),
      message: `Delegation ${record.delegationId} was confirmed as never started and re-entered the ready queue with a new ready time. Nothing is created before a free slot is admitted.`,
    }
    if (record.waitReason?.readyAt !== undefined && record.waitReason.readyAt !== null) receipt.ready_at = record.waitReason.readyAt
    if (record.childSessionId !== null && record.childSessionId !== undefined) receipt.child_session_id = record.childSessionId
    return receipt
  }

  /**
   * Confirm one provably-unstarted pre-restart request: revalidate project,
   * role trust, model and task authorization, then re-enter the ready queue
   * with a new ready time. Frozen conditions still go through revalidation.
   */
  async function confirmUnstarted({ caller, record, key, treeId, message = '', bypassCategory = false }) {
    if (!bypassCategory && (record.recovery === null || record.recovery === undefined || record.recovery.category !== 'unstarted')) {
      throw new LiteError('RECOVERY_NOT_UNSTARTED', `Delegation ${record.delegationId} is not provably unstarted; it must be checked individually with confirm:true. Nothing was changed.`)
    }
    const hasChild = record.childSessionId !== null && record.childSessionId !== undefined
    if (record.status === STATUS.FROZEN) {
      const receipt = await confirmFrozen({ caller, record, key, treeId, message })
      const stored = await store.read(TABLES.delegations, key).catch(() => undefined)
      if (stored !== undefined && stored !== null) {
        const at = now()
        await persistRecord(key, { ...stored, recovery: recoveryConfirmed(stored, at, 'confirmed') }).catch(error => {
          log('warn', `subagent-lite: could not record the Lead confirmation for ${record.delegationId}`, error)
        })
      }
      return receipt
    }
    if (!hasChild && message !== '') {
      throw new LiteError('INVALID_ARGUMENT', `Delegation ${record.delegationId} has no child session; it never started, so resume only confirms it and accepts no instruction. Nothing was changed.`)
    }
    // A pending payload that cannot be reconstructed is never guessed.
    if (!hasChild) {
      const hasWork = (record.task.text !== null && record.task.text !== undefined)
        || (record.task.teamTaskId !== null && record.task.teamTaskId !== undefined)
      if (!hasWork) {
        throw new LiteError('PAYLOAD_UNAVAILABLE', `Delegation ${record.delegationId} has no stored work prompt to reconstruct and no team task reference. It will not be guessed or resent; cancel it and submit a new delegation. Nothing was started.`)
      }
    } else {
      const queue = record.resumeQueue ?? []
      const hasMessage = queue.length > 0 && typeof queue[0].message === 'string' && queue[0].message.trim() !== ''
      if (!hasMessage && message.trim() === '') {
        throw new LiteError('PAYLOAD_UNAVAILABLE', `Delegation ${record.delegationId} has no pending continuation message stored (it may have been cleared). The original instruction will not be reconstructed or resent; send a new explicit resume message. Nothing was started.`)
      }
    }

    // A dependency wait is confirmed and re-enters the dependency wait with a
    // fresh phase; it only moves to the ready FIFO when dependencies clear.
    if (record.status === STATUS.WAITING_DEPENDENCY) {
      const verdict = await evaluateDependency(caller, record)
      if (verdict.kind === 'freeze') {
        await freezeRecord(record, verdict, key)
        throw new LiteError(verdict.code ?? 'REVALIDATION_FAILED', `Delegation ${record.delegationId} was not confirmed: ${verdict.detail ?? verdict.reason}. It stays frozen for the Lead. Nothing started.`)
      }
      if (verdict.kind !== 'ready') {
        const at = now()
        const next = {
          ...structuredClone(record),
          recovery: recoveryConfirmed(record, at, 'confirmed'),
          waitReason: startWait('dependency', at, { detail: `task ${record.task.teamTaskId} is blocked by incomplete dependencies` }),
          updatedAt: at,
        }
        await persistRecord(key, next)
        ensureReminder(next, await readSettings())
        return recoveryQueuedReceipt(next)
      }
    }

    const verdict = hasChild
      ? await revalidateResumeAtDequeue(caller, record)
      : await revalidateNewAtDequeue(caller, record)
    if (verdict.ok !== true) {
      await freezeRecord(record, verdict.freeze, key)
      throw new LiteError(verdict.freeze.code ?? 'REVALIDATION_FAILED', `Delegation ${record.delegationId} was not confirmed: ${verdict.freeze.detail ?? verdict.freeze.reason}. It stays frozen for the Lead; nothing started.`)
    }

    const at = now()
    const base = structuredClone(record)
    base.recovery = recoveryConfirmed(record, at, 'requeued')
    base.frozen = null
    // Re-adoption must keep the start-time captured grant: a plain snapshot
    // would drop `role.captured` and let a rebuilt session resolve `inherit`
    // against the current catalog (picking up tools/skills added after the
    // execution started). `liveInherit` stays only for a legacy record that
    // never had a capture.
    base.role = roleSnapshotWithGrant(verdict.plan.role, verdict.plan.projectRoot, verdict.plan, { captured: record.role?.captured })
    if (hasChild) {
      if (message.trim() !== '') {
        const reservation = reserveResumeRequestId(base)
        base.resumeRequestSeq = reservation.seq
        base.resumeQueue = [...(base.resumeQueue ?? []), { requestId: reservation.requestId, message, at }]
      }
      base.resumeBaseStatus = record.resumeBaseStatus ?? record.status
      base.resumeBaseDelivery = record.resumeBaseDelivery ?? record.delivery
    } else {
      base.execution = { ...base.execution, reservedChildId: null, intentAt: null, priorRunId: null, adopted: false }
    }
    base.delivery = { ...base.delivery, state: 'pending-delivery', messageId: null, updatedAt: at, intentAt: null }
    const transitioned = applyTransition(base, {
      to: STATUS.WAITING_CAPACITY,
      at,
      reason: 'recovery-confirmed',
      callerScope: 'lead',
      evidence: { kind: 'recovery-confirmed', ref: record.recovery.category },
    }).record
    const next = {
      ...transitioned,
      waitReason: startWait('capacity', at, { readyAt: at }),
      updatedAt: at,
    }
    try {
      await persistRecord(key, next)
    } catch (error) {
      throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the confirmation of ${record.delegationId} (${describeError(error)}); nothing was queued.`, { cause: error })
    }
    await removeQueueEntry(treeId, record.delegationId)
    await addQueueEntry(treeId, {
      delegationId: record.delegationId,
      kind: hasChild ? 'resume' : 'new',
      readyAt: at,
      ...(hasChild && (next.resumeQueue ?? []).length > 0 ? { requestId: next.resumeQueue[0].requestId } : {}),
      at,
    })
    await pumpLocked(treeId, {})
    const current = (await store.read(TABLES.delegations, key).catch(() => undefined)) ?? next
    if (current.status === STATUS.RUNNING || current.status === STATUS.STARTING) {
      return hasChild
        ? resumeRunningReceipt(current, current.execution.id)
        : {
            action: 'resume',
            state: 'running',
            delegation_id: current.delegationId,
            status: current.status,
            role: current.role.name,
            lifetime: current.lifetime,
            background: true,
            next_actor: nextActorOf(current.status),
            ...taskFieldsOf(current),
            ...(current.member.name !== null ? { member_name: current.member.name } : {}),
            ...(current.childSessionId !== null ? { child_session_id: current.childSessionId } : {}),
            ...(current.execution.id !== null ? { execution_id: current.execution.id } : {}),
            message: `Delegation ${current.delegationId} was confirmed and started after restart.`,
          }
    }
    if (current.status === STATUS.FAILED) return failureReceiptFromRecord(current)
    if (current.status === STATUS.FROZEN) return resumeStateReceipt(current, hasChild)
    if (current.status === STATUS.WAITING_DEPENDENCY) return recoveryQueuedReceipt(current)
    return recoveryQueuedReceipt(current)
  }

  async function confirmRecoveryBatch({ caller, treeId, ids }) {
    const loaded = []
    const invalid = []
    const seen = new Set()
    for (const rawId of ids) {
      if (seen.has(rawId)) continue
      seen.add(rawId)
      let record
      try {
        record = await store.read(TABLES.delegations, delegationKey(treeId, rawId))
      } catch (error) {
        throw new LiteError('STORAGE_READ_FAILED', `Could not read delegation ${rawId} (${describeError(error)}). Nothing was confirmed.`)
      }
      if (record === undefined || record === null) {
        if (await findOtherTree(treeId, rawId)) {
          throw new LiteError('CROSS_TREE_DENIED', `Delegation ${rawId} belongs to another agent tree; nothing was confirmed.`)
        }
        throw new LiteError('DELEGATION_NOT_FOUND', `No delegation ${rawId} exists in this agent tree. Nothing was confirmed.`)
      }
      if (record.recovery === null || record.recovery === undefined
        || record.recovery.category !== 'unstarted'
        || record.recovery.state !== 'pending-confirmation') {
        invalid.push(rawId)
        continue
      }
      loaded.push(record)
    }
    if (invalid.length > 0) {
      throw new LiteError('NOT_BATCH_CONFIRMABLE', `Only provably-unstarted requests can be batch-confirmed. Check these individually with AgentControl resume {delegation_id, confirm:true} after reviewing their evidence: ${invalid.join(', ')}. Nothing was changed.`)
    }
    const confirmed = []
    for (const record of loaded) {
      const key = delegationKey(treeId, record.delegationId)
      const receipt = await confirmUnstarted({ caller, record, key, treeId, message: '' })
      confirmed.push({
        delegation_id: record.delegationId,
        status: receipt.status,
        state: receipt.state,
      })
    }
    return {
      action: 'resume',
      state: 'confirmed',
      confirmed,
      message: `${confirmed.length} provably-unstarted request(s) were confirmed by the Lead and revalidated; each re-entered the ready queue with a new ready time and nothing is resent or created twice.`,
    }
  }


  /**
   * Item-by-item Lead confirmation of a possibly-executed record. The native
   * facts decide what happened; Lite never creates, resends or reclaims again.
   */
  async function confirmPossiblyExecuted({ caller, record, key, treeId, confirm }) {
    if (confirm !== true) {
      throw new LiteError('RECOVERY_VERIFICATION_REQUIRED', `Delegation ${record.delegationId} may have executed before the restart and was not auto-verified. Review the native evidence, then confirm individually with AgentControl resume {delegation_id:"${record.delegationId}", confirm:true}. ${record.recovery?.verify ?? ''} Nothing was started, resent or reclaimed.`)
    }
    const facts = await nativeFactsFor(record)
    const at = now()
    const reserved = record.execution?.reservedChildId ?? null
    const childId = record.childSessionId ?? reserved
    const isCreation = record.childSessionId === null || record.childSessionId === undefined
    const member = facts.member
    const session = facts.session
    const sessionAvailable = session !== null && session.available === true
    const childExists = childId !== null && childId !== undefined && (member?.present === true || session?.exists === true)
    const activeRunId = sessionAvailable ? (session.activeRunId ?? null) : null
    const lastRunId = sessionAvailable ? (session.lastRunId ?? null) : null
    const lastStop = sessionAvailable ? (session.lastStopReason ?? null) : null
    const priorRunId = record.execution?.priorRunId ?? null
    let runStarted
    if (sessionAvailable) {
      if (activeRunId !== null) runStarted = true
      else if (isCreation) runStarted = lastRunId !== null
      else runStarted = lastRunId !== null && lastRunId !== priorRunId
    } else {
      runStarted = member?.running === true
    }

    const base = structuredClone(record)
    base.recovery = recoveryConfirmed(record, at, 'checked')
    if (childExists && (base.childSessionId === null || base.childSessionId === undefined) && reserved !== null) {
      base.childSessionId = reserved
    }
    if (typeof member?.name === 'string' && member.name !== '' && (base.member.name === null || base.member.name === undefined)) {
      base.member = { name: member.name }
    }
    base.execution = { ...base.execution, reservedChildId: null, intentAt: null, priorRunId: null }

    // Task claim delivery reconciled from the native owner/revision; the claim
    // is never retried or reclaimed by recovery.
    if (record.task?.teamTaskId && facts.task?.available === true) {
      if (facts.task.exists === false) {
        base.taskClaim = { state: 'unverified', delivery: 'unknown', at, code: 'TASK_NOT_FOUND', detail: 'the bound team task was not found during recovery; no claim was retried' }
      } else if (childId !== null && childId !== undefined && facts.task.ownerId === childId && facts.task.status === 'in_progress') {
        base.taskClaim = { state: 'claimed', delivery: 'received', at, revision: facts.task.revision ?? null, ownerId: facts.task.ownerId ?? null, persistence: 'observed' }
        base.task = {
          ...base.task,
          ...taskSnapshotOf({
            ...record.task,
            revision: facts.task.revision ?? record.task.revision,
            status: facts.task.status ?? record.task.status,
            ownerId: facts.task.ownerId ?? record.task.ownerId,
            ready: record.task.ready,
          }, at),
        }
      } else {
        base.taskClaim = {
          state: 'unverified',
          delivery: 'unknown',
          at,
          code: 'TASK_CLAIM_UNVERIFIED',
          detail: `task ${record.task.teamTaskId} was not observed as owned by this member during recovery; no claim was retried`,
          revision: facts.task.revision ?? null,
          ownerId: facts.task.ownerId ?? null,
        }
      }
    }

    const persist = async (next) => {
      try {
        await persistRecord(key, next)
        return next
      } catch (error) {
        throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the verification of ${record.delegationId} (${describeError(error)}). Nothing was started or resent.`, { cause: error })
      }
    }

    // 0. Unreadable native facts are never proof of non-creation. Keep the
    // record unverified (no requeue, no resend, no recreation) and let the
    // Lead retry the confirmation once the catalog is readable.
    if (facts.available !== true) {
      base.recovery = { ...recoveryConfirmed(record, at, 'native-facts-unavailable'), resumeAllowed: false }
      base.delivery = { ...base.delivery, intentAt: null }
      let next = base
      if (base.status !== STATUS.NEEDS_VERIFICATION) {
        next = applyTransition(base, {
          to: STATUS.NEEDS_VERIFICATION,
          at,
          reason: 'recovery-native-facts-unavailable',
          callerScope: 'lead',
          evidence: { kind: 'recovery-native-facts-unavailable', ref: childId ?? null },
        }).record
      }
      next.updatedAt = at
      await persist(next)
      return {
        action: 'resume',
        state: 'needs-verification',
        delegation_id: record.delegationId,
        status: next.status,
        role: record.role.name,
        lifetime: record.lifetime,
        background: true,
        next_actor: nextActorOf(next.status),
        ...taskFieldsOf(next),
        ...(next.member.name !== null && next.member.name !== undefined ? { member_name: next.member.name } : {}),
        ...(next.childSessionId !== null ? { child_session_id: next.childSessionId } : {}),
        ...(next.execution.id !== null ? { execution_id: next.execution.id } : {}),
        message: `Delegation ${record.delegationId} was checked, but the native member/session catalog is unreadable, so it is NOT proven that nothing was created. Nothing was recreated, resent or requeued; the record stays needs-verification. Retry AgentControl resume {delegation_id:"${record.delegationId}", confirm:true} once the catalog is readable.`,
      }
    }

    // 1. A native run is evidenced: adopt it; never create or resend.
    if (childExists && runStarted) {
      base.delivery = { ...base.delivery, state: 'received', messageId: base.delivery.messageId ?? null, updatedAt: at, intentAt: null }
      base.execution = {
        ...base.execution,
        nativeRunId: activeRunId ?? lastRunId ?? base.execution.nativeRunId ?? null,
        startedAt: base.execution.startedAt ?? at,
        adopted: true,
      }
      if (activeRunId !== null) {
        base.recovery = { ...base.recovery, disposition: 'adopted-live-run' }
        if (!isCreation) {
          // The continuation message was accepted (a new run started): remove
          // its pending copy from the queue without sending it again.
          base.resumeQueue = (base.resumeQueue ?? []).slice(1)
          base.resumeBaseStatus = null
          base.resumeBaseDelivery = null
        }
        // The host has confirmed delivery for a creation as well: the stored
        // prompt copy is no longer pending and must not outlive the run
        // (same rule as the ordinary starting -> running transition, T10).
        base.task = { ...base.task, text: null }
        let next = base
        if (base.status === STATUS.STARTING || base.status === STATUS.NEEDS_VERIFICATION) {
          next = applyTransition(base, {
            to: STATUS.RUNNING,
            at,
            reason: 'recovery-adopted-host-run',
            callerScope: 'lead',
            evidence: { kind: 'recovery-adopted-host-run', ref: activeRunId },
          }).record
        }
        // T07: an adopted run is observed by the Watchdog from now on with a
        // fresh baseline; earlier unobserved time never counts as a stall.
        if (next.status === STATUS.RUNNING) {
          next.watchdog = startWatchdogExecution(next, at, { baselineAt: at }).watchdog
        }
        next.updatedAt = at
        await persist(next)
        // The adopted run was not started by this process (a real restart
        // dropped every in-memory role session): bind the live child back to
        // its captured grant and task state through the host adapter.
        if (typeof host.attachRoleSession === 'function') {
          try {
            await host.attachRoleSession(next)
          } catch (error) {
            log('warn', `subagent-lite: could not bind adopted child ${next.childSessionId} to its role session`, error)
          }
        }
        if (next.status === STATUS.RUNNING) armWatchdog()
        if (next.status === STATUS.STOPPING) await armStopEscalation(next)
        return {
          action: 'resume',
          state: next.status === STATUS.STOPPING ? 'stopping' : 'running',
          delegation_id: record.delegationId,
          status: next.status,
          role: record.role.name,
          lifetime: record.lifetime,
          background: true,
          next_actor: nextActorOf(next.status),
          ...taskFieldsOf(next),
          ...(next.member.name !== null && next.member.name !== undefined ? { member_name: next.member.name } : {}),
          ...(next.childSessionId !== null ? { child_session_id: next.childSessionId } : {}),
          ...(next.execution.id !== null ? { execution_id: next.execution.id } : {}),
          ...(next.execution.nativeRunId !== null ? { recovery_run_id: next.execution.nativeRunId } : {}),
          message: `Delegation ${record.delegationId} was verified: the host is already running native run ${activeRunId} for child ${next.childSessionId}. Lite adopted that run as evidence and did not create or resend anything; its end settles the result once.`,
        }
      }
      // The native run already ended: restore the final result from the host
      // evidence (startedAt/endedAt and stop reason) without any new start.
      if (lastRunId !== null && lastStop !== null) {
        base.recovery = { ...base.recovery, disposition: 'recovered-native-result' }
        if (!isCreation) {
          base.resumeQueue = (base.resumeQueue ?? []).slice(1)
          base.resumeBaseStatus = null
          base.resumeBaseDelivery = null
        }
        base.task = { ...base.task, text: null }
        let adopted = base
        if (base.status === STATUS.STARTING || base.status === STATUS.NEEDS_VERIFICATION) {
          adopted = applyTransition(base, {
            to: STATUS.RUNNING,
            at,
            reason: 'recovery-adopted-native-run',
            callerScope: 'lead',
            evidence: { kind: 'recovery-adopted-native-run', ref: lastRunId },
          }).record
        }
        adopted.updatedAt = at
        await persist(adopted)
        const outputText = typeof session.lastOutputText === 'string' ? session.lastOutputText : ''
        const outcome = {
          ok: true,
          result: {
            stopReason: lastStop,
            output: outputText === '' ? [] : [{ type: 'text', text: outputText }],
          },
        }
        const settled = await settleExecution({
          treeId,
          key,
          delegationId: record.delegationId,
          executionId: adopted.execution.id,
          fallback: adopted,
          caller,
          outcome,
        })
        const final = settled ?? adopted
        return {
          action: 'resume',
          state: final.status === STATUS.WAITING_LEAD ? 'waiting-lead' : 'verified',
          delegation_id: record.delegationId,
          status: final.status,
          role: record.role.name,
          lifetime: record.lifetime,
          background: true,
          next_actor: nextActorOf(final.status),
          ...taskFieldsOf(final),
          ...(final.member.name !== null && final.member.name !== undefined ? { member_name: final.member.name } : {}),
          ...(final.childSessionId !== null ? { child_session_id: final.childSessionId } : {}),
          ...(final.execution.id !== null ? { execution_id: final.execution.id } : {}),
          ...(final.result.version > 0 ? { result_version: final.result.version } : {}),
          ...(final.result.stopReason !== null ? { stop_reason: final.result.stopReason } : {}),
          message: `Delegation ${record.delegationId} was verified: native run ${lastRunId} ended with ${lastStop}. The result was restored from the host evidence without starting again; the stored result is authoritative.`,
        }
      }
      // A run started but its stop reason is not available: outcome unknown.
      base.recovery = {
        ...base.recovery,
        disposition: 'run-outcome-unknown',
        resumeAllowed: member?.running !== true && activeRunId === null,
      }
      base.delivery = { ...base.delivery, state: 'received', messageId: base.delivery.messageId ?? null, updatedAt: at, intentAt: null }
      let next = base
      if (base.status !== STATUS.NEEDS_VERIFICATION) {
        next = applyTransition(base, {
          to: STATUS.NEEDS_VERIFICATION,
          at,
          reason: 'recovery-run-outcome-unknown',
          callerScope: 'lead',
          evidence: { kind: 'recovery-run-outcome-unknown', ref: lastRunId ?? null },
        }).record
      }
      next.updatedAt = at
      await persist(next)
      return {
        action: 'resume',
        state: 'needs-verification',
        delegation_id: record.delegationId,
        status: next.status,
        role: record.role.name,
        lifetime: record.lifetime,
        background: true,
        next_actor: nextActorOf(next.status),
        ...taskFieldsOf(next),
        ...(next.childSessionId !== null ? { child_session_id: next.childSessionId } : {}),
        ...(next.execution.id !== null ? { execution_id: next.execution.id } : {}),
        message: `Delegation ${record.delegationId} was verified: a native run started for child ${next.childSessionId ?? 'unknown'} but its stop reason is unavailable, so the outcome stays unknown. Nothing was resent or created; inspect the child session or resume with a new instruction.`,
      }
    }

    // 2. Child exists but no run evidence: the pending delivery or the run
    // outcome is unproven. Never resend; report and let the Lead decide.
    if (childExists && !runStarted) {
      // A record still in `starting` is an in-flight creation/message attempt:
      // its acceptance is unproven even if reconciliation already marked the
      // delivery unknown. A running record whose delivery was received is a
      // different case: only the outcome is unproven.
      const pendingAttempt = record.status === STATUS.STARTING
      const pendingDelivery = pendingAttempt || base.delivery.state === 'pending-delivery' || base.delivery.state === 'none'
      const disposition = pendingDelivery ? 'delivery-unknown' : 'run-outcome-unknown'
      base.recovery = {
        ...base.recovery,
        disposition,
        // A fresh explicit Lead instruction is allowed only when the native
        // facts prove no earlier execution is still live on that session.
        resumeAllowed: member?.running !== true && activeRunId === null,
      }
      base.delivery = {
        ...base.delivery,
        state: pendingDelivery ? 'unknown' : base.delivery.state,
        messageId: base.delivery.messageId ?? null,
        updatedAt: at,
        intentAt: null,
      }
      // The unproven queued continuation is not resent; its text is dropped
      // after the Lead's check so it cannot leak into a later resume.
      if (pendingDelivery && (base.resumeQueue ?? []).length > 0) {
        base.recovery.evidence.push({ kind: 'payload-cleared', detail: 'the unproven queued message was not resent and its extra stored copy was cleared after the Lead check', ref: null })
        base.resumeQueue = []
        base.resumeBaseStatus = null
        base.resumeBaseDelivery = null
      }
      if (pendingDelivery) base.task = { ...base.task, text: null }
      let next = base
      if (base.status !== STATUS.NEEDS_VERIFICATION) {
        next = applyTransition(base, {
          to: STATUS.NEEDS_VERIFICATION,
          at,
          reason: pendingDelivery ? 'recovery-delivery-unknown' : 'recovery-run-outcome-unknown',
          callerScope: 'lead',
          evidence: { kind: pendingDelivery ? 'recovery-delivery-unknown' : 'recovery-run-outcome-unknown', ref: childId },
        }).record
      }
      next.updatedAt = at
      await persist(next)
      return {
        action: 'resume',
        state: 'needs-verification',
        delegation_id: record.delegationId,
        status: next.status,
        role: record.role.name,
        lifetime: record.lifetime,
        background: true,
        next_actor: nextActorOf(next.status),
        ...taskFieldsOf(next),
        ...(next.childSessionId !== null ? { child_session_id: next.childSessionId } : {}),
        ...(next.execution.id !== null ? { execution_id: next.execution.id } : {}),
        message: pendingDelivery
          ? `Delegation ${record.delegationId} was verified: child session ${next.childSessionId ?? 'unknown'} exists but no run or prompt acceptance is proven. Delivery stays unknown and the pending message was not resent; send a new explicit resume message if you want to continue that session.`
          : `Delegation ${record.delegationId} was verified: child session ${next.childSessionId ?? 'unknown'} exists but no active run or native run facts were found. The outcome stays unknown; nothing was resent, recreated or reclaimed. Inspect the child session or close the delegation.`,
      }
    }

    // 3. Nothing was created (or the child session is gone): revalidate and
    // re-enter the queue for a fresh dispatch, with a new ready time.
    if (!childExists) {
      if (isCreation) {
        return confirmUnstarted({ caller, record, key, treeId, message: '', bypassCategory: true })
      }
      // A continuation whose target session no longer exists cannot be resumed.
      base.recovery = { ...base.recovery, disposition: 'child-session-absent' }
      base.delivery = { ...base.delivery, state: 'unknown', messageId: null, updatedAt: at, intentAt: null }
      base.resumeQueue = []
      base.resumeBaseStatus = null
      base.resumeBaseDelivery = null
      let next = base
      if (base.status !== STATUS.NEEDS_VERIFICATION) {
        next = applyTransition(base, {
          to: STATUS.NEEDS_VERIFICATION,
          at,
          reason: 'recovery-child-session-absent',
          callerScope: 'lead',
          evidence: { kind: 'recovery-child-session-absent', ref: childId },
        }).record
      }
      next.updatedAt = at
      await persist(next)
      return {
        action: 'resume',
        state: 'needs-verification',
        delegation_id: record.delegationId,
        status: next.status,
        role: record.role.name,
        lifetime: record.lifetime,
        background: true,
        next_actor: nextActorOf(next.status),
        ...taskFieldsOf(next),
        message: `Delegation ${record.delegationId} was verified: its child session ${childId ?? 'unknown'} is no longer present in the native facts. Delivery is unknown and the queued message was not resent.`,
      }
    }

    // Defensive fallback: no native evidence at all.
    base.recovery = { ...base.recovery, disposition: 'no-evidence' }
    base.updatedAt = at
    await persist(base)
    return {
      action: 'resume',
      state: 'needs-verification',
      delegation_id: record.delegationId,
      status: base.status,
      role: record.role.name,
      lifetime: record.lifetime,
      background: true,
      next_actor: nextActorOf(base.status),
      ...taskFieldsOf(base),
      message: `Delegation ${record.delegationId} was checked but no native evidence could confirm what happened. Nothing was created, resent or reclaimed.`,
    }
  }


  // ---- capability / notice snapshot (T06) --------------------------------

  function capabilityView(snapshot) {
    if (snapshot === null || snapshot === undefined) return undefined
    const optional = (snapshot.optional ?? []).slice(0, 8).map(item => ({ id: item.id, ok: item.ok === true, detail: typeof item.detail === 'string' ? item.detail.slice(0, 240) : '' }))
    const presetItem = optional.find(item => item.id === 'preset-protection')
    return {
      mode: snapshot.mode,
      checked_at: snapshot.checkedAt ?? null,
      critical: (snapshot.critical ?? []).slice(0, 8).map(item => ({ id: item.id, ok: item.ok === true, detail: typeof item.detail === 'string' ? item.detail.slice(0, 240) : '' })),
      optional,
      // B1 follow-up: named availability of the fail-closed Spawn protection, so
      // a caller reads it without scanning the optional list.
      preset_protection: {
        available: presetItem?.ok === true,
        detail: presetItem?.detail ?? 'the preset-protection capability was not reported',
      },
      auto_stop_allowed: snapshot.autoStopAllowed === true,
      notices: (snapshot.notices ?? []).slice(0, 8).map(notice => ({
        code: notice.code,
        severity: notice.severity ?? 'warning',
        ...(notice.capability === undefined ? {} : { capability: notice.capability }),
        message: typeof notice.message === 'string' ? notice.message.slice(0, 240) : '',
      })),
    }
  }

  async function handleCapabilityLoss(snapshot) {
    if (disposed) return
    const lost = (snapshot.critical ?? []).filter(item => item.ok !== true).map(item => item.id)
    if (lost.length === 0) return
    const notice = (snapshot.notices ?? []).find(item => item.capability !== undefined && lost.includes(item.capability))
      ?? (snapshot.notices ?? [])[0]
    const code = notice?.code ?? 'CAPABILITY_LOST'
    const detail = typeof notice?.message === 'string' ? notice.message : 'a critical host capability is unavailable'
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch {
      return
    }
    const treeIds = new Set(all.map(record => record.treeId))
    for (const treeId of treeIds) {
      await withTreeLock(treeId, async () => {
        const records = await readDelegations(treeId)
        for (const record of records) {
          if (record.status !== STATUS.WAITING_CAPACITY && record.status !== STATUS.WAITING_DEPENDENCY) continue
          if (record.recovery !== undefined && record.recovery !== null && record.recovery.state !== 'confirmed' && record.recovery.state !== 'restored') continue
          if (record.status === STATUS.WAITING_CAPACITY || record.status === STATUS.WAITING_DEPENDENCY) {
            await freezeRecord(record, {
              reason: 'capability-lost',
              detail: `accepted managed work was paused because ${detail}`,
              code,
            }, delegationKey(treeId, record.delegationId))
          }
        }
        const token = `${treeId}|${lost.join(',')}`
        if (capabilityLossNotified.has(token)) return
        capabilityLossNotified.add(token)
        let caller = callersByTree.get(treeId)
        if (caller === undefined && typeof host.treeCaller === 'function') {
          try {
            caller = await host.treeCaller(treeId)
          } catch {
            caller = undefined
          }
        }
        if (caller === undefined) return
        const text = boundText(
          `[subagent-lite] A critical host capability is no longer available (${lost.join(', ')}): ${detail} New delegations are rejected and accepted waiting work was frozen; already-accepted work is not handed to an unconstrained native path. Restore the capability and confirm each affected delegation with AgentControl resume.`,
          LIMITS.NOTIFICATION_MAX,
        )
        try {
          await host.notifyLead(caller, text)
        } catch (error) {
          log('warn', 'subagent-lite: could not deliver the capability-loss notice', error)
        }
      })
    }
  }

  async function setCapabilities(snapshot) {
    capabilitySnapshot = snapshot === null || snapshot === undefined ? null : structuredClone(snapshot)
    if (capabilitySnapshot !== null && capabilitySnapshot.critical !== undefined && capabilitySnapshot.critical.some(item => item.ok !== true)) {
      await handleCapabilityLoss(capabilitySnapshot)
    }
    return capabilityView(capabilitySnapshot)
  }

  function getCapabilities() {
    return capabilityView(capabilitySnapshot)
  }

  // ---- settings -----------------------------------------------------------

  /** Settings written before T07 fall back to the current defaults. */
  function watchdogValue(record, key) {
    const value = record?.[key]
    return Number.isInteger(value) ? value : DEFAULT_SETTINGS[key]
  }

  function retentionMinOf(record) {
    const value = record?.retentionMinLeadSteps
    return Number.isInteger(value) ? value : DEFAULT_SETTINGS.retentionMinLeadSteps
  }

  /** The effective settings with T07 defaults filled in. */
  function effectiveSettings(record) {
    return {
      ...DEFAULT_SETTINGS,
      ...record,
      retentionMinLeadSteps: retentionMinOf(record),
      watchdogCheckMs: watchdogValue(record, 'watchdogCheckMs'),
      watchdogNoProgressMs: watchdogValue(record, 'watchdogNoProgressMs'),
      watchdogSameToolMs: watchdogValue(record, 'watchdogSameToolMs'),
      watchdogAutoStopMinWaitMs: watchdogValue(record, 'watchdogAutoStopMinWaitMs'),
      watchdogAutoStopChecks: watchdogValue(record, 'watchdogAutoStopChecks'),
      stopEscalationMs: watchdogValue(record, 'stopEscalationMs'),
      watchdogAutoStopEnabled: record?.watchdogAutoStopEnabled === true,
    }
  }

  function publicSettings(record) {
    return {
      revision: record.revision ?? 0,
      max_unstarted_per_tree: record.maxUnstartedPerTree,
      capacity_wait_reminder_ms: record.capacityWaitReminderMs,
      dependency_wait_reminder_ms: record.dependencyWaitReminderMs,
      maxUnstartedPerTree: record.maxUnstartedPerTree,
      capacityWaitReminderMs: record.capacityWaitReminderMs,
      dependencyWaitReminderMs: record.dependencyWaitReminderMs,
      updated_by: record.updatedBy ?? 'default',
      updated_at: record.updatedAt ?? null,
      defaults: {
        max_unstarted_per_tree: DEFAULT_SETTINGS.maxUnstartedPerTree,
        capacity_wait_reminder_ms: DEFAULT_SETTINGS.capacityWaitReminderMs,
        dependency_wait_reminder_ms: DEFAULT_SETTINGS.dependencyWaitReminderMs,
        retention_min_lead_steps: DEFAULT_SETTINGS.retentionMinLeadSteps,
        watchdog_check_ms: DEFAULT_SETTINGS.watchdogCheckMs,
        watchdog_no_progress_ms: DEFAULT_SETTINGS.watchdogNoProgressMs,
        watchdog_same_tool_ms: DEFAULT_SETTINGS.watchdogSameToolMs,
        watchdog_auto_stop_enabled: DEFAULT_SETTINGS.watchdogAutoStopEnabled,
        watchdog_auto_stop_min_wait_ms: DEFAULT_SETTINGS.watchdogAutoStopMinWaitMs,
        watchdog_auto_stop_checks: DEFAULT_SETTINGS.watchdogAutoStopChecks,
        stop_escalation_ms: DEFAULT_SETTINGS.stopEscalationMs,
      },
      // T07: minimum Lead-step retention and Watchdog/auto-stop/escalation.
      retention_min_lead_steps: retentionMinOf(record),
      watchdog_check_ms: watchdogValue(record, 'watchdogCheckMs'),
      watchdog_no_progress_ms: watchdogValue(record, 'watchdogNoProgressMs'),
      watchdog_same_tool_ms: watchdogValue(record, 'watchdogSameToolMs'),
      watchdog_auto_stop_enabled: record.watchdogAutoStopEnabled === true,
      watchdog_auto_stop_min_wait_ms: watchdogValue(record, 'watchdogAutoStopMinWaitMs'),
      watchdog_auto_stop_checks: watchdogValue(record, 'watchdogAutoStopChecks'),
      stop_escalation_ms: watchdogValue(record, 'stopEscalationMs'),
      retentionMinLeadSteps: retentionMinOf(record),
      watchdogCheckMs: watchdogValue(record, 'watchdogCheckMs'),
      watchdogNoProgressMs: watchdogValue(record, 'watchdogNoProgressMs'),
      watchdogSameToolMs: watchdogValue(record, 'watchdogSameToolMs'),
      watchdogAutoStopEnabled: record.watchdogAutoStopEnabled === true,
      watchdogAutoStopMinWaitMs: watchdogValue(record, 'watchdogAutoStopMinWaitMs'),
      watchdogAutoStopChecks: watchdogValue(record, 'watchdogAutoStopChecks'),
      stopEscalationMs: watchdogValue(record, 'stopEscalationMs'),
    }
  }

  function defaultSettingsRecord() {
    return {
      schemaVersion: 1,
      ...DEFAULT_SETTINGS,
      revision: 0,
      updatedBy: 'default',
      updatedAt: null,
    }
  }

  async function readSettings() {
    if (settingsCache !== null) return settingsCache
    let stored
    try {
      stored = await store.read(TABLES.settings, SETTINGS_KEY)
    } catch (error) {
      log('warn', 'subagent-lite: could not read Lite settings; using defaults', error)
      stored = undefined
    }
    settingsCache = effectiveSettings(stored === undefined || stored === null ? defaultSettingsRecord() : stored)
    return settingsCache
  }

  async function getSettings() {
    return publicSettings(await readSettings())
  }

  async function updateSettings(patch) {
    if (!isRecord(patch)) {
      throw new LiteError('INVALID_SETTINGS', 'Settings must be an object with max_unstarted_per_tree, capacity_wait_reminder_ms, and/or dependency_wait_reminder_ms.')
    }
    const allowed = new Set([
      'revision',
      'max_unstarted_per_tree', 'maxUnstartedPerTree',
      'capacity_wait_reminder_ms', 'capacityWaitReminderMs',
      'dependency_wait_reminder_ms', 'dependencyWaitReminderMs',
      'retention_min_lead_steps', 'retentionMinLeadSteps',
      'watchdog_check_ms', 'watchdogCheckMs',
      'watchdog_no_progress_ms', 'watchdogNoProgressMs',
      'watchdog_same_tool_ms', 'watchdogSameToolMs',
      'watchdog_auto_stop_enabled', 'watchdogAutoStopEnabled',
      'watchdog_auto_stop_min_wait_ms', 'watchdogAutoStopMinWaitMs',
      'watchdog_auto_stop_checks', 'watchdogAutoStopChecks',
      'stop_escalation_ms', 'stopEscalationMs',
    ])
    for (const key of Object.keys(patch)) {
      if (!allowed.has(key)) {
        throw new LiteError('INVALID_SETTINGS', `Unknown settings field ${JSON.stringify(key)}. Supported: ${[...allowed].join(', ')}.`)
      }
    }
    const fields = {}
    const maxUnstarted = patch.max_unstarted_per_tree ?? patch.maxUnstartedPerTree
    if (maxUnstarted !== undefined) {
      if (!Number.isInteger(maxUnstarted) || maxUnstarted < 1 || maxUnstarted > MAX_UNSTARTED_CEILING) {
        throw new LiteError('INVALID_SETTINGS', `max_unstarted_per_tree must be an integer between 1 and ${MAX_UNSTARTED_CEILING}.`)
      }
      fields.maxUnstartedPerTree = maxUnstarted
    }
    for (const [snake, camel, key] of [
      ['capacity_wait_reminder_ms', 'capacityWaitReminderMs', 'capacityWaitReminderMs'],
      ['dependency_wait_reminder_ms', 'dependencyWaitReminderMs', 'dependencyWaitReminderMs'],
    ]) {
      const value = patch[snake] ?? patch[camel]
      if (value !== undefined) {
        if (!Number.isInteger(value) || value < 1 || value > MAX_REMINDER_MS) {
          throw new LiteError('INVALID_SETTINGS', `${snake} must be a positive integer of milliseconds up to ${MAX_REMINDER_MS}.`)
        }
        fields[key] = value
      }
    }
    // T07 retention: 0 is allowed and still requires accept/close.
    const retentionMin = patch.retention_min_lead_steps ?? patch.retentionMinLeadSteps
    if (retentionMin !== undefined) {
      if (!Number.isInteger(retentionMin) || retentionMin < 0 || retentionMin > MAX_RETENTION_STEPS) {
        throw new LiteError('INVALID_SETTINGS', `retention_min_lead_steps must be an integer between 0 and ${MAX_RETENTION_STEPS}.`)
      }
      fields.retentionMinLeadSteps = retentionMin
    }
    for (const [snake, camel, key] of [
      ['watchdog_check_ms', 'watchdogCheckMs', 'watchdogCheckMs'],
      ['watchdog_no_progress_ms', 'watchdogNoProgressMs', 'watchdogNoProgressMs'],
      ['watchdog_same_tool_ms', 'watchdogSameToolMs', 'watchdogSameToolMs'],
      ['watchdog_auto_stop_min_wait_ms', 'watchdogAutoStopMinWaitMs', 'watchdogAutoStopMinWaitMs'],
      ['stop_escalation_ms', 'stopEscalationMs', 'stopEscalationMs'],
    ]) {
      const value = patch[snake] ?? patch[camel]
      if (value === undefined) continue
      if (!Number.isInteger(value) || value < 1) {
        throw new LiteError('INVALID_SETTINGS', `${snake} must be a positive integer of milliseconds.`)
      }
      fields[key] = value
    }
    // Auto-stop safety minimums: at least 10 minutes after the alert and at
    // least two further checks; the settings may only raise them.
    if (fields.watchdogAutoStopMinWaitMs !== undefined && fields.watchdogAutoStopMinWaitMs < AUTO_STOP_MIN_WAIT_FLOOR_MS) {
      throw new LiteError('INVALID_SETTINGS', `watchdog_auto_stop_min_wait_ms must be at least ${AUTO_STOP_MIN_WAIT_FLOOR_MS} (10 minutes after the first alert).`)
    }
    const autoStopChecks = patch.watchdog_auto_stop_checks ?? patch.watchdogAutoStopChecks
    if (autoStopChecks !== undefined) {
      if (!Number.isInteger(autoStopChecks) || autoStopChecks < AUTO_STOP_MIN_CHECKS || autoStopChecks > MAX_AUTO_STOP_CHECKS) {
        throw new LiteError('INVALID_SETTINGS', `watchdog_auto_stop_checks must be an integer between ${AUTO_STOP_MIN_CHECKS} and ${MAX_AUTO_STOP_CHECKS}.`)
      }
      fields.watchdogAutoStopChecks = autoStopChecks
    }
    const autoStop = patch.watchdog_auto_stop_enabled ?? patch.watchdogAutoStopEnabled
    if (autoStop !== undefined) {
      if (typeof autoStop !== 'boolean') {
        throw new LiteError('INVALID_SETTINGS', 'watchdog_auto_stop_enabled must be a boolean; auto-stop is off by default and only applies to verifiable Lite executions.')
      }
      fields.watchdogAutoStopEnabled = autoStop
    }
    const current = await readSettings()
    if (patch.revision !== undefined && (!Number.isInteger(patch.revision) || patch.revision < 0)) {
      throw new LiteError('INVALID_SETTINGS', 'revision must be a non-negative integer when supplied.')
    }
    if (patch.revision !== undefined && patch.revision !== current.revision) {
      throw new LiteError('SETTINGS_CONFLICT', `Settings are at revision ${current.revision}; revision ${patch.revision} is stale. Re-read the settings and retry. Nothing changed.`)
    }
    const at = now()
    const next = createSettingsRecord({
      maxUnstartedPerTree: fields.maxUnstartedPerTree ?? current.maxUnstartedPerTree,
      capacityWaitReminderMs: fields.capacityWaitReminderMs ?? current.capacityWaitReminderMs,
      dependencyWaitReminderMs: fields.dependencyWaitReminderMs ?? current.dependencyWaitReminderMs,
      retentionMinLeadSteps: fields.retentionMinLeadSteps ?? retentionMinOf(current),
      watchdogCheckMs: fields.watchdogCheckMs ?? watchdogValue(current, 'watchdogCheckMs'),
      watchdogNoProgressMs: fields.watchdogNoProgressMs ?? watchdogValue(current, 'watchdogNoProgressMs'),
      watchdogSameToolMs: fields.watchdogSameToolMs ?? watchdogValue(current, 'watchdogSameToolMs'),
      watchdogAutoStopEnabled: fields.watchdogAutoStopEnabled ?? current.watchdogAutoStopEnabled === true,
      watchdogAutoStopMinWaitMs: fields.watchdogAutoStopMinWaitMs ?? watchdogValue(current, 'watchdogAutoStopMinWaitMs'),
      watchdogAutoStopChecks: fields.watchdogAutoStopChecks ?? watchdogValue(current, 'watchdogAutoStopChecks'),
      stopEscalationMs: fields.stopEscalationMs ?? watchdogValue(current, 'stopEscalationMs'),
      revision: (current.revision ?? 0) + 1,
      updatedBy: 'user',
      at,
    })
    try {
      await store.write(TABLES.settings, SETTINGS_KEY, next)
    } catch (error) {
      throw new LiteError('STORAGE_WRITE_FAILED', `Could not persist Lite settings (${describeError(error)}); nothing changed.`, { cause: error })
    }
    settingsCache = next
    await rescheduleWaitingReminders(next)
    // A changed cadence re-arms the Watchdog: the next check is scheduled from
    // now, so a shorter interval takes effect immediately.
    await rescheduleWatchdog()
    // A config change is a pump trigger: reminder timers are re-armed with the
    // new threshold and queued requests may dispatch under a changed limit.
    schedulePumpAll()
    return publicSettings(next)
  }

  async function rescheduleWaitingReminders(settings) {
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch {
      return
    }
    for (const record of all) {
      if (record.status === STATUS.WAITING_CAPACITY || record.status === STATUS.WAITING_DEPENDENCY) ensureReminder(record, settings)
    }
  }

  // ---- timers -------------------------------------------------------------

  function scheduleTick() {
    if (disposed || tickCancel !== null) return
    tickCancel = schedule(() => {
      tickCancel = null
      if (disposed) return
      Promise.resolve()
        .then(async () => {
          await pumpAll()
          if (await anyWaitingWork()) scheduleTick()
        })
        .catch(error => log('error', 'subagent-lite: pump tick failed', error))
    }, PUMP_TICK_MS)
  }

  async function anyWaitingWork() {
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch {
      return false
    }
    return all.some(record => record.status === STATUS.WAITING_CAPACITY || record.status === STATUS.WAITING_DEPENDENCY)
  }

  function clearReminders(treeId, delegationId) {
    const prefix = `${treeId}|${delegationId}|`
    for (const [token, timer] of [...reminderTimers.entries()]) {
      if (!token.startsWith(prefix)) continue
      reminderTimers.delete(token)
      try {
        timer.cancel?.()
      } catch {
        // A cancelled timer may already have fired.
      }
    }
  }

  function ensureReminder(record, settings) {
    if (disposed) return
    if (isRecoveryGated(record)) return
    const waitReason = record?.waitReason
    if (waitReason === null || waitReason === undefined) return
    if (waitReason.kind !== 'capacity' && waitReason.kind !== 'dependency') return
    if (waitReason.reminderSentAt !== null && waitReason.reminderSentAt !== undefined) return
    const since = typeof waitReason.since === 'number' ? waitReason.since : record.updatedAt
    const threshold = waitReason.kind === 'capacity' ? settings.capacityWaitReminderMs : settings.dependencyWaitReminderMs
    const dueAt = since + threshold
    const token = `${record.treeId}|${record.delegationId}|${waitReason.kind}|${since}`
    const existing = reminderTimers.get(token)
    if (existing !== undefined) {
      if (existing.dueAt === dueAt && existing.threshold === threshold) return
      try {
        existing.cancel?.()
      } catch {
        // ignored
      }
      reminderTimers.delete(token)
    }
    const treeId = record.treeId
    const delegationId = record.delegationId
    const cancel = schedule(() => {
      reminderTimers.delete(token)
      Promise.resolve()
        .then(() => fireReminder(treeId, delegationId, token))
        .catch(error => log('error', `subagent-lite: reminder for ${delegationId} failed`, error))
    }, dueAt - now())
    reminderTimers.set(token, { cancel, dueAt, threshold })
    scheduleTick()
  }

  async function fireReminder(treeId, delegationId, token) {
    if (disposed) return
    await withTreeLock(treeId, async () => {
      const key = delegationKey(treeId, delegationId)
      let record
      try {
        record = await store.read(TABLES.delegations, key)
      } catch {
        return
      }
      if (record === undefined || record === null) return
      const waitReason = record.waitReason
      if (waitReason === null || waitReason === undefined) return
      if (waitReason.kind !== 'capacity' && waitReason.kind !== 'dependency') return
      if (waitReason.reminderSentAt !== null && waitReason.reminderSentAt !== undefined) return
      const expected = `${treeId}|${delegationId}|${waitReason.kind}|${waitReason.since}`
      if (expected !== token) return
      const at = now()
      const next = structuredClone(record)
      next.waitReason = { ...waitReason, reminderSentAt: at, reminder: 'sent' }
      next.updatedAt = at
      try {
        await store.write(TABLES.delegations, key, next)
      } catch (error) {
        log('warn', `subagent-lite: could not record the wait reminder for ${delegationId}`, error)
        return
      }
      const caller = callersByTree.get(treeId)
      if (caller !== undefined) {
        try {
          await host.notifyLead(caller, buildReminderNotice(next, at))
        } catch (error) {
          log('warn', `subagent-lite: could not deliver the wait reminder for ${delegationId}`, error)
        }
      }
      schedulePump(treeId)
    })
  }

  function buildReminderNotice(record, at) {
    const kind = record.waitReason.kind
    const minutes = Math.max(1, Math.round((at - record.waitReason.since) / 60000))
    const lines = []
    if (kind === 'capacity') {
      lines.push(`[subagent-lite] Delegation ${record.delegationId} has been waiting for a free subagent slot for about ${minutes} minute(s).`)
      lines.push(`Role: ${record.role.name}; lifetime: ${record.lifetime}; child session: ${record.childSessionId ?? 'none yet'}.`)
      lines.push('It is still queued in this tree\'s ready FIFO; nothing was dropped and no member is claimed. Next: the scheduler (Lite) starts it when a slot frees, or the Lead can cancel the queued request.')
    } else {
      lines.push(`[subagent-lite] Delegation ${record.delegationId} has been waiting for its team task dependencies for about ${minutes} minute(s).`)
      lines.push(`Role: ${record.role.name}; task: ${record.task.teamTaskId ?? 'unknown'}; no capacity is used and no member exists yet.`)
      lines.push('It is still waiting; nothing was dropped. Next: the blocked upstream task must complete (or the Lead can cancel the queued request).')
    }
    return boundText(lines.join('\n'), LIMITS.NOTIFICATION_MAX)
  }

  /**
   * T09 shutdown pass (plugin unload / disable). Runs BEFORE any Lite
   * registration is removed:
   *  1. stop accepting new work (synchronously, `accepting=false`);
   *  2. freeze waiting/queued work durably with an explicit reason and keep
   *     the recovery evidence so the next start gates it behind the Lead;
   *  3. request a safe stop for controllable Lite executions (persist stopping,
   *     keep ownership and capacity; an interrupt acknowledgement is never end
   *     evidence and a shutdown stop never triggers T05 task returns);
   *  4. leave third-party/unrelated native work alone (only records in Lite's
   *     own store with a child session are touched);
   *  5. persist a `plugin-stopped` evidence entry on in-flight `starting`
   *     records without inventing an outcome (T06 recovery classifies them).
   *
   * The pass is deliberately **non-blocking**: it never waits for a tree lock
   * held by an in-flight operation and never awaits a host `interrupt`. A
   * plugin unload can happen while a host call is hung; waiting for that call
   * would make disable/uninstall hang behind it (or deadlock the host). Each
   * record is one key, so its write is atomic; if an operation that was
   * already in flight supersedes a write, the record is still `starting` or
   * `running` and the next start recovery-gates it — nothing is dispatched
   * after `accepting=false`.
   * @param {{reason?: string}} [options] - `disabled` for unload/disable, `upgrade` for an upgrade window.
   * @returns {Promise<object>} bounded summary (also exposed as `shutdownState`).
   */
  async function shutdown({ reason = 'disabled' } = {}) {
    if (shutdownState !== null) return shutdownState
    const state = {
      reason,
      at: now(),
      frozen: [],
      stopped: [],
      stopping: [],
      starting: [],
      skipped: [],
      failed: [],
    }
    shutdownState = state
    accepting = false
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch (error) {
      state.failed.push({ code: 'STORAGE_READ_FAILED', detail: describeError(error) })
      log('warn', 'subagent-lite: could not list delegations while stopping', error)
      return state
    }
    const processRecords = async (records) => {
      for (const record of records) {
        if (record === null || typeof record !== 'object') continue
        if (typeof record.treeId !== 'string' || record.treeId === '') continue
        if (typeof record.delegationId !== 'string' || record.delegationId === '') continue
        try {
          await shutdownRecord(record, state, reason)
        } catch (error) {
          state.failed.push({ treeId: record.treeId, delegationId: record.delegationId, code: 'SHUTDOWN_RECORD_FAILED', detail: describeError(error) })
        }
      }
    }
    await processRecords(all)
    // A `createDelegation`/`resume` that passed `assertAccepting` just before
    // `accepting = false` may still persist a waiting record after the initial
    // listing. One bounded re-list catches those; every write is conditional, so
    // a record already handled (frozen now) is simply skipped.
    try {
      const late = await store.list(TABLES.delegations)
      const unseen = late.filter(record => record !== null && typeof record === 'object'
        && WAITING_FOR_DISPATCH_STATUSES.includes(record.status))
      if (unseen.length > 0) await processRecords(unseen)
    } catch (error) {
      state.failed.push({ code: 'STORAGE_READ_FAILED', detail: describeError(error) })
    }
    if (state.stopped.length > 0 || state.frozen.length > 0 || state.starting.length > 0) {
      log('info', `subagent-lite: stopping (${reason}): froze ${state.frozen.length} waiting request(s), requested a stop for ${state.stopped.length} running execution(s), left ${state.starting.length} starting intent(s) for restart recovery, kept ownership and capacity until end evidence.`)
    }
    return state
  }

  /**
   * Only requests that have never been dispatched may be frozen by unload; a
   * fresh record in any other state is left alone. (A frozen record is not
   * re-frozen, and a dispatched/running/ended one is never turned back.)
   */
  const WAITING_FOR_DISPATCH_STATUSES = Object.freeze([
    STATUS.PENDING_VALIDATION,
    STATUS.ACCEPTED,
    STATUS.WAITING_DEPENDENCY,
    STATUS.WAITING_CAPACITY,
  ])

  /**
   * One record of the shutdown pass. Every write is conditional on the FRESH
   * stored state (`shutdownUpdate`): the listing that started the pass may be
   * stale because a pump that passed `accepting` before unload can still be
   * running. A stale write would be destructive — freezing an actually
   * dispatched request loses its `childSessionId`/execution (a later Lead
   * confirm could then duplicate a live child) and overwriting a result write
   * loses the result. So the shutdown pass never replaces a record blindly: it
   * re-reads inside the host's atomic `update` and only transitions still
   * matching states, leaving running/terminal/result state alone.
   */
  async function shutdownRecord(seed, state, reason) {
    const treeId = seed.treeId
    const delegationId = seed.delegationId
    const detail = `subagent-lite stopped (${reason}); accepted work keeps its ownership and is not handed to an unconstrained native path`
    let current
    try {
      current = await store.read(TABLES.delegations, delegationKey(treeId, delegationId))
    } catch (error) {
      state.failed.push({ treeId, delegationId, code: 'STORAGE_READ_FAILED', detail: describeError(error) })
      return
    }
    if (current === undefined || current === null) {
      state.skipped.push({ treeId, delegationId, why: 'vanished' })
      return
    }
    if (current.status === STATUS.RUNNING) {
      if (current.childSessionId === null || current.childSessionId === undefined) {
        state.skipped.push({ treeId, delegationId, status: current.status, why: 'no-child-session' })
        await persistShutdownEvidence(current, state, reason)
        return
      }
      let caller = callersByTree.get(treeId)
      if (caller === undefined && typeof host.treeCaller === 'function') {
        try {
          caller = await host.treeCaller(treeId)
        } catch {
          caller = undefined
        }
      }
      if (caller === undefined) {
        // Not controllable from this process: keep the running record and let
        // the next start gate it as possibly executed.
        state.skipped.push({ treeId, delegationId, status: current.status, why: 'no-live-caller' })
        await persistShutdownEvidence(current, state, reason)
        return
      }
      await requestShutdownStop({ record: current, caller, reason, state })
      return
    }
    if (current.status === STATUS.STOPPING) {
      state.stopping.push({ treeId, delegationId, executionId: current.execution.id })
      return
    }
    if (current.status === STATUS.STARTING) {
      // The dispatch intent may be mid-flight (a pump between its `starting`
      // write and the host call). Leave the intent for T06 to classify rather
      // than inventing an outcome, and request a stop if it has already
      // produced an execution to stop.
      state.starting.push({ treeId, delegationId })
      await persistShutdownEvidence(current, state, reason)
      return
    }
    if (current.status === STATUS.PENDING_VALIDATION || current.status === STATUS.ACCEPTED
      || current.status === STATUS.WAITING_DEPENDENCY || current.status === STATUS.WAITING_CAPACITY) {
      const frozen = await freezeForShutdown({ record: current, reason, detail, state })
      if (frozen !== null) state.frozen.push({ treeId, delegationId, status: frozen.status })
      return
    }
    if (current.status === STATUS.FROZEN) {
      state.skipped.push({ treeId, delegationId, status: current.status, why: 'already-frozen' })
      return
    }
    // running-with-result, waiting-lead (a handoff already ended its
    // execution) and terminal records need no stop request; ownership,
    // evidence and any result are already durable and are never overwritten.
    state.skipped.push({ treeId, delegationId, status: current.status, why: 'not-dispatchable' })
  }

  /**
   * Freeze one still-waiting record, conditional on it still waiting in the
   * fresh stored state. Returns null when the record moved on (dispatched,
   * ended, or already frozen) — the pass then reports it as skipped instead of
   * clobbering the newer state.
   */
  async function freezeForShutdown({ record, reason, detail, state }) {
    const treeId = record.treeId
    const delegationId = record.delegationId
    const key = delegationKey(treeId, delegationId)
    const at = now()
    const result = await shutdownUpdate({
      key,
      table: TABLES.delegations,
      treeId,
      delegationId,
      state,
      mutate: (fresh) => {
        if (fresh === undefined || fresh === null) return undefined
        if (!WAITING_FOR_DISPATCH_STATUSES.includes(fresh.status)) return undefined
        const transitioned = applyTransition(fresh, {
          to: STATUS.FROZEN,
          at,
          reason: 'frozen-plugin-stopped',
          callerScope: 'lite',
          evidence: { kind: 'frozen', ref: 'PLUGIN_STOPPED' },
        }).record
        transitioned.frozen = startFrozen('plugin-stopped', `${detail}; the request was never dispatched and requires the Lead's explicit confirmation after Lite is enabled again`, 'PLUGIN_STOPPED', at)
        transitioned.waitReason = { kind: 'frozen', detail: `${detail}; the request was never dispatched and requires the Lead's explicit confirmation after Lite is enabled again`, since: at }
        transitioned.updatedAt = at
        return transitioned
      },
    })
    if (result.applied !== true) {
      state.skipped.push({ treeId, delegationId, status: 'moved-on', why: 'dispatched-or-ended-during-shutdown' })
      return null
    }
    try {
      clearReminders(treeId, delegationId)
      await removeQueueEntry(treeId, delegationId)
    } catch (error) {
      log('warn', `subagent-lite: could not drop the queue entry of ${delegationId} while stopping`, error)
    }
    return result.record
  }

  /** Attach the `plugin-stopped` evidence without changing a fresh status. */
  async function persistShutdownEvidence(record, state, reason) {
    const treeId = record.treeId
    const delegationId = record.delegationId
    const key = delegationKey(treeId, delegationId)
    const at = now()
    await shutdownUpdate({
      key,
      table: TABLES.delegations,
      treeId,
      delegationId,
      state,
      // Annotating evidence is safe in any state — it never replaces status,
      // execution, delivery or result, and it keeps the current fields intact.
      mutate: (fresh) => {
        if (fresh === undefined || fresh === null) return undefined
        const transitioned = applyTransition(fresh, {
          to: fresh.status,
          at,
          reason: `plugin-stopped-${reason}`,
          callerScope: 'lite',
          evidence: { kind: 'plugin-stopped', ref: reason },
        }).record
        return { ...transitioned, shutdown: { reason, at }, updatedAt: at }
      },
    })
  }

  /**
   * Persist a shutdown stop request and ask the host to interrupt the child.
   * The write is conditional on the fresh record still being the exact running
   * execution the pass observed; if a pump advanced it (result written, newer
   * execution, terminal) nothing is overwritten. The interrupt itself is
   * fire-and-forget because unload must not wait on the host, and a failed or
   * lost request is NOT reverted (the old process may be gone by the time it
   * fails): the stopping record plus the preserved ownership is the evidence
   * T06 reconciles on the next start. A successful interrupt is never end
   * evidence, and this shutdown stop keeps task ownership (no T05 return).
   */
  async function requestShutdownStop({ record, caller, reason, state }) {
    const treeId = record.treeId
    const delegationId = record.delegationId
    const executionId = record.execution.id
    const childSessionId = record.childSessionId
    const at = now()
    const result = await shutdownUpdate({
      key: delegationKey(treeId, delegationId),
      table: TABLES.delegations,
      treeId,
      delegationId,
      state,
      mutate: (fresh) => {
        if (fresh === undefined || fresh === null) return undefined
        // Only the exact execution observed as running may become stopping.
        if (fresh.status !== STATUS.RUNNING) return undefined
        if (fresh.execution.id !== executionId) return undefined
        if (fresh.childSessionId !== childSessionId) return undefined
        const stopping = applyTransition(fresh, {
          to: STATUS.STOPPING,
          at,
          reason: 'stop-requested',
          callerScope: 'lite',
          evidence: { kind: 'stop-requested', ref: executionId },
        }).record
        stopping.stop = { executionId, requestedAt: at, requestedBy: 'shutdown' }
        stopping.waitReason = { kind: 'stop-pending', since: at }
        stopping.shutdown = { reason, at }
        stopping.updatedAt = at
        return stopping
      },
    })
    if (result.applied !== true) {
      state.skipped.push({ treeId, delegationId, executionId, why: 'execution-changed-or-ended' })
      return
    }
    state.stopped.push({ treeId, delegationId, executionId })
    Promise.resolve()
      .then(() => host.interrupt(caller, childSessionId, executionId))
      .catch(error => log('warn', `subagent-lite: the shutdown stop request for ${delegationId} was not acknowledged; the durable stopping record and its ownership stay for restart reconciliation`, error))
  }

  /**
   * One atomic, conditional record write for the shutdown pass. Uses the host
   * domain's `update` (a read-modify-write at the write-chain slot) so a
   * concurrent pump write and the shutdown pass can never interleave into a
   * lost update; `mutate` returns undefined to leave the fresh record alone.
   */
  async function shutdownUpdate({ key, table, treeId, delegationId, state, mutate }) {
    if (typeof store.update !== 'function') {
      state.failed.push({ treeId, delegationId, code: 'STORAGE_UPDATE_UNSUPPORTED', detail: 'the storage port has no atomic update, so the shutdown pass cannot write conditionally' })
      return { applied: false }
    }
    try {
      return await store.update(table, key, mutate)
    } catch (error) {
      state.failed.push({ treeId, delegationId, code: 'STORAGE_WRITE_FAILED', detail: describeError(error) })
      return { applied: false }
    }
  }

  /**
   * Persisted records that reference a native child (for enforcement reattach).
   * A creation interrupted after the host created the child but before Lite
   * recorded it only carries `execution.reservedChildId`, which is the child's
   * real id; it must be covered too or the adopted live child would run with
   * no role session after a real restart.
   */
  async function managedChildRecords() {
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch {
      return []
    }
    return all.filter((record) => {
      const childId = record?.childSessionId ?? record?.execution?.reservedChildId
      return typeof childId === 'string' && childId !== ''
    })
  }

  function dispose() {
    disposed = true
    for (const timer of reminderTimers.values()) {
      try {
        timer.cancel?.()
      } catch {
        // ignored
      }
    }
    reminderTimers.clear()
    if (watchdogTimer !== null) {
      try {
        watchdogTimer()
      } catch {
        // ignored
      }
      watchdogTimer = null
    }
    for (const timer of escalationTimers.values()) {
      try {
        timer.cancel?.()
      } catch {
        // ignored
      }
    }
    escalationTimers.clear()
    if (tickCancel !== null) {
      try {
        tickCancel()
      } catch {
        // ignored
      }
      tickCancel = null
    }
  }

  // ---- tree helpers -------------------------------------------------------

  async function readTree(treeId) {
    try {
      return await store.read(TABLES.trees, treeId)
    } catch (error) {
      log('warn', `subagent-lite: could not read tree ${treeId}`, error)
      return undefined
    }
  }

  async function readDelegations(treeId) {
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch (error) {
      log('warn', `subagent-lite: could not list delegations for tree ${treeId}`, error)
      return []
    }
    return all.filter(record => record.treeId === treeId)
  }

  async function addQueueEntry(treeId, entry) {
    const tree = (await readTree(treeId)) ?? createTreeRecord(treeId, now())
    const added = enqueueReady(tree, entry)
    if (!added.added) return { ok: true, tree }
    try {
      await store.write(TABLES.trees, treeId, added.tree)
    } catch (error) {
      log('warn', `subagent-lite: could not persist the ready queue entry for ${entry.delegationId}`, error)
      return { ok: false, tree }
    }
    return { ok: true, tree: added.tree }
  }

  async function removeQueueEntry(treeId, delegationId) {
    const tree = await readTree(treeId)
    if (tree === undefined || tree === null) return false
    const removed = removeReady(tree, delegationId)
    if (!removed.removed) return false
    try {
      await store.write(TABLES.trees, treeId, { ...removed.tree, updatedAt: now() })
      return true
    } catch (error) {
      log('warn', `subagent-lite: could not remove ${delegationId} from the tree queue`, error)
      return false
    }
  }

  async function removeFromTreeQueue(treeId, delegationId) {
    return removeQueueEntry(treeId, delegationId)
  }

  async function persistRecord(key, record) {
    await store.write(TABLES.delegations, key, record)
  }

  // ---- task facts ---------------------------------------------------------

  async function readTaskFacts(caller, taskId) {
    try {
      const facts = await host.taskFacts(caller, taskId)
      if (facts === undefined || facts === null) return { available: false, enabled: false, reason: 'TEAMS_UNAVAILABLE' }
      return facts
    } catch (error) {
      return { available: false, enabled: false, reason: errorCodeOf(error) ?? 'TASK_LOOKUP_FAILED', detail: describeError(error) }
    }
  }

  /**
   * Check the native board facts of a task-bound delegation at dispatch time.
   * A task whose owner/status/revision changed while the request waited is
   * never claimed over a new owner: the request is frozen for Lead review.
   */
  async function checkTaskForDispatch(caller, record) {
    const taskId = record.task.teamTaskId
    if (taskId === null || taskId === undefined) return { ok: true }
    const facts = await readTaskFacts(caller, taskId)
    if (facts.available !== true) {
      return { ok: false, freeze: { reason: 'teams-disabled', detail: facts.reason ?? 'TEAMS_UNAVAILABLE', code: 'TEAMS_UNAVAILABLE' } }
    }
    if (facts.enabled !== true) {
      return { ok: false, freeze: { reason: 'teams-disabled', detail: 'the native Teams board is disabled for this tree', code: 'TEAMS_DISABLED' } }
    }
    const task = facts.task
    if (task === undefined || task === null) {
      return { ok: false, freeze: { reason: 'task-changed', detail: `task ${taskId} was not found on the native board`, code: 'TASK_NOT_FOUND' } }
    }
    if (task.status === 'deleted') {
      return { ok: false, freeze: { reason: 'task-changed', detail: `task ${taskId} was deleted`, code: 'TASK_DELETED' } }
    }
    const own = record.childSessionId !== null && record.childSessionId !== undefined && task.ownerId === record.childSessionId
    if (task.ownerId !== undefined && task.ownerId !== null && !own) {
      return { ok: false, freeze: { reason: 'task-changed', detail: `task ${taskId} is now owned by another member`, code: 'TASK_ALREADY_CLAIMED' } }
    }
    if (record.task.revision !== null && record.task.revision !== undefined && task.revision !== record.task.revision) {
      return { ok: false, freeze: { reason: 'task-changed', detail: `task ${taskId} changed from revision ${record.task.revision} to ${task.revision}`, code: 'TASK_CHANGED' } }
    }
    if (task.status === 'completed') {
      return { ok: false, freeze: { reason: 'task-changed', detail: `task ${taskId} is already completed`, code: 'TASK_COMPLETED' } }
    }
    if (task.status === 'in_progress' && !own) {
      return { ok: false, freeze: { reason: 'task-changed', detail: `task ${taskId} is in progress under another owner`, code: 'TASK_CHANGED' } }
    }
    if (task.status !== 'pending' && !own) {
      return { ok: false, freeze: { reason: 'task-changed', detail: `task ${taskId} is ${task.status}`, code: 'TASK_NOT_READY' } }
    }
    if (task.ready !== true && !own) {
      return { ok: false, freeze: { reason: 'task-changed', detail: `task ${taskId} is no longer ready`, code: 'TASK_NOT_READY' } }
    }
    return { ok: true, task }
  }

  /** Evaluate a dependency-waiting request against the native board. */
  async function evaluateDependency(caller, record) {
    const taskId = record.task.teamTaskId
    if (taskId === null || taskId === undefined) return { kind: 'stay' }
    const hasChild = record.childSessionId !== null && record.childSessionId !== undefined
    try {
      if (hasChild) await planContinuation({ caller, record, signal: undefined })
      else await resolveNewPlan(caller, record, undefined)
    } catch (error) {
      return { kind: 'freeze', ...freezeFromPlanError(error) }
    }
    const facts = await readTaskFacts(caller, taskId)
    if (facts.available !== true) {
      return { kind: 'freeze', reason: 'teams-disabled', detail: facts.reason ?? 'TEAMS_UNAVAILABLE', code: 'TEAMS_UNAVAILABLE' }
    }
    if (facts.enabled !== true) {
      return { kind: 'freeze', reason: 'teams-disabled', detail: 'the native Teams board is disabled for this tree', code: 'TEAMS_DISABLED' }
    }
    const task = facts.task
    if (task === undefined || task === null) {
      return { kind: 'freeze', reason: 'task-changed', detail: `task ${taskId} was not found on the native board`, code: 'TASK_NOT_FOUND' }
    }
    if (task.status === 'deleted') {
      return { kind: 'freeze', reason: 'task-changed', detail: `task ${taskId} was deleted`, code: 'TASK_DELETED' }
    }
    const own = record.childSessionId !== null && record.childSessionId !== undefined && task.ownerId === record.childSessionId
    if (task.ownerId !== undefined && task.ownerId !== null && !own) {
      return { kind: 'freeze', reason: 'task-changed', detail: `task ${taskId} is now owned by another member`, code: 'TASK_ALREADY_CLAIMED' }
    }
    if (record.task.revision !== null && record.task.revision !== undefined && task.revision !== record.task.revision) {
      return { kind: 'freeze', reason: 'task-changed', detail: `task ${taskId} changed from revision ${record.task.revision} to ${task.revision}`, code: 'TASK_CHANGED' }
    }
    if (task.status === 'completed') {
      return { kind: 'freeze', reason: 'task-changed', detail: `task ${taskId} is already completed`, code: 'TASK_COMPLETED' }
    }
    if (task.ready === true && (task.status === 'pending' || own)) {
      return { kind: 'ready', task }
    }
    return { kind: 'stay' }
  }

  // ---- plan helpers -------------------------------------------------------

  /**
   * Append one evidence entry with the next sequential id. Every manual push
   * goes through here so ids stay unique and ordered; `applyTransition` used
   * to be the only other writer and keeps the same `e-<n>` scheme.
   */
  function appendEvidence(record, entry) {
    const next = record.evidence ?? []
    const id = `e-${next.length + 1}`
    record.evidence = [...next, { id, ...entry }]
    return id
  }

  function roleSnapshot(role, projectRoot) {
    return {
      name: role.name,
      source: role.source,
      description: role.description ?? null,
      trust: { state: role.trust?.state ?? role.trust ?? 'builtin', ref: role.trust?.ref ?? null },
      projectRoot,
      ...(role.scope === undefined || role.scope === null ? {} : { scope: role.scope }),
      ...(role.fingerprint === undefined || role.fingerprint === null ? {} : { fingerprint: role.fingerprint }),
      ...(role.bodyDigest === undefined || role.bodyDigest === null ? {} : { bodyDigest: role.bodyDigest }),
    }
  }

  /**
   * T09 blocker B1 follow-up: capture the EFFECTIVE grant at execution start,
   * not just the role's declared scope. An `inherit` grant is resolved against
   * the host catalog at that moment; storing the concrete names lets a later
   * re-bind (a new plugin instance rebuilding the session from the durable
   * record after a cold wake) intersect with the original snapshot instead of
   * resolving `inherit` against whatever the catalog became meanwhile.
   * @param {{ grant: object, knownTools?: string[], knownSkills?: string[] }} plan
   * @returns {{ tools: string[], skills: string[] }}
   */
  function capturedGrantOf(plan) {
    if (plan.grant.tools === null && !Array.isArray(plan.knownTools)) {
      throw new LiteError('TOOL_SCOPE_UNAVAILABLE', 'The host tool scope is unavailable, so an inheriting role cannot be bound safely. Nothing was started.')
    }
    const tools = plan.grant.tools === null
      ? (plan.knownTools ?? []).filter(isBusinessToolName)
      : [...plan.grant.tools]
    const skills = plan.grant.skills === null
      ? catalogSkillNames(plan.knownSkills ?? [])
      : [...plan.grant.skills]
    return { tools: [...new Set(tools)].sort(), skills: [...new Set(skills)].sort() }
  }

  /**
   * @param {object} role - latest effective role definition.
   * @param {string} projectRoot - project the grant belongs to.
   * @param {{ grant: object, knownTools?: string[], knownSkills?: string[] }} plan
   * @param {{ captured?: object }} [previous] - a record's existing capture. A
   *   confirmation (frozen/unstarted recovery) must never widen a grant that was
   *   snapshotted at execution start, so an existing capture is kept as-is.
   */
  function roleSnapshotWithGrant(role, projectRoot, plan, previous = undefined) {
    const snapshot = roleSnapshot(role, projectRoot)
    const captured = previous?.captured
    if (captured !== undefined && captured !== null && Array.isArray(captured.tools) && Array.isArray(captured.skills)) {
      return { ...snapshot, captured }
    }
    return { ...snapshot, captured: capturedGrantOf(plan) }
  }

  function minimumStepBudget(a, b) {
    const values = [a, b].filter(value => Number.isInteger(value))
    return values.length === 0 ? null : Math.min(...values)
  }

  /**
   * Re-read the latest role/trust/model/capability facts for a new (never
   * started) delegation at the actual start boundary. The effective grant is
   * the intersection of the accepted scope and the latest definition.
   */
  async function resolveNewPlan(caller, record, signal) {
    let currentRoot
    try {
      currentRoot = await host.projectRoot(caller, signal)
    } catch (error) {
      throw new LiteError('PROJECT_CHANGED', `The current project could not be resolved at start: ${describeError(error)}`, { cause: error })
    }
    if (typeof record.role.projectRoot === 'string' && record.role.projectRoot !== '' && currentRoot !== record.role.projectRoot) {
      throw new LiteError('PROJECT_CHANGED', `This delegation was granted in project ${JSON.stringify(record.role.projectRoot)} but the tree now runs in ${JSON.stringify(currentRoot)}. It cannot start with the old grant.`)
    }
    const projectRoot = record.role.projectRoot ?? currentRoot
    let facts
    let reread
    try {
      facts = await host.roleFacts(caller, projectRoot, signal)
      reread = await roles.get(record.role.name, {
        caller,
        projectRoot,
        signal,
        knownTools: facts.knownTools,
        knownSkills: facts.knownSkills,
      })
    } catch (error) {
      throw new LiteError('ROLE_LOOKUP_FAILED', `The role could not be re-read at start: ${describeError(error)}`, { cause: error })
    }
    const latest = reread.role
    if (latest === undefined || latest.available === false) {
      throw new LiteError('ROLE_UNAVAILABLE', `Role ${JSON.stringify(record.role.name)} is no longer available at start (deleted, invalid, or trust withdrawn). Nothing was started; the system does not fall back to a wider role.`)
    }
    const acceptedScope = record.role.scope ?? latest.scope
    const grant = {
      tools: intersectPermission(acceptedScope.tools, latest.scope.tools),
      skills: intersectPermission(acceptedScope.skills, latest.scope.skills),
      maxSteps: minimumStepBudget(record.role.scope?.maxSteps ?? latest.max_steps, latest.max_steps),
      preloadSkills: latest.preload_skills.filter(name => (record.role.scope?.preload ?? latest.preload_skills).includes(name)),
    }
    const preload = []
    for (const name of grant.preloadSkills) {
      let skill
      try {
        skill = await host.readSkill(name, caller, signal, projectRoot)
      } catch (error) {
        throw new LiteError('ROLE_SKILL_UNAVAILABLE', `Preload skill ${JSON.stringify(name)} could not be read at start: ${describeError(error)}`, { cause: error })
      }
      if (skill === undefined) {
        throw new LiteError('ROLE_SKILL_UNAVAILABLE', `Preload skill ${JSON.stringify(name)} is not available at start. Nothing was started.`)
      }
      preload.push({ name, content: skill.content })
    }
    let modelPlan
    try {
      modelPlan = await host.resolveModel({
        caller,
        role: latest,
        model: record.request.model,
        thinking: record.request.thinking,
        signal,
      })
    } catch (error) {
      if (error instanceof LiteError) throw error
      throw new LiteError('MODEL_UNAVAILABLE', `Could not validate the model selection at start: ${describeError(error)}`, { cause: error })
    }
    const provider = record.request.inheritContext === true ? 'fork' : 'spawn'
    const capability = host.checkStart({ provider, inheritContext: provider === 'fork', needsAgentOptions: modelPlan.agentOptions !== undefined })
    if (capability !== null && capability.ok === false) {
      throw new LiteError(capability.code ?? 'CAPABILITY_UNAVAILABLE', capability.message ?? 'This host cannot start the requested delegation safely.')
    }
    const preset = await resolvePresetPlan(caller, provider)
    return { role: latest, projectRoot, provider, modelPlan, grant, preload, knownSkills: facts.knownSkills, knownTools: facts.knownTools ?? [], preset }
  }

  /**
   * B1 follow-up: resolve the preset protection this dispatch gets.
   *
   * This is optional hardening, never a precondition: a host without a preset
   * registry, a preset-free tree, or an undeclarable parent preset must still
   * start the Spawn. The result is recorded and surfaced, never silently
   * dropped, and a Fork is always `fork-gap` (its provider cannot carry one).
   */
  async function resolvePresetPlan(caller, provider) {
    if (typeof host.resolvePreset !== 'function') {
      return {
        state: provider === 'fork' ? 'fork-gap' : 'unprotected',
        reason: provider === 'fork'
          ? 'a Fork child inherits the parent context and its provider cannot carry an agent preset'
          : 'the host adapter exposes no preset resolution, so this Spawn cannot be preset-protected',
      }
    }
    let resolved
    try {
      resolved = await host.resolvePreset(caller, provider)
    } catch (error) {
      return { state: provider === 'fork' ? 'fork-gap' : 'unprotected', reason: `the Lite preset could not be resolved: ${describeError(error)}` }
    }
    if (resolved === undefined || resolved === null) {
      return { state: provider === 'fork' ? 'fork-gap' : 'unprotected', reason: 'the host returned no preset decision' }
    }
    const state = resolved.state === 'protected'
      ? 'protected'
      : resolved.state === 'fork-gap' ? 'fork-gap' : 'unprotected'
    return {
      state,
      ...(resolved.parentId === undefined || resolved.parentId === null ? {} : { parentId: resolved.parentId }),
      ...(resolved.presetId === undefined || resolved.presetId === null ? {} : { presetId: resolved.presetId }),
      ...(resolved.reason === undefined || resolved.reason === null ? {} : { reason: resolved.reason }),
    }
  }

  /** Map a plan failure to the freeze reason the Lead sees. */
  function freezeFromPlanError(error) {
    const code = errorCodeOf(error) ?? 'PLAN_FAILED'
    if (code === 'PROJECT_CHANGED') {
      return { reason: 'project-changed', detail: describeError(error), code }
    }
    if (code === 'FORK_UNAVAILABLE') {
      return { reason: 'fork-unavailable', detail: describeError(error), code }
    }
    if (code === 'CAPABILITY_UNAVAILABLE' || code === 'MODEL_OVERRIDE_UNAVAILABLE') {
      return { reason: 'capability-lost', detail: describeError(error), code }
    }
    return { reason: 'authorization-lost', detail: describeError(error), code }
  }

  // ---- dispatch attempts --------------------------------------------------

  function forkWarningFor(record) {
    return record.request?.inheritContext === true ? FORK_QUEUE_WARNING : undefined
  }

  /**
   * B1-Fork honesty: a Fork cannot be preset-protected. This returns the bounded
   * warning for every Fork receipt/status so the gap is never a silent fact.
   */
  function forkProtectionWarningFor(record) {
    return record.request?.inheritContext === true ? FORK_PROTECTION_WARNING : undefined
  }

  /** Persisted form of the preset decision (`PRESET_STATES` in the model). */
  function presetRecordOf(preset) {
    if (preset === undefined || preset === null) {
      return { state: 'unknown', parentId: null, presetId: null, reason: null }
    }
    const state = preset.state === 'protected' || preset.state === 'fork-gap' || preset.state === 'unprotected'
      ? preset.state
      : 'unknown'
    return {
      state,
      parentId: typeof preset.parentId === 'string' ? preset.parentId : null,
      presetId: typeof preset.presetId === 'string' ? preset.presetId : null,
      reason: typeof preset.reason === 'string' ? preset.reason : null,
    }
  }

  /**
   * The receipt/status fields for preset protection. `preset_protection` is
   * true only when the child actually recorded a Lite-owned preset; a Fork says
   * `fork-gap` and carries the bounded `fork_protection_warning` instead of
   * pretending it is protected.
   */
  function presetFieldsOf(record) {
    const preset = record.preset
    if (preset === undefined || preset === null || preset.state === 'unknown') return {}
    const fields = { preset_protection: preset.state === 'protected' }
    if (preset.state === 'protected' && typeof preset.presetId === 'string') fields.preset_id = preset.presetId
    fields.preset_state = preset.state
    if (preset.state === 'unprotected' && typeof preset.reason === 'string') fields.preset_unprotected_reason = preset.reason
    return fields
  }

  function taskFieldsOf(record) {
    const fields = {}
    if (record.task?.teamTaskId !== null && record.task?.teamTaskId !== undefined) {
      fields.task_id = record.task.teamTaskId
      if (record.task.revision !== null && record.task.revision !== undefined) fields.task_revision = record.task.revision
    }
    return fields
  }

  async function startNewAttempt({ caller, record, key, plan, direct = false, foreground = false, notifyOnFailure = false, queueEntryAdded = false }) {
    if (disposed || !accepting) return { kind: 'deferred', record }
    const treeId = record.treeId
    const delegationId = record.delegationId
    const attempt = (record.execution.attempt ?? 0) + 1
    const executionId = executionIdFor(delegationId, attempt)
    const at = now()
    // The reserved child id is durable intent for the creation. It is kept
    // internal and never shown as a member/session before the host confirms it.
    const reservedChildId = idPort.reserveChildId()
    const transitioned = applyTransition(record, {
      to: STATUS.STARTING,
      at,
      reason: 'dispatch-starting',
      callerScope: 'lite',
      evidence: { kind: 'start-attempt', ref: executionId },
    })
    const starting = transitioned.record
    starting.execution = {
      ...starting.execution,
      id: executionId,
      attempt,
      nativeRunId: null,
      startedAt: null,
      endedAt: null,
      reservedChildId,
      intentAt: at,
      priorRunId: null,
      adopted: false,
      history: starting.execution.history ?? [],
    }
    starting.role = roleSnapshotWithGrant(plan.role, plan.projectRoot, plan)
    starting.waitReason = null
    starting.frozen = null
    starting.openTasks = []
    starting.preset = presetRecordOf(plan.preset)
    starting.delivery = { ...starting.delivery, state: 'pending-delivery', messageId: null, updatedAt: at, intentAt: at }
    if (record.task.teamTaskId !== null && record.task.teamTaskId !== undefined) {
      starting.taskClaim = {
        state: 'claiming',
        at,
        revision: record.task.revision ?? null,
        ownerId: null,
        persistence: 'intent',
        delivery: 'pending-delivery',
      }
    }
    starting.updatedAt = at
    try {
      await persistRecord(key, starting)
    } catch (error) {
      // A known write failure provably did not land: the dispatch intent is
      // not durable, so nothing may start and the record must not be left
      // saying "verify". Only an unknown outcome keeps the verification path.
      if (!store.isUnknownOutcome(error)) {
        throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the start attempt for ${delegationId} (${describeError(error)}). Nothing was started; fix storage and retry, or cancel the delegation.`, { cause: error })
      }
      if (direct) {
        return { kind: 'verification', receipt: verificationReceipt(record, `the start attempt could not be recorded: ${describeError(error)}`, foreground) }
      }
      log('warn', `subagent-lite: could not record the start attempt for ${delegationId}; leaving it queued`, error)
      return { kind: 'deferred', record }
    }
    const promptText = buildPromptText(plan.role, record.task)
    let activation
    try {
      activation = await host.startActivation(caller, {
        provider: plan.provider,
        label: `subagent-lite ${delegationId}`,
        name: record.request.name ?? undefined,
        childId: reservedChildId,
        prompt: [{ type: 'text', text: promptText }],
        inheritContext: record.request.inheritContext === true,
        delivery: 'caller',
        signal: startSignal,
        role: plan.role,
        grant: plan.grant,
        acceptedScope: record.role.scope,
        acceptedFingerprint: record.role.fingerprint,
        projectId: plan.projectRoot,
        agentOptions: plan.modelPlan.agentOptions,
        preload: plan.preload,
        knownSkills: plan.knownSkills,
        task: record.task.teamTaskId === null || record.task.teamTaskId === undefined ? null : { ...record.task },
        delegationId,
        agentPreset: plan.preset?.state === 'protected' ? plan.preset.presetId : undefined,
      })
    } catch (error) {
      // The old process died while the host call was outstanding: it must not
      // write an outcome after the restart (the new service reconciles it).
      if (disposed) return { kind: 'deferred', record: starting }
      if (errorCodeOf(error) === 'ACTIVATION_LIMIT_REACHED') {
        const queued = await requeueAfterCapacity({ record, starting, key, treeId, delegationId, executionId, queueEntryAdded, kind: 'new' })
        return { kind: 'capacity', record: queued }
      }
      if (!isProvablyPreDispatch(error)) {
        // The host may have created the child and failed to report it
        // (DUPLICATE_CHILD means a child with the durable id exists): never
        // collapse that into a terminal failure.
        const uncertain = await recordDispatchUncertain({
          key,
          delegationId,
          starting,
          error,
          executionId,
          kind: 'new',
          notify: notifyOnFailure,
          foreground,
          caller,
        })
        return { kind: 'verification', record: uncertain.record, receipt: uncertain.receipt }
      }
      const failure = await recordStartFailure({ key, delegationId, starting, error, notify: notifyOnFailure, foreground, caller, treeId })
      return { kind: 'failed', record: failure.record, receipt: failure.receipt }
    }
    if (disposed) return { kind: 'deferred', record: starting }
    const nativeStart = claimNativeStart(activation.childId)
    const taskClaim = activation.taskClaim ?? null
    if (record.task.teamTaskId !== null && record.task.teamTaskId !== undefined && taskClaim !== null && taskClaim.ok !== true) {
      const claimFailure = await recordTaskClaimFailure({
        key,
        delegationId,
        starting,
        activation,
        nativeStart,
        taskClaim,
        notify: notifyOnFailure,
        foreground,
        caller,
      })
      return { kind: 'failed', record: claimFailure.record, receipt: claimFailure.receipt }
    }
    if (record.task.teamTaskId !== null && record.task.teamTaskId !== undefined && taskClaim === null) {
      const claimFailure = await recordTaskClaimFailure({
        key,
        delegationId,
        starting,
        activation,
        nativeStart,
        taskClaim: { ok: false, code: 'TASK_CLAIM_UNAVAILABLE', detail: 'the host did not confirm a claim for the bound team task' },
        notify: notifyOnFailure,
        foreground,
        caller,
      })
      return { kind: 'failed', record: claimFailure.record, receipt: claimFailure.receipt }
    }
    const runningAt = now()
    const running = applyTransition(starting, {
      to: STATUS.RUNNING,
      at: runningAt,
      reason: 'activation-accepted',
      callerScope: 'lite',
      evidence: { kind: 'activation-accepted', ref: activation.childId },
    }).record
    running.member = { name: activation.name }
    running.childSessionId = activation.childId
    running.execution = {
      ...running.execution,
      nativeRunId: nativeStart?.runId ?? null,
      startedAt: runningAt,
      reservedChildId: null,
      priorRunId: null,
      adopted: false,
    }
    running.delivery = { state: 'received', messageId: activation.messageId ?? null, updatedAt: runningAt }
    running.task = { ...running.task, text: null }
    if (taskClaim !== null && taskClaim.ok === true && taskClaim.task !== null && taskClaim.task !== undefined) {
      const claimedAt = now()
      running.task = {
        ...running.task,
        ...taskSnapshotOf(taskClaim.task, claimedAt),
      }
      running.taskClaim = {
        state: 'claimed',
        at: claimedAt,
        revision: taskClaim.task.revision ?? null,
        ownerId: taskClaim.task.ownerId ?? null,
        persistence: taskClaim.persistence ?? 'confirmed',
        delivery: 'received',
      }
    }
    running.waitReason = null
    running.frozen = null
    running.updatedAt = runningAt
    // T07: start the Watchdog baseline for this execution (5-minute checks).
    running.watchdog = startWatchdogExecution(running, runningAt).watchdog
    if (running.execution.nativeRunId === null) pendingRunBind.set(activation.childId, tokenOf(treeId, delegationId, executionId))
    else pendingRunBind.delete(activation.childId)
    try {
      await persistRecord(key, running)
    } catch (error) {
      log('warn', `subagent-lite: the subagent started but its running state could not be recorded for ${delegationId}`, error)
    }
    clearReminders(treeId, delegationId)
    armWatchdog()
    watchActivation({ treeId, key, delegationId, executionId, fallback: running, activation, caller })
    if (!accepting) await stopFreshExecutionAfterUnload({ record: running, caller, treeId })
    return { kind: 'started', record: running }
  }

  /**
   * A host admission rejection is a queue, not a failure: restore the request
   * to `waiting-capacity` (keeping its ready-queue place when it already had
   * one) and retry on the next pump.
   */
  async function requeueAfterCapacity({ record, starting, key, treeId, delegationId, executionId, queueEntryAdded, kind, resumeEntry }) {
    const at = now()
    const transitioned = applyTransition(starting, {
      to: STATUS.WAITING_CAPACITY,
      at,
      reason: kind === 'resume' ? 'resume-capacity-wait' : 'capacity-wait',
      callerScope: 'lite',
      evidence: { kind: kind === 'resume' ? 'resume-queued' : 'capacity-wait', ref: executionId },
    }).record
    const back = structuredClone(record)
    back.status = STATUS.WAITING_CAPACITY
    back.transitions = transitioned.transitions
    back.evidence = transitioned.evidence
    back.role = starting.role
    back.execution = record.execution
    back.frozen = null
    back.task = { ...record.task }
    back.updatedAt = at
    if (record.status === STATUS.WAITING_CAPACITY) {
      back.waitReason = record.waitReason
    } else {
      back.waitReason = startWait('capacity', at, { readyAt: at })
    }
    if (kind === 'resume') {
      back.member = record.member
      back.childSessionId = record.childSessionId
      back.handoff = record.handoff
      back.resumeQueue = record.status === STATUS.WAITING_CAPACITY
        ? record.resumeQueue
        : [...(record.resumeQueue ?? []), resumeEntry]
      back.resumeBaseStatus = record.status === STATUS.WAITING_CAPACITY ? record.resumeBaseStatus : record.status
      back.resumeBaseDelivery = record.status === STATUS.WAITING_CAPACITY ? record.resumeBaseDelivery : record.delivery
      back.delivery = { ...record.delivery, state: 'pending-delivery', messageId: null, updatedAt: at }
    } else {
      back.delivery = { ...record.delivery, state: 'pending-delivery', messageId: null, updatedAt: at }
    }
    try {
      await persistRecord(key, back)
    } catch (error) {
      log('warn', `subagent-lite: could not record the capacity wait for ${delegationId}`, error)
    }
    if (!queueEntryAdded && record.status !== STATUS.WAITING_CAPACITY) {
      const added = await addQueueEntry(treeId, {
        delegationId,
        kind: kind === 'resume' ? 'resume' : 'new',
        readyAt: back.waitReason?.readyAt ?? at,
        ...(kind === 'resume' && resumeEntry !== undefined ? { requestId: resumeEntry.requestId } : {}),
        at,
      })
      if (!added.ok) {
        // The record itself is the durable retry source: pump reconciliation
        // re-adds a missing FIFO entry, and a failed write here must not
        // strand the request silently.
        log('warn', `subagent-lite: the ready queue entry for ${delegationId} was not persisted; scheduling a retry`)
        schedulePump(treeId)
      }
    }
    const settings = await readSettings()
    ensureReminder(back, settings)
    return back
  }

  async function startResumeAttempt({ caller, record, key, plan, message, requestId, queued = false, direct = false, notifyOnFailure = false }) {
    if (disposed || !accepting) return { kind: 'deferred', record }
    const treeId = record.treeId
    const delegationId = record.delegationId
    const attempt = (record.execution.attempt ?? 0) + 1
    const executionId = executionIdFor(delegationId, attempt)
    const at = now()
    let priorRunId = null
    if (typeof host.nativeFacts === 'function') {
      try {
        const facts = await host.nativeFacts({
          treeId,
          childSessionId: record.childSessionId,
          reservedChildId: null,
          taskId: record.task?.teamTaskId ?? null,
        })
        priorRunId = facts?.session?.lastRunId ?? null
      } catch {
        priorRunId = null
      }
    }
    const entry = { requestId, message, at }
    const base = structuredClone(record)
    const requestedSeq = Number(/^q-(\d+)$/.exec(typeof requestId === 'string' ? requestId : '')?.[1] ?? 0)
    base.resumeRequestSeq = Math.max(Number.isInteger(base.resumeRequestSeq) ? base.resumeRequestSeq : 0, requestedSeq)
    // The pending message text stays stored while the host call is in flight
    // and is cleared only after inbox acceptance (running) or on a terminal
    // failure/cancellation, so an interrupted send keeps what cannot be
    // reconstructed.
    const queue = base.resumeQueue ?? []
    if (!queue.some(item => item.requestId === requestId)) base.resumeQueue = [...queue, entry]
    const transitioned = applyTransition(base, {
      to: STATUS.STARTING,
      at,
      reason: 'resume-starting',
      callerScope: 'lead',
      evidence: { kind: 'resume-attempt', ref: executionId },
    })
    const starting = transitioned.record
    starting.execution = {
      ...starting.execution,
      id: executionId,
      attempt,
      nativeRunId: null,
      startedAt: null,
      endedAt: null,
      reservedChildId: null,
      intentAt: at,
      priorRunId,
      adopted: false,
      history: starting.execution.history ?? [],
    }
    if (starting.handoff !== null && starting.handoff !== undefined) {
      starting.handoff = { ...starting.handoff, answeredAt: at }
    }
    starting.waitReason = null
    starting.frozen = null
    starting.openTasks = []
    starting.resumeBaseStatus = record.resumeBaseStatus ?? record.status
    starting.resumeBaseDelivery = record.resumeBaseDelivery ?? record.delivery
    starting.delivery = { ...base.delivery, state: 'pending-delivery', messageId: null, updatedAt: at, intentAt: at }
    // A resume attempt may still be requeued at capacity: until the host
    // accepts the send, the live child keeps the grant captured when its
    // current execution started. The new execution's own capture is taken
    // only once the host accepts the continuation (see below).
    starting.role = roleSnapshotWithGrant(plan.role, plan.projectRoot, plan, { captured: record.role?.captured })
    starting.updatedAt = at
    try {
      await persistRecord(key, starting)
    } catch (error) {
      if (store.isUnknownOutcome(error)) {
        return { kind: 'verification', receipt: verificationReceipt(record, `the resume attempt could not be recorded: ${describeError(error)}`, false) }
      }
      if (direct) throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the resume attempt for ${delegationId} (${describeError(error)}); nothing was started.`, { cause: error })
      log('warn', `subagent-lite: could not record the resume attempt for ${delegationId}; leaving it queued`, error)
      return { kind: 'deferred', record }
    }
    const token = tokenOf(treeId, delegationId, executionId)
    pendingRunBind.set(record.childSessionId, token)
    let sent
    try {
      sent = await host.continueActivation(caller, {
        childSessionId: record.childSessionId,
        prompt: [{
          type: 'text',
          text: buildContinuationPrompt(plan.role, {
            delegationId,
            executionId,
            question: record.handoff?.question ?? null,
            taskId: record.task.teamTaskId ?? null,
          }, message),
        }],
        role: plan.role,
        grant: plan.grant,
        projectId: plan.projectRoot,
        agentOptions: plan.modelPlan.agentOptions,
        preload: plan.preload,
        knownSkills: plan.knownSkills,
        task: record.task.teamTaskId === null || record.task.teamTaskId === undefined ? null : { ...record.task },
        delegationId,
        signal: startSignal,
      })
    } catch (error) {
      if (pendingRunBind.get(record.childSessionId) === token) pendingRunBind.delete(record.childSessionId)
      if (disposed) return { kind: 'deferred', record: starting }
      if (errorCodeOf(error) === 'ACTIVATION_LIMIT_REACHED') {
        const queuedRecord = await requeueAfterCapacity({
          record,
          starting,
          key,
          treeId,
          delegationId,
          executionId,
          queueEntryAdded: queued || record.status === STATUS.WAITING_CAPACITY,
          kind: 'resume',
          resumeEntry: entry,
        })
        return { kind: 'capacity', record: queuedRecord }
      }
      if (!isProvablyPreDispatch(error)) {
        // The message may already be in the child's inbox: keep the queued
        // message and the pre-send run baseline, and let the Lead verify.
        const uncertain = await recordDispatchUncertain({
          key,
          delegationId,
          starting,
          error,
          executionId,
          kind: 'resume',
          notify: notifyOnFailure,
          foreground: false,
          caller,
        })
        return { kind: 'verification', record: uncertain.record, receipt: uncertain.receipt }
      }
      const failure = await recordResumeFailure({ record, starting, key, error, notify: notifyOnFailure, caller, treeId, foreground: false })
      return { kind: 'failed', record: failure.record, receipt: failure.receipt }
    }
    if (disposed) return { kind: 'deferred', record: starting }
    const runningAt = now()
    const nativeStart = claimNativeStart(record.childSessionId)
    const boundRun = boundRuns.get(token)
    const running = applyTransition(starting, {
      to: STATUS.RUNNING,
      at: runningAt,
      reason: 'resume-accepted',
      callerScope: 'lite',
      evidence: { kind: 'resume-accepted', ref: record.childSessionId },
    }).record
    running.member = { name: record.member.name }
    running.childSessionId = record.childSessionId
    running.execution = {
      ...running.execution,
      nativeRunId: nativeStart?.runId ?? boundRun ?? null,
      startedAt: runningAt,
    }
    running.delivery = { state: 'received', messageId: sent?.messageId ?? null, updatedAt: runningAt }
    // The host accepted this continuation: it is a new execution and snapshots
    // the effective grant of this moment for any later rebuild.
    running.role = roleSnapshotWithGrant(plan.role, plan.projectRoot, plan)
    running.resumeQueue = (starting.resumeQueue ?? []).filter(item => item.requestId !== requestId)
    running.resumeBaseStatus = null
    running.resumeBaseDelivery = null
    running.execution = { ...running.execution, reservedChildId: null, priorRunId: null, adopted: false }
    running.task = { ...running.task, text: null }
    running.waitReason = null
    running.frozen = null
    running.updatedAt = runningAt
    // T07: a new execution gets a fresh Watchdog baseline and alert state.
    running.watchdog = startWatchdogExecution(running, runningAt).watchdog
    if (running.execution.nativeRunId !== null) {
      boundRuns.delete(token)
      if (pendingRunBind.get(record.childSessionId) === token) pendingRunBind.delete(record.childSessionId)
    } else {
      pendingRunBind.set(record.childSessionId, token)
    }
    try {
      await persistRecord(key, running)
    } catch (error) {
      log('warn', `subagent-lite: the resumed execution started but its running state could not be recorded for ${delegationId}`, error)
    }
    clearReminders(treeId, delegationId)
    armWatchdog()
    if (!accepting) await stopFreshExecutionAfterUnload({ record: running, caller, treeId })
    return { kind: 'started', record: running, receipt: resumeRunningReceipt(running, executionId) }
  }

  /**
   * T09: the host accepted a start while the plugin was unloading. The fresh
   * execution is real, so it is recorded first and then stopped through the
   * same conditional shutdown stop path — never left running unconstrained and
   * never dispatched twice. The caller still gets its `started` receipt; the
   * Lead learns the real outcome from the normal end evidence.
   */
  async function stopFreshExecutionAfterUnload({ record, caller, treeId }) {
    const state = shutdownState ?? { reason: 'disabled', frozen: [], stopped: [], stopping: [], starting: [], skipped: [], failed: [] }
    await requestShutdownStop({ record, caller, reason: state.reason ?? 'disabled', state })
  }

  // ---- pump ---------------------------------------------------------------

  function schedulePump(treeId) {
    if (disposed || !accepting) return
    Promise.resolve()
      .then(() => pump(treeId))
      .catch(error => log('error', `subagent-lite: pump for tree ${treeId} failed`, error))
  }

  function schedulePumpAll() {
    Promise.resolve()
      .then(() => pumpAll())
      .catch(error => log('error', 'subagent-lite: pumpAll failed', error))
  }

  async function pump(treeId) {
    if (disposed || !accepting) return
    if (typeof treeId !== 'string' || treeId === '') return
    return withTreeLock(treeId, () => pumpLocked(treeId, {}))
  }

  async function pumpAll() {
    if (disposed || !accepting) return
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch {
      return
    }
    const treeIds = new Set()
    for (const record of all) {
      if (record.status === STATUS.WAITING_CAPACITY || record.status === STATUS.WAITING_DEPENDENCY) treeIds.add(record.treeId)
      else if ((record.resumeQueue ?? []).length > 0 && !isExecutionActive(record)) treeIds.add(record.treeId)
    }
    for (const treeId of treeIds) {
      try {
        await pump(treeId)
      } catch (error) {
        log('error', `subagent-lite: pumpAll failed for tree ${treeId}`, error)
      }
    }
  }

  async function freezeRecord(record, freeze, key, { announce = false } = {}) {
    const at = now()
    const transitioned = applyTransition(record, {
      to: STATUS.FROZEN,
      at,
      reason: `frozen-${freeze.reason}`,
      callerScope: 'lite',
      evidence: { kind: 'frozen', ref: freeze.code ?? freeze.reason },
    }).record
    const next = {
      ...transitioned,
      frozen: startFrozen(freeze.reason, freeze.detail ?? null, freeze.code ?? freeze.reason, at),
      waitReason: { kind: 'frozen', detail: freeze.detail ?? null, since: at },
      updatedAt: at,
    }
    try {
      await persistRecord(key, next)
    } catch (error) {
      log('warn', `subagent-lite: could not record the freeze of ${record.delegationId}`, error)
    }
    clearReminders(record.treeId, record.delegationId)
    await removeQueueEntry(record.treeId, record.delegationId)
    if (announce) await announceFreeze(next)
    return next
  }

  /**
   * A queued background request frozen at dequeue is otherwise invisible until
   * the Lead happens to poll it: report each freeze once (delegation, reason
   * and the next step), like the wait reminders, and never repeat it.
   */
  async function announceFreeze(record) {
    const frozen = record.frozen
    if (frozen === null || frozen === undefined) return
    const token = `${record.treeId}|${record.delegationId}|${frozen.since}`
    if (freezeNotified.has(token)) return
    rememberBoundedToken(freezeNotified, token, BLOCKED_REPORT_LIMIT)
    const caller = await callerOfTree(record.treeId)
    if (caller === undefined) return
    const detail = frozen.detail === null || frozen.detail === undefined ? '' : `: ${frozen.detail}`
    const text = boundText([
      `[subagent-lite] Delegation ${record.delegationId} was frozen (${frozen.reason}${detail}).`,
      `Role: ${record.role.name}; lifetime: ${record.lifetime}; it was removed from this tree's ready queue and nothing was dispatched, dropped or changed upstream.`,
      `Next: fix the missing condition, then confirm with AgentControl resume {delegation_id:"${record.delegationId}"} — the request is revalidated and re-enters the ready queue with a new ready time. The Lead can also cancel it.`,
    ].join('\n'), LIMITS.NOTIFICATION_MAX)
    try {
      await host.notifyLead(caller, text)
    } catch (error) {
      log('warn', `subagent-lite: could not deliver the freeze notice for ${record.delegationId}`, error)
    }
  }

  async function failFromRevalidation(record, freeze, key, { foreground = false } = {}) {
    const at = now()
    const transitioned = applyTransition(record, {
      to: STATUS.FAILED,
      at,
      reason: 'dequeue-revalidation-failed',
      callerScope: 'lite',
      evidence: { kind: 'dequeue-revalidation-failed', ref: freeze.code ?? freeze.reason },
    })
    const failed = transitioned.record
    failed.execution = { ...failed.execution, endedAt: at }
    failed.frozen = null
    failed.waitReason = null
    failed.delivery = { state: 'failed', messageId: null, updatedAt: at }
    failed.resumeQueue = []
    failed.resumeBaseStatus = null
    failed.resumeBaseDelivery = null
    const diagnostic = sanitizeText(freeze.detail ?? freeze.reason, LIMITS.RESULT_DIAGNOSTIC_MAX)
    failed.result = {
      ...failed.result,
      version: failed.result.version + 1,
      outcome: 'failure',
      stopReason: freeze.code ?? 'REVALIDATION_FAILED',
      summary: null,
      diagnostic,
      returnedAt: at,
      notification: 'none',
      notifiedAt: null,
      evidenceId: transitioned.evidenceId,
    }
    failed.task = { ...failed.task, text: null }
    try {
      await persistRecord(key, failed)
    } catch (error) {
      log('warn', `subagent-lite: could not record the dequeue rejection of ${record.delegationId}`, error)
    }
    clearReminders(record.treeId, record.delegationId)
    return {
      record: failed,
      receipt: {
        delegation_id: record.delegationId,
        status: STATUS.FAILED,
        role: record.role.name,
        lifetime: record.lifetime,
        background: !foreground,
        next_actor: nextActorOf(STATUS.FAILED),
        error_code: freeze.code ?? 'REVALIDATION_FAILED',
        error: diagnostic,
        message: `Delegation ${record.delegationId} was not started (${freeze.code ?? 'REVALIDATION_FAILED'}). ${diagnostic}`,
      },
    }
  }

  async function revalidateNewAtDequeue(caller, record) {
    let currentRoot
    try {
      currentRoot = await host.projectRoot(caller)
    } catch (error) {
      return { ok: false, freeze: { reason: 'project-changed', detail: `the project could not be resolved (${describeError(error)})`, code: 'PROJECT_CHANGED' } }
    }
    if (typeof record.role.projectRoot === 'string' && record.role.projectRoot !== '' && currentRoot !== record.role.projectRoot) {
      return { ok: false, freeze: { reason: 'project-changed', detail: `the tree now runs in ${JSON.stringify(currentRoot)} but the delegation was granted in ${JSON.stringify(record.role.projectRoot)}`, code: 'PROJECT_CHANGED' } }
    }
    const taskCheck = await checkTaskForDispatch(caller, record)
    if (!taskCheck.ok) return taskCheck
    try {
      const plan = await resolveNewPlan(caller, record, undefined)
      return { ok: true, plan }
    } catch (error) {
      return { ok: false, freeze: freezeFromPlanError(error) }
    }
  }

  async function revalidateResumeAtDequeue(caller, record) {
    let currentRoot
    try {
      currentRoot = await host.projectRoot(caller)
    } catch (error) {
      return { ok: false, freeze: { reason: 'project-changed', detail: `the project could not be resolved (${describeError(error)})`, code: 'PROJECT_CHANGED' } }
    }
    if (typeof record.role.projectRoot === 'string' && record.role.projectRoot !== '' && currentRoot !== record.role.projectRoot) {
      return { ok: false, freeze: { reason: 'project-changed', detail: `the tree now runs in ${JSON.stringify(currentRoot)} but the delegation was granted in ${JSON.stringify(record.role.projectRoot)}`, code: 'PROJECT_CHANGED' } }
    }
    const taskCheck = await checkTaskForDispatch(caller, record)
    if (!taskCheck.ok) return taskCheck
    try {
      const plan = await planContinuation({ caller, record, signal: undefined })
      return { ok: true, plan }
    } catch (error) {
      return { ok: false, freeze: freezeFromPlanError(error) }
    }
  }

  /**
   * One pump pass for a tree: move dependency-ready requests into the ready
   * queue, move ended-execution resume requests into the ready queue, then
   * dispatch the FIFO head while the host admits executions. The host's
   * ACTIVATION_LIMIT_REACHED is the admission authority; nothing is reserved
   * by hand. Revalidation happens before every dispatch.
   */
  /**
   * T09: a plugin that is being disabled/unloaded takes no new work. Reads and
   * end-evidence settlement still finish; creation, continuation and dispatch
   * are refused with an explicit code and no side effect.
   */
  function assertAccepting(action) {
    if (accepting) return
    const reason = shutdownState?.reason ?? 'disabled'
    throw new LiteError('PLUGIN_STOPPING', `subagent-lite is stopping (${reason}); ${action} was refused. No delegation was created, queued or resumed, and no existing ownership was changed. Waiting work stays frozen for the next start, which requires Lead confirmation.`)
  }

  async function pumpLocked(treeId, context = {}) {
    if (disposed || !accepting) return
    if (!startupReconciled) await reconcileStartup()
    // Fail closed: without a successful classification of pre-restart work no
    // dispatch (queued or direct) is allowed.
    if (!startupReconciled) return
    const caller = callersByTree.get(treeId)
    if (caller === undefined) return
    const settings = await readSettings()
    let records = await readDelegations(treeId)
    const replace = (next) => {
      records = records.map(item => item.delegationId === next.delegationId ? next : item)
    }

    // Phase A: dependency waits become ready; queued resumes behind ended
    // executions enter the same ready FIFO with a new ready time.
    for (const original of [...records]) {
      const record = records.find(item => item.delegationId === original.delegationId) ?? original
      if (isRecoveryGated(record)) continue
      if (record.status === STATUS.WAITING_DEPENDENCY) {
        const verdict = await evaluateDependency(caller, record)
        if (verdict.kind === 'ready') {
          const at = now()
          const transitioned = applyTransition(record, {
            to: STATUS.WAITING_CAPACITY,
            at,
            reason: 'dependency-ready',
            callerScope: 'lite',
            evidence: { kind: 'dependency-ready', ref: record.task.teamTaskId },
          }).record
          const next = {
            ...transitioned,
            waitReason: startWait('capacity', at, { readyAt: at }),
            task: { ...transitioned.task, ...taskSnapshotOf(verdict.task, at) },
            delivery: { ...transitioned.delivery, state: 'pending-delivery', messageId: null, updatedAt: at },
            ...(record.childSessionId !== null && record.childSessionId !== undefined
              ? {
                resumeBaseStatus: record.resumeBaseStatus ?? record.status,
                resumeBaseDelivery: record.resumeBaseDelivery ?? record.delivery,
              }
              : {}),
            updatedAt: at,
          }
          try {
            await persistRecord(delegationKey(treeId, next.delegationId), next)
          } catch (error) {
            log('warn', `subagent-lite: could not move ${next.delegationId} to the ready queue`, error)
            continue
          }
          replace(next)
          await addQueueEntry(treeId, {
            delegationId: next.delegationId,
            kind: record.childSessionId !== null && record.childSessionId !== undefined ? 'resume' : 'new',
            readyAt: at,
            ...(record.childSessionId !== null && record.childSessionId !== undefined && (next.resumeQueue ?? []).length > 0
              ? { requestId: next.resumeQueue[0].requestId }
              : {}),
            at,
          })
          clearReminders(treeId, next.delegationId)
        } else if (verdict.kind === 'freeze') {
          const frozen = await freezeRecord(record, verdict, delegationKey(treeId, record.delegationId), { announce: true })
          replace(frozen)
        }
        continue
      }
      // (The recovery gate was already applied at the top of this loop.)
      if (record.childSessionId === null || record.childSessionId === undefined) continue
      if ((record.resumeQueue ?? []).length === 0) continue
      if (record.status === STATUS.WAITING_CAPACITY || record.status === STATUS.FROZEN || record.status === STATUS.WAITING_DEPENDENCY) continue
      if (isUnstartedStatus(record.status) || record.status === STATUS.NEEDS_VERIFICATION || record.status === STATUS.CLOSED || record.status === STATUS.RECLAIMED) continue
      if (isExecutionActive(record)) continue
      const at = now()
      const head = record.resumeQueue[0]
      const transitioned = applyTransition(record, {
        to: STATUS.WAITING_CAPACITY,
        at,
        reason: 'resume-ready-queue',
        callerScope: 'lite',
        evidence: { kind: 'resume-queued', ref: head.requestId },
      }).record
      const next = {
        ...transitioned,
        waitReason: startWait('capacity', at, { readyAt: at }),
        resumeBaseStatus: record.resumeBaseStatus ?? record.status,
        resumeBaseDelivery: record.resumeBaseDelivery ?? record.delivery,
        delivery: { ...record.delivery, state: 'pending-delivery', messageId: null, updatedAt: at },
        updatedAt: at,
      }
      try {
        await persistRecord(delegationKey(treeId, next.delegationId), next)
      } catch (error) {
        log('warn', `subagent-lite: could not queue the pending resume of ${next.delegationId}`, error)
        continue
      }
      replace(next)
      await addQueueEntry(treeId, { delegationId: next.delegationId, kind: 'resume', readyAt: at, requestId: head.requestId, at })
      clearReminders(treeId, next.delegationId)
    }

    // Reconcile missing ready-queue entries from the durable waiting records:
    // a failed or interrupted FIFO write (or a crash between the record and
    // tree writes) must never strand a waiting-capacity request. Adding an
    // entry is idempotent, so an unknown-outcome write that landed is safe.
    for (const record of records) {
      if (record.status !== STATUS.WAITING_CAPACITY) continue
      if (isRecoveryGated(record)) continue
      const treeNow = (await readTree(treeId)) ?? createTreeRecord(treeId, now())
      const present = (treeNow.queue ?? []).some(entry => entry.delegationId === record.delegationId)
      if (present) continue
      const isResume = record.childSessionId !== null && record.childSessionId !== undefined
      if (isResume && (record.resumeQueue ?? []).length === 0) continue
      const at = now()
      await addQueueEntry(treeId, {
        delegationId: record.delegationId,
        kind: isResume ? 'resume' : 'new',
        readyAt: record.waitReason?.readyAt ?? at,
        ...(isResume ? { requestId: record.resumeQueue[0].requestId } : {}),
        at,
      })
    }

    // Phase B: dispatch the ready FIFO head(s).
    let guard = 0
    while (guard < 200) {
      guard += 1
      const tree = (await readTree(treeId)) ?? createTreeRecord(treeId, now())
      const queue = readyQueueOf(tree)
      if (queue.length === 0) break
      const head = queue[0]
      const key = delegationKey(treeId, head.delegationId)
      let record
      try {
        record = await store.read(TABLES.delegations, key)
      } catch {
        break
      }
      if (record === undefined || record === null || record.status !== STATUS.WAITING_CAPACITY) {
        await removeQueueEntry(treeId, head.delegationId)
        continue
      }
      if (isRecoveryGated(record)) {
        // Pre-restart work never dispatches before the Lead confirms it. It is
        // not dispatchable, so it leaves the FIFO without blocking new work;
        // confirmation re-adds it with a fresh ready time.
        await removeQueueEntry(treeId, head.delegationId)
        continue
      }
      const isResume = record.childSessionId !== null && record.childSessionId !== undefined
      if (isResume && (record.resumeQueue ?? []).length === 0) {
        await removeQueueEntry(treeId, head.delegationId)
        continue
      }
      if (isResume && isExecutionActive(record)) {
        await removeQueueEntry(treeId, head.delegationId)
        continue
      }
      // T09: the unload may have started while this pass was awaiting a read
      // or a revalidation. Never dispatch after the plugin stopped accepting.
      if (!accepting) break
      const direct = context.direct !== undefined && context.direct.delegationId === record.delegationId ? context.direct : undefined
      const verdict = isResume
        ? await revalidateResumeAtDequeue(caller, record)
        : await revalidateNewAtDequeue(caller, record)
      if (verdict.ok !== true) {
        if (direct !== undefined) {
          context.directOutcome = { kind: 'failed', ...(await failFromRevalidation(record, verdict.freeze, key, { foreground: direct.foreground === true })) }
          await removeQueueEntry(treeId, head.delegationId)
          replace((await store.read(TABLES.delegations, key)) ?? record)
          continue
        }
        const frozen = await freezeRecord(record, verdict.freeze, key, { announce: true })
        replace(frozen)
        continue
      }
      // Revalidation is async (role/trust/project/task reads): an unload that
      // began meanwhile must still win over this dispatch.
      if (!accepting) break
      let result
      try {
        if (isResume) {
          const entry = record.resumeQueue[0]
          result = await startResumeAttempt({
            caller,
            record,
            key,
            plan: verdict.plan,
            message: entry.message,
            requestId: entry.requestId,
            queued: true,
            direct: direct !== undefined,
            notifyOnFailure: direct === undefined,
          })
        } else {
          result = await startNewAttempt({
            caller,
            record,
            key,
            plan: verdict.plan,
            direct: direct !== undefined,
            foreground: direct?.foreground === true,
            notifyOnFailure: direct === undefined,
            queueEntryAdded: true,
          })
        }
      } catch (error) {
        // A dropped dispatch intent is a known, provable non-delivery: report
        // it to a direct caller, and keep the record out of this pass instead of
        // letting the whole pump reject.
        if (direct !== undefined) throw error
        log('warn', `subagent-lite: could not record the dispatch intent for ${record.delegationId}; leaving it queued`, error)
        replace((await store.read(TABLES.delegations, key)) ?? record)
        break
      }
      if (result.kind === 'capacity') {
        if (direct !== undefined) context.directOutcome = { kind: 'queued', record: result.record }
        // The host is full: keep the head in place and stop this pass.
        break
      }
      if (result.kind === 'deferred') break
      await removeQueueEntry(treeId, head.delegationId)
      if (result.kind === 'started') {
        replace(result.record)
        if (direct !== undefined) context.directOutcome = { kind: 'started', record: result.record }
        continue
      }
      if (result.kind === 'failed') {
        replace(result.record)
        if (direct !== undefined) context.directOutcome = { kind: 'failed', record: result.record, receipt: result.receipt }
        continue
      }
      if (result.kind === 'verification') {
        if (direct !== undefined) context.directOutcome = { kind: 'verification', receipt: result.receipt }
        break
      }
    }

    // Phase C: make sure every waiting record has its one-shot reminder armed.
    const finalRecords = await readDelegations(treeId)
    let waitingAny = false
    for (const record of finalRecords) {
      if (record.status === STATUS.WAITING_CAPACITY || record.status === STATUS.WAITING_DEPENDENCY) {
        if (isRecoveryGated(record)) continue
        waitingAny = true
        ensureReminder(record, settings)
      }
    }
    if (waitingAny) scheduleTick()
  }

  // ---- Agent: accept and dispatch ----------------------------------------

  async function createDelegation(rawArgs, caller, signal) {
    assertLead(caller, 'create delegations')
    assertAccepting('creating a delegation')
    const args = validateAgentArgs(rawArgs)
    if (!startupReconciled) await reconcileStartup()
    if (!startupReconciled) {
      const error = startupReconcileError
      throw new LiteError('RECOVERY_UNRESOLVED', `Restart reconciliation of saved delegations has not completed (${error?.code ?? 'RECOVERY_PENDING'}: ${error?.detail ?? 'reconciliation has not run yet'}). Dispatch is paused until it succeeds; nothing was started or accepted. Make storage readable and retry (AgentControl status retries reconciliation).`)
    }
    const provider = args.inheritContext ? 'fork' : 'spawn'
    const capability = host.checkStart({
      provider,
      inheritContext: args.inheritContext,
      needsAgentOptions: args.model !== null || args.thinking !== null,
    })
    if (capability !== null && capability.ok === false) {
      throw new LiteError(capability.code ?? 'CAPABILITY_UNAVAILABLE', capability.message ?? 'Managed subagent delegation is unavailable on this host. Nothing was started; the native entry is unchanged.')
    }
    let projectRoot
    let role
    try {
      projectRoot = await host.projectRoot(caller, signal)
      const facts = await host.roleFacts(caller, projectRoot, signal)
      const resolved = await roles.get(args.role, { caller, projectRoot, signal, knownTools: facts.knownTools, knownSkills: facts.knownSkills })
      role = resolved.role
      if (role === undefined || role.available === false) {
        const candidates = (resolved.roles ?? []).filter(entry => entry.name === args.role)
        if (candidates.length === 0) {
          throw new LiteError('ROLE_NOT_FOUND', `Unknown role ${JSON.stringify(args.role)}. Use AgentControl {"action":"roles"} to list available roles; general-purpose is always available. Nothing was started.`)
        }
        const unavailable = candidates.find(entry => entry.available === false) ?? candidates[0]
        throw new LiteError('ROLE_UNAVAILABLE', `Role ${JSON.stringify(args.role)} is not available: ${unavailable.reason ?? 'the definition is invalid or untrusted'}. Nothing was started; the system never falls back to another role such as general-purpose.`)
      }
    } catch (error) {
      if (error instanceof LiteError) throw error
      throw new LiteError('ROLE_LOOKUP_FAILED', `Could not read the role catalog: ${describeError(error)}. Nothing was started.`, { cause: error })
    }
    if (role === undefined || role === null) {
      throw new LiteError('ROLE_NOT_FOUND', `Unknown role ${JSON.stringify(args.role)}. Use AgentControl {"action":"roles"} to list available roles; general-purpose is always available. Nothing was started.`)
    }
    let modelPlan
    try {
      modelPlan = await host.resolveModel({ caller, role, model: args.model, thinking: args.thinking, signal })
    } catch (error) {
      if (error instanceof LiteError) throw error
      throw new LiteError('MODEL_UNAVAILABLE', `Could not validate the model selection: ${describeError(error)}. Nothing was started.`, { cause: error })
    }
    if (modelPlan.agentOptions !== undefined) {
      const modelCapability = host.checkStart({
        provider,
        inheritContext: args.inheritContext,
        needsAgentOptions: true,
      })
      if (modelCapability !== null && modelCapability.ok === false) {
        throw new LiteError(modelCapability.code ?? 'CAPABILITY_UNAVAILABLE', modelCapability.message ?? 'This host cannot apply the requested model or thinking override. Nothing was started.', { cause: undefined })
      }
    }

    // A task-bound request requires the native Teams board and a task that is
    // still claimable by this new member. Without Teams the request is
    // rejected; it never silently becomes a plain delegation.
    let task = null
    if (args.task.teamTaskId !== null) {
      const facts = await readTaskFacts(caller, args.task.teamTaskId)
      if (facts.available !== true) {
        const reason = facts.reason ?? 'TEAMS_UNAVAILABLE'
        if (reason === 'TEAMS_UNAVAILABLE') {
          throw new LiteError('TEAMS_UNAVAILABLE', `task_id ${JSON.stringify(args.task.teamTaskId)} requires the native Agent Teams board, which is not available in this host. Nothing was started; the request is not converted into plain work.`)
        }
        throw new LiteError('TASK_LOOKUP_FAILED', `Could not read team task ${JSON.stringify(args.task.teamTaskId)} from the native board (${facts.detail ?? reason}). Nothing was started.`)
      }
      if (facts.enabled !== true) {
        throw new LiteError('TEAMS_DISABLED', `The native Teams board is disabled for this tree, so task_id ${JSON.stringify(args.task.teamTaskId)} cannot be delegated. Nothing was started; it is not converted into plain work.`)
      }
      const boundTask = facts.task
      if (boundTask === undefined || boundTask === null) {
        throw new LiteError('TASK_NOT_FOUND', `No team task ${JSON.stringify(args.task.teamTaskId)} exists in this tree. Create it on the native board first; nothing was started.`)
      }
      if (boundTask.status === 'deleted') {
        throw new LiteError('TASK_DELETED', `Team task ${boundTask.id} was deleted; nothing was started.`)
      }
      if (boundTask.status === 'completed') {
        throw new LiteError('TASK_COMPLETED', `Team task ${boundTask.id} is already completed; a new delegation cannot claim it. Nothing was started.`)
      }
      if (boundTask.ownerId !== undefined && boundTask.ownerId !== null) {
        throw new LiteError('TASK_ALREADY_CLAIMED', `Team task ${boundTask.id} is already owned by another member; a new delegation will not claim over it. Nothing was started.`)
      }
      if (boundTask.status !== 'pending') {
        throw new LiteError('TASK_NOT_READY', `Team task ${boundTask.id} is ${boundTask.status}; it is not claimable by a new member. Nothing was started.`)
      }
      task = boundTask
    }

    const treeId = caller.rootId
    callersByTree.set(treeId, caller)
    const foreground = args.runInBackground === false
    const settings = await readSettings()

    const outcome = await withTreeLock(treeId, async () => {
      let allDelegations
      let tree
      try {
        ;[allDelegations, tree] = await Promise.all([
          store.list(TABLES.delegations),
          store.read(TABLES.trees, treeId),
        ])
      } catch (error) {
        throw new LiteError('STORAGE_READ_FAILED', `Could not read Lite storage before accepting the delegation (${describeError(error)}). Nothing was started.`, { cause: error })
      }
      const existing = allDelegations.filter(record => record.treeId === treeId)
      const unstarted = unstartedCount(existing)
      if (unstarted >= settings.maxUnstartedPerTree) {
        throw new LiteError('QUEUE_LIMIT_REACHED', `This tree already has ${unstarted} accepted but unstarted request(s), which is the configured limit (${settings.maxUnstartedPerTree}). Nothing was accepted, queued, or changed; wait for a request to start or cancel one.`)
      }
      if (task !== null && existing.some(record => record.task.teamTaskId === task.id && holdsTaskActivity(record))) {
        throw new LiteError('TASK_ALREADY_DELEGATED', `Team task ${task.id} already has an active delegation in this tree. Duplicate concurrent delegations for the same task are rejected; use AgentControl status to find it. Nothing was started.`)
      }
      const number = nextDelegationNumber(existing, tree)
      const delegationId = `d-${number}`
      const key = delegationKey(treeId, delegationId)
      const at = now()
      const snapshot = task === null ? null : taskSnapshotOf(task, at)

      // Phase 1: persist an explicit unknown-acceptance marker.
      let record = createDelegationRecord({
        delegationId,
        treeId,
        role: { ...role, projectRoot },
        lifetime: args.lifetime,
        request: {
          name: args.name,
          inheritContext: args.inheritContext,
          runInBackground: args.runInBackground,
          model: args.model,
          thinking: args.thinking,
        },
        task: {
          text: args.task.text,
          teamTaskId: args.task.teamTaskId,
          ...(snapshot === null ? {} : { revision: snapshot.revision }),
        },
        at,
      })
      if (snapshot !== null) {
        record.task = { ...record.task, ...snapshot }
      }
      record = applyTransition(record, {
        to: STATUS.NEEDS_VERIFICATION,
        at,
        reason: 'acceptance-intent',
        callerScope: 'lead',
        evidence: { kind: 'acceptance-intent', ref: null },
      }).record
      try {
        await store.write(TABLES.delegations, key, record)
      } catch (error) {
        if (store.isUnknownOutcome(error)) return { kind: 'receipt', receipt: verificationReceipt(record, 'the acceptance write outcome is unknown', foreground) }
        throw new LiteError('STORAGE_WRITE_FAILED', `Could not write the delegation to Lite storage before starting it (${describeError(error)}). Nothing was started; fix storage and try again.`, { cause: error })
      }

      // Phase 2: commit acceptance.
      const acceptedAt = now()
      let accepted = applyTransition(record, {
        to: STATUS.ACCEPTED,
        at: acceptedAt,
        reason: 'acceptance-committed',
        callerScope: 'lead',
        evidence: { kind: 'acceptance-committed', ref: null },
      }).record
      accepted.acceptedAt = acceptedAt
      try {
        await store.write(TABLES.delegations, key, accepted)
      } catch (error) {
        if (store.isUnknownOutcome(error)) {
          return { kind: 'receipt', receipt: verificationReceipt(record, `the acceptance commit was not confirmed: ${describeError(error)}`, foreground) }
        }
        // Known failure: the acceptance provably did not commit and nothing
        // was dispatched. Withdraw the interim needs-verification record so a
        // definite failure is never mistaken for an unknown outcome.
        try {
          await store.remove(TABLES.delegations, key)
        } catch (removeError) {
          log('warn', `subagent-lite: could not withdraw the unaccepted record for ${delegationId}`, removeError)
        }
        throw new LiteError('STORAGE_WRITE_FAILED', `Could not commit the acceptance of ${delegationId} to Lite storage (${describeError(error)}). Nothing was started; fix storage and try again.`, { cause: error })
      }

      // T09: an unload that began while this acceptance was in flight still
      // wins. The request was durably accepted but never dispatched, so it is
      // frozen with the plugin-stopped reason instead of being queued.
      if (!accepting) {
        const frozen = await freezeRecord(accepted, {
          reason: 'plugin-stopped',
          detail: 'subagent-lite stopped while this request was being accepted; it was never dispatched and requires the Lead\'s explicit confirmation after Lite is enabled again',
          code: 'PLUGIN_STOPPED',
        }, key)
        return { kind: 'receipt', receipt: queuedReceipt(frozen, { queueReason: 'frozen' }) }
      }

      // Tree counter is a hint that prevents id reuse after cleanup.
      try {
        const nextTree = tree === undefined || tree === null ? createTreeRecord(treeId, now()) : structuredClone(tree)
        nextTree.nextDelegationNumber = Math.max(nextTree.nextDelegationNumber ?? 0, number)
        nextTree.updatedAt = now()
        await store.write(TABLES.trees, treeId, nextTree)
      } catch (error) {
        log('warn', `subagent-lite: could not update the tree counter for ${treeId}`, error)
      }

      // Dependency wait: no capacity, no ready-queue entry, no task owner.
      if (task !== null && task.ready !== true) {
        const waitAt = now()
        const transitioned = applyTransition(accepted, {
          to: STATUS.WAITING_DEPENDENCY,
          at: waitAt,
          reason: 'dependency-wait',
          callerScope: 'lead',
          evidence: { kind: 'dependency-wait', ref: task.id },
        }).record
        const waiting = {
          ...transitioned,
          waitReason: startWait('dependency', waitAt, { detail: `task ${task.id} is blocked by incomplete dependencies` }),
          task: { ...transitioned.task, ...taskSnapshotOf(task, waitAt) },
          delivery: { state: 'pending-delivery', messageId: null, updatedAt: waitAt },
          updatedAt: waitAt,
        }
        try {
          await persistRecord(key, waiting)
        } catch (error) {
          if (store.isUnknownOutcome(error)) return { kind: 'receipt', receipt: verificationReceipt(accepted, `the dependency wait could not be recorded: ${describeError(error)}`, foreground) }
          throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the dependency wait for ${delegationId} (${describeError(error)}).`, { cause: error })
        }
        ensureReminder(waiting, settings)
        if (foreground) {
          const converted = await convertForeground(waiting, key, 'waiting-dependency')
          return { kind: 'receipt', receipt: queuedReceipt(converted, { converted: true, queueReason: 'waiting-dependency' }) }
        }
        return { kind: 'receipt', receipt: queuedReceipt(waiting, { queueReason: 'waiting-dependency' }) }
      }

      if (task !== null) accepted.task = { ...accepted.task, ...taskSnapshotOf(task, now()) }

      const executionId = executionIdFor(delegationId, 1)
      const waiterToken = tokenOf(treeId, delegationId, executionId)
      const waiter = foreground ? createWaiter(waiterToken, signal) : null

      const queue = readyQueueOf(tree)
      if (queue.length === 0) {
        // Nothing ahead in this tree's ready FIFO: attempt the start now and
        // let the host's admission result decide between running and queued.
        const taskCheck = await checkTaskForDispatch(caller, accepted)
        if (taskCheck.ok !== true) {
          if (foreground) dropWaiter(waiterToken)
          const failure = await failFromRevalidation(accepted, taskCheck.freeze, key, { foreground })
          return { kind: 'receipt', receipt: failure.receipt }
        }
        let plan
        try {
          plan = await resolveNewPlan(caller, accepted, signal)
        } catch (error) {
          if (foreground) dropWaiter(waiterToken)
          const receipt = await recordRejection({
            key,
            delegationId,
            starting: accepted,
            code: errorCodeOf(error) ?? 'ROLE_UNAVAILABLE',
            message: describeError(error),
            foreground,
          })
          return { kind: 'receipt', receipt }
        }
        let result
        try {
          result = await startNewAttempt({ caller, record: accepted, key, plan, direct: true, foreground })
        } catch (error) {
          // A known failure to record the dispatch intent: nothing started, so
          // never leave a foreground waiter behind.
          if (foreground) dropWaiter(waiterToken)
          throw error
        }
        if (result.kind === 'started') {
          if (foreground) return { kind: 'await', waiter, delegationId, treeId, executionId }
          return { kind: 'receipt', receipt: receiptFromRecord(result.record) }
        }
        if (result.kind === 'capacity') {
          if (foreground) {
            dropWaiter(waiterToken)
            const converted = await convertForeground(result.record, key, 'waiting-capacity')
            return { kind: 'receipt', receipt: queuedReceipt(converted, { converted: true, queueReason: 'waiting-capacity' }) }
          }
          return { kind: 'receipt', receipt: receiptFromRecord(result.record) }
        }
        if (result.kind === 'failed') {
          if (foreground) dropWaiter(waiterToken)
          return { kind: 'receipt', receipt: result.receipt }
        }
        if (result.kind === 'verification') {
          if (foreground) dropWaiter(waiterToken)
          return { kind: 'receipt', receipt: result.receipt }
        }
        if (foreground) dropWaiter(waiterToken)
        return { kind: 'receipt', receipt: queuedReceipt(result.record ?? accepted, { queueReason: 'waiting-capacity' }) }
      }

      // Older ready requests exist in this tree: join the FIFO behind them.
      const queueAt = now()
      const transitioned = applyTransition(accepted, {
        to: STATUS.WAITING_CAPACITY,
        at: queueAt,
        reason: 'ready-queued',
        callerScope: 'lite',
        evidence: { kind: 'ready-queued', ref: delegationId },
      }).record
      const queued = {
        ...transitioned,
        waitReason: startWait('capacity', queueAt, { readyAt: queueAt }),
        delivery: { state: 'pending-delivery', messageId: null, updatedAt: queueAt },
        updatedAt: queueAt,
      }
      try {
        await persistRecord(key, queued)
      } catch (error) {
        if (foreground) dropWaiter(waiterToken)
        if (store.isUnknownOutcome(error)) return { kind: 'receipt', receipt: verificationReceipt(accepted, `the ready queue entry could not be recorded: ${describeError(error)}`, foreground) }
        throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the ready queue entry for ${delegationId} (${describeError(error)}).`, { cause: error })
      }
      await addQueueEntry(treeId, { delegationId, kind: 'new', readyAt: queueAt, at: queueAt })
      ensureReminder(queued, settings)
      const pumpContext = { direct: { delegationId, foreground } }
      await pumpLocked(treeId, pumpContext)
      const current = (await store.read(TABLES.delegations, key)) ?? queued
      return settleDirectOutcome({ current, foreground, key, treeId, waiterToken, waiter, pumpContext })
    })
    if (outcome.kind === 'await') {
      const settled = await outcome.waiter.promise
      if (settled !== null && typeof settled === 'object' && settled.aborted === true) {
        return handleForegroundAbort({
          caller,
          treeId: outcome.treeId,
          delegationId: outcome.delegationId,
          executionId: outcome.executionId,
        })
      }
      return foregroundReceipt(settled)
    }
    return outcome.receipt
  }

  async function settleDirectOutcome({ current, foreground, key, treeId, waiterToken, waiter, pumpContext }) {
    const directOutcome = pumpContext?.directOutcome
    if (directOutcome?.kind === 'failed') {
      if (foreground) dropWaiter(waiterToken)
      return { kind: 'receipt', receipt: directOutcome.receipt }
    }
    if (directOutcome?.kind === 'verification') {
      if (foreground) dropWaiter(waiterToken)
      return { kind: 'receipt', receipt: directOutcome.receipt }
    }
    if (current.status === STATUS.STARTING || current.status === STATUS.RUNNING) {
      if (foreground) return { kind: 'await', waiter, delegationId: current.delegationId, treeId: current.treeId, executionId: current.execution.id }
      return { kind: 'receipt', receipt: receiptFromRecord(current) }
    }
    if (current.status === STATUS.FAILED) {
      if (foreground) dropWaiter(waiterToken)
      return { kind: 'receipt', receipt: failureReceiptFromRecord(current, { background: !foreground }) }
    }
    if (current.status === STATUS.WAITING_DEPENDENCY) {
      if (foreground) {
        dropWaiter(waiterToken)
        const converted = await convertForeground(current, key, 'waiting-dependency')
        return { kind: 'receipt', receipt: queuedReceipt(converted, { converted: true, queueReason: 'waiting-dependency' }) }
      }
      return { kind: 'receipt', receipt: queuedReceipt(current, { queueReason: 'waiting-dependency' }) }
    }
    if (current.status === STATUS.WAITING_CAPACITY) {
      if (foreground) {
        dropWaiter(waiterToken)
        const converted = await convertForeground(current, key, 'waiting-capacity')
        return { kind: 'receipt', receipt: queuedReceipt(converted, { converted: true, queueReason: 'waiting-capacity' }) }
      }
      return { kind: 'receipt', receipt: queuedReceipt(current, { queueReason: 'waiting-capacity' }) }
    }
    if (current.status === STATUS.FROZEN) {
      if (foreground) {
        dropWaiter(waiterToken)
        const converted = await convertForeground(current, key, 'frozen')
        return { kind: 'receipt', receipt: queuedReceipt(converted, { converted: true, queueReason: 'frozen' }) }
      }
      return { kind: 'receipt', receipt: queuedReceipt(current, { queueReason: 'frozen' }) }
    }
    if (foreground) dropWaiter(waiterToken)
    return { kind: 'receipt', receipt: receiptFromRecord(current) }
  }

  async function convertForeground(record, key, reason) {
    const at = now()
    const next = structuredClone(record)
    next.request = {
      ...next.request,
      runInBackground: true,
      foregroundConverted: { at, reason },
    }
    appendEvidence(next, {
      kind: 'foreground-converted',
      at,
      reason: `foreground-converted-${reason}`,
      callerScope: 'lite',
      ref: reason,
    })
    next.updatedAt = at
    try {
      await persistRecord(key, next)
    } catch (error) {
      log('warn', `subagent-lite: could not record the foreground conversion of ${record.delegationId}`, error)
    }
    return next
  }

  // ---- failure recording --------------------------------------------------

  async function recordRejection({ key, delegationId, starting, code, message, foreground = false }) {
    const failedAt = now()
    const diagnostic = sanitizeText(message, LIMITS.RESULT_DIAGNOSTIC_MAX)
    const transitioned = applyTransition(starting, {
      to: STATUS.FAILED,
      at: failedAt,
      reason: 'role-recheck-failed',
      callerScope: 'lite',
      evidence: { kind: 'role-recheck-failed', ref: code },
    })
    const failed = transitioned.record
    failed.execution = { ...failed.execution, endedAt: failedAt }
    failed.waitReason = null
    failed.frozen = null
    failed.delivery = { state: 'failed', messageId: null, updatedAt: failedAt, code, detail: diagnostic }
    failed.resumeQueue = []
    failed.resumeBaseStatus = null
    failed.resumeBaseDelivery = null
    failed.result = {
      ...failed.result,
      version: failed.result.version + 1,
      outcome: 'failure',
      stopReason: code,
      summary: null,
      diagnostic,
      returnedAt: failedAt,
      notification: 'none',
      notifiedAt: null,
      evidenceId: transitioned.evidenceId,
    }
    failed.task = { ...failed.task, text: null }
    try {
      await store.write(TABLES.delegations, key, failed)
    } catch (writeError) {
      log('warn', `subagent-lite: could not record the role recheck rejection for ${delegationId}`, writeError)
    }
    return {
      delegation_id: delegationId,
      status: STATUS.FAILED,
      role: failed.role.name,
      lifetime: failed.lifetime,
      background: !foreground,
      next_actor: nextActorOf(STATUS.FAILED),
      error_code: code,
      error: diagnostic,
      message: `Delegation ${delegationId} was not started (${code}). ${diagnostic}`,
    }
  }

  async function recordStartFailure({ key, delegationId, starting, error, notify = false, foreground = false, caller, treeId }) {
    const failedAt = now()
    const diagnostic = sanitizeText(describeError(error), LIMITS.RESULT_DIAGNOSTIC_MAX)
    const transitioned = applyTransition(starting, {
      to: STATUS.FAILED,
      at: failedAt,
      reason: 'start-failed',
      callerScope: 'lite',
      evidence: { kind: 'start-failed', ref: errorCodeOf(error) },
    })
    const failed = transitioned.record
    failed.execution = { ...failed.execution, endedAt: failedAt, reservedChildId: null, priorRunId: null, intentAt: null }
    failed.waitReason = null
    failed.frozen = null
    failed.delivery = { state: 'failed', messageId: null, updatedAt: failedAt, code: errorCodeOf(error) ?? 'START_FAILED', detail: diagnostic }
    failed.result = {
      ...failed.result,
      version: failed.result.version + 1,
      outcome: 'failure',
      stopReason: 'error',
      summary: null,
      diagnostic,
      returnedAt: failedAt,
      notification: notify ? 'pending-delivery' : 'none',
      notifiedAt: null,
      evidenceId: transitioned.evidenceId,
    }
    failed.task = { ...failed.task, text: null }
    try {
      await store.write(TABLES.delegations, key, failed)
    } catch (writeError) {
      log('warn', `subagent-lite: could not record the start failure for ${delegationId}`, writeError)
    }
    const code = errorCodeOf(error) ?? 'START_FAILED'
    let delivered = failed
    if (notify && caller !== undefined) {
      delivered = await deliverNotification(failed, key, caller)
    }
    return {
      record: delivered,
      receipt: {
        delegation_id: delegationId,
        status: STATUS.FAILED,
        role: failed.role.name,
        lifetime: failed.lifetime,
        background: !foreground,
        next_actor: nextActorOf(STATUS.FAILED),
        error_code: code,
        error: diagnostic,
        message: `Delegation ${delegationId} failed to start (${code}); nothing is running. ${diagnostic} Fix the host cause and submit a new delegation.`,
      },
    }
  }

  /**
   * A child was created but its native task claim was not confirmed. Block the
   * execution's business tools (the host gate already does), record the native
   * error code/diagnostic, safely request the idle execution to stop, and
   * report once (receipt, or one notification when no caller is waiting).
   */
  async function recordTaskClaimFailure({ key, delegationId, starting, activation, nativeStart, taskClaim, notify = false, foreground = false, caller }) {
    const failedAt = now()
    const code = typeof taskClaim?.code === 'string' && taskClaim.code !== '' ? taskClaim.code : 'TASK_CLAIM_FAILED'
    const detail = sanitizeText(taskClaim?.detail ?? 'the native task claim was not confirmed', LIMITS.RESULT_DIAGNOSTIC_MAX)
    const claimUncertain = taskClaim?.uncertain === true
    try {
      if (activation?.result !== undefined && activation?.result !== null) Promise.resolve(activation.result).catch(() => {})
    } catch {
      // The activation result is not needed after a claim failure.
    }
    const transitioned = applyTransition(starting, {
      to: STATUS.FAILED,
      at: failedAt,
      reason: 'task-claim-failed',
      callerScope: 'lite',
      evidence: { kind: 'task-claim-failed', ref: code },
    })
    let failed = transitioned.record
    failed.member = { name: activation.name ?? starting.member.name ?? null }
    failed.childSessionId = activation.childId ?? starting.childSessionId ?? null
    failed.execution = {
      ...failed.execution,
      nativeRunId: nativeStart?.runId ?? failed.execution.nativeRunId ?? null,
      startedAt: failedAt,
      endedAt: failedAt,
      history: [
        ...(failed.execution.history ?? []),
        {
          executionId: failed.execution.id,
          attempt: failed.execution.attempt,
          nativeRunId: nativeStart?.runId ?? failed.execution.nativeRunId ?? null,
          startedAt: failedAt,
          endedAt: failedAt,
          outcome: 'failure',
          stopReason: code,
          resultVersion: failed.result.version + 1,
        },
      ],
    }
    failed.waitReason = null
    failed.frozen = null
    failed.delivery = { state: 'received', messageId: activation.messageId ?? null, updatedAt: failedAt }
    failed.result = {
      ...failed.result,
      version: failed.result.version + 1,
      outcome: 'failure',
      stopReason: code,
      failureKind: 'task-claim-failed',
      summary: null,
      diagnostic: detail,
      returnedAt: failedAt,
      notification: notify ? 'pending-delivery' : 'none',
      notifiedAt: null,
      evidenceId: transitioned.evidenceId,
    }
    failed.taskClaim = {
      state: claimUncertain ? 'unverified' : 'failed',
      delivery: claimUncertain ? 'unknown' : 'failed',
      at: failedAt,
      code,
      detail,
      ...(claimUncertain ? { uncertain: true } : {}),
      ...(taskClaim?.observed === undefined || taskClaim?.observed === null ? {} : { observed: { ...taskClaim.observed } }),
    }
    failed.task = { ...failed.task, text: null }
    let stopRequested = false
    let stopError = null
    try {
      if (activation.childId !== null && activation.childId !== undefined) {
        host.interrupt(caller, activation.childId)
        stopRequested = true
        failed.taskClaim.stopRequestedAt = failedAt
      }
    } catch (error) {
      stopError = sanitizeText(describeError(error), LIMITS.RESULT_DIAGNOSTIC_MAX)
      failed.taskClaim.stopError = stopError
      log('warn', `subagent-lite: could not request the idle execution ${activation.childId} to stop after its task claim failed`, error)
    }
    failed.updatedAt = failedAt
    try {
      await store.write(TABLES.delegations, key, failed)
    } catch (error) {
      log('warn', `subagent-lite: could not record the task claim failure for ${delegationId}`, error)
    }
    if (claimUncertain && failed.childSessionId !== null && failed.childSessionId !== undefined) {
      // The native claim write outcome is unknown, so the child may actually
      // own the bound task. Do not retry the claim; run the safe return path,
      // which re-reads the board and only releases provable ownership.
      const failedRunId = failed.execution.nativeRunId
        ?? latestMemberRun(failed.childSessionId)?.runId
        ?? null
      const reconciled = await runReconciliation({
        treeId: failed.treeId,
        caller,
        memberSessionId: failed.childSessionId,
        memberName: failed.member.name,
        failedRunId,
        executionId: failed.execution.id,
        failureKind: 'task-claim-unverified',
        stopReason: code,
        source: 'lite',
        record: failed,
        notify: false,
      })
      if (reconciled !== undefined && reconciled !== null && reconciled.record !== undefined && reconciled.record !== null) {
        failed = reconciled.record
        const unresolved = (failed.taskReturns ?? []).some(item => item.outcome === 'unverified')
        if (failed.taskClaim !== undefined && failed.taskClaim !== null) {
          failed.taskClaim.returnPending = unresolved
        }
        try {
          await store.write(TABLES.delegations, key, failed)
        } catch (error) {
          log('warn', `subagent-lite: could not record the uncertain-claim return attempt for ${delegationId}`, error)
        }
      }
    }
    let delivered = failed
    if (notify && caller !== undefined && delivered.result.notification === 'pending-delivery') {
      delivered = await deliverNotification(failed, key, caller)
    }
    const message = `Delegation ${delegationId} could not start business work: the native team task claim was not confirmed (${code}). No business tool was allowed; the execution was ended safely. ${detail}${claimUncertain ? ' The claim write outcome was unknown, so the task return path re-read the board instead of retrying the claim.' : ''}${stopError !== null ? ` The stop request also failed: ${stopError}` : ''}`
    return {
      record: delivered,
      receipt: {
        delegation_id: delegationId,
        status: STATUS.FAILED,
        role: failed.role.name,
        lifetime: failed.lifetime,
        background: !foreground,
        next_actor: nextActorOf(STATUS.FAILED),
        ...taskFieldsOf(failed),
        member_name: failed.member.name ?? undefined,
        child_session_id: failed.childSessionId ?? undefined,
        execution_id: failed.execution.id ?? undefined,
        error_code: code,
        error: detail,
        task_claim: taskClaimView(failed),
        ...(taskReturnsView(failed).length > 0 ? { task_returns: taskReturnsView(failed) } : {}),
        message,
      },
    }
  }

  /**
   * A start or continuation host call failed with an error that does NOT prove
   * the request was rejected before dispatch. The child may exist (the
   * reserved id is the child's real id on DUPLICATE_CHILD) or the message may
   * already be in the inbox. Preserve the durable intent, record
   * needs-verification with a possibly-executed recovery block, and never
   * report or notify it as a terminal failure; the Lead verifies with native
   * facts and confirms with `resume {confirm:true}`.
   */
  async function recordDispatchUncertain({ key, delegationId, starting, error, executionId, kind, notify = false, foreground = false, caller }) {
    const at = now()
    const isResume = kind === 'resume'
    const code = errorCodeOf(error) ?? 'HOST_CALL_UNKNOWN'
    const diagnostic = sanitizeText(describeError(error), LIMITS.RESULT_DIAGNOSTIC_MAX)
    const transitioned = applyTransition(starting, {
      to: STATUS.NEEDS_VERIFICATION,
      at,
      reason: isResume ? 'resume-outcome-unknown' : 'start-outcome-unknown',
      callerScope: 'lite',
      evidence: { kind: isResume ? 'resume-outcome-unknown' : 'start-outcome-unknown', ref: code },
    }).record
    const next = {
      ...transitioned,
      waitReason: null,
      frozen: null,
      delivery: { ...starting.delivery, state: 'unknown', messageId: null, updatedAt: at, code, detail: diagnostic },
      updatedAt: at,
    }
    next.recovery = buildRecoveryBlock({
      category: 'possibly-executed',
      state: 'needs-verification',
      requires: 'item-verification',
      evidence: [
        { kind: 'dispatch-intent', detail: `the ${isResume ? 'continuation message' : 'creation'} intent was durably recorded before the host call`, ref: executionId },
        ...(isResume
          ? [{ kind: 'prior-run', detail: 'the target session run baseline captured before the send', ref: starting.execution.priorRunId ?? null }]
          : [{ kind: 'reserved-child', detail: 'the child may exist under the reserved child id', ref: starting.execution.reservedChildId ?? null }]),
        { kind: 'host-error', detail: `${code}: ${diagnostic}`, ref: code },
      ],
      verify: isResume
        ? 'The host call that continues this child failed ambiguously, so the message may already be in its inbox. Review the native session/run facts, then confirm individually with AgentControl resume {delegation_id, confirm:true}. Nothing was resent automatically.'
        : 'The host start call failed ambiguously, so a child may exist under the reserved child id. Review the native member/session facts, then confirm individually with AgentControl resume {delegation_id, confirm:true}. Nothing was recreated or resent automatically.',
      detail: `the ${isResume ? 'continuation' : 'start'} host call failed with an ambiguous error (${code})`,
    }, at)
    try {
      await store.write(TABLES.delegations, key, next)
    } catch (writeError) {
      log('warn', `subagent-lite: could not record the uncertain outcome for ${delegationId}`, writeError)
    }
    if (notify && caller !== undefined) {
      const text = boundText(
        `[subagent-lite] Delegation ${delegationId}: the host ${isResume ? 'continuation' : 'start'} call failed with an ambiguous error (${code}). Work may already be present, so it was NOT reported as a terminal failure and nothing was retried. Review the native facts with AgentControl status {delegation_id:"${delegationId}"}, then confirm with AgentControl resume {delegation_id:"${delegationId}", confirm:true}.`,
        LIMITS.NOTIFICATION_MAX,
      )
      try {
        await host.notifyLead(caller, text)
      } catch (notifyError) {
        log('warn', `subagent-lite: could not deliver the verification notice for ${delegationId}`, notifyError)
      }
    }
    return {
      record: next,
      receipt: {
        ...(isResume ? { action: 'resume' } : {}),
        ...(isResume ? { state: STATUS.NEEDS_VERIFICATION } : {}),
        delegation_id: delegationId,
        status: STATUS.NEEDS_VERIFICATION,
        role: next.role.name,
        lifetime: next.lifetime,
        background: !foreground,
        next_actor: 'lead',
        error_code: code,
        error: diagnostic,
        message: `Delegation ${delegationId}: the host ${isResume ? 'continuation' : 'start'} call failed with an ambiguous error (${code}), so the outcome needs verification. Review the native facts, then confirm with AgentControl resume {delegation_id:"${delegationId}", confirm:true}. Nothing was retried automatically. ${diagnostic}`,
      },
    }
  }

  async function recordResumeFailure({ record, starting, key, error, notify = false, caller, foreground = false }) {
    const failedAt = now()
    const failed = applyTransition(starting, {
      to: STATUS.FAILED,
      at: failedAt,
      reason: 'resume-failed',
      callerScope: 'lead',
      evidence: { kind: 'resume-failed', ref: errorCodeOf(error) },
    }).record
    failed.execution = { ...failed.execution, endedAt: failedAt }
    failed.waitReason = null
    failed.frozen = null
    failed.delivery = { state: 'failed', messageId: null, updatedAt: failedAt }
    failed.resumeQueue = []
    failed.resumeBaseStatus = null
    failed.resumeBaseDelivery = null
    const diagnostic = sanitizeText(describeError(error), LIMITS.RESULT_DIAGNOSTIC_MAX)
    failed.result = {
      ...failed.result,
      version: failed.result.version + 1,
      outcome: 'failure',
      stopReason: 'resume-failed',
      summary: null,
      diagnostic,
      returnedAt: failedAt,
      notification: notify ? 'pending-delivery' : 'none',
      notifiedAt: null,
      evidenceId: failed.evidence.at(-1)?.id ?? null,
    }
    failed.task = { ...failed.task, text: null }
    try {
      await store.write(TABLES.delegations, key, failed)
    } catch {
      // Storage unavailable; the start was not confirmed.
    }
    let delivered = failed
    if (notify && caller !== undefined) {
      delivered = await deliverNotification(failed, key, caller)
    }
    return {
      record: delivered,
      receipt: {
        action: 'resume',
        state: 'failed',
        delegation_id: record.delegationId,
        status: STATUS.FAILED,
        outcome: 'failure',
        result_version: failed.result.version,
        stop_reason: 'resume-failed',
        diagnostic,
        background: !foreground,
        next_actor: 'lead',
        role: record.role.name,
        lifetime: record.lifetime,
        message: `Delegation ${record.delegationId} could not be resumed (${errorCodeOf(error) ?? 'RESUME_FAILED'}): ${diagnostic}`,
      },
    }
  }

  // ---- Background result settlement --------------------------------------

  function notificationToken(record) {
    return `${record.treeId}|${record.delegationId}|${record.execution.id}|${record.result.version}`
  }

  async function deliverNotification(record, key, caller) {
    if (record.result.notification !== 'pending-delivery') return record
    if (caller === undefined || caller === null) return record
    const token = notificationToken(record)
    if (notified.has(token)) return record
    notified.add(token)
    let text
    try {
      text = buildNotification(record)
      await host.notifyLead(caller, text)
    } catch (error) {
      log('warn', `subagent-lite: could not deliver the result notification for ${record.delegationId}`, error)
      const failed = {
        ...record,
        result: { ...record.result, notification: 'failed', notifiedAt: now() },
        updatedAt: now(),
      }
      try {
        await store.write(TABLES.delegations, key, failed)
      } catch {
        // The delivery outcome stays whatever was persisted; no automatic retry.
      }
      return failed
    }
    const delivered = {
      ...record,
      result: { ...record.result, notification: 'received', notifiedAt: now() },
      updatedAt: now(),
    }
    try {
      await store.write(TABLES.delegations, key, delivered)
    } catch (error) {
      // The Lead already has the notice; never deliver it twice.
      log('warn', `subagent-lite: result notification for ${record.delegationId} was delivered but not acknowledged in storage`, error)
    }
    return delivered
  }

  function watchActivation({ treeId, key, delegationId, executionId, fallback, activation, caller }) {
    let settled = false
    const token = tokenOf(treeId, delegationId, executionId)
    watched.add(token)
    let resultPromise
    try {
      resultPromise = Promise.resolve(activation.result)
    } catch (error) {
      resultPromise = Promise.reject(error)
    }
    const settle = (outcome) => {
      if (settled) return
      settled = true
      if (disposed) {
        watched.delete(token)
        return
      }
      withTreeLock(treeId, () => settleExecution({ treeId, key, delegationId, executionId, fallback, caller, outcome }))
        .then((record) => {
          watched.delete(token)
          if (record !== null && record !== undefined) resolveWaiter(token, record)
          schedulePump(treeId)
        })
        .catch(error => log('error', `subagent-lite: settlement of ${delegationId} failed`, error))
    }
    resultPromise.then(
      result => settle({ ok: true, result }),
      error => settle({ ok: false, error }),
    )
  }

  function pickBase(stored, fallback) {
    if (stored === undefined || stored === null) return fallback
    if (stored.execution.id !== null && stored.execution.id !== undefined
      && fallback !== undefined && fallback !== null
      && stored.execution.id !== fallback.execution.id) {
      return stored
    }
    if (stored.result.version > 0) return stored
    if (stored.status === STATUS.RUNNING
      || stored.status === STATUS.STOPPING
      || stored.status === STATUS.WAITING_LEAD
      || stored.status === STATUS.PENDING_ACCEPTANCE || stored.status === STATUS.FAILED
      || stored.status === STATUS.ACCEPTED_RESULT || stored.status === STATUS.CLOSED
      || stored.status === STATUS.IN_RETENTION
      || stored.status === STATUS.NEEDS_VERIFICATION) {
      return stored
    }
    return fallback
  }

  async function settleExecution({ treeId, key, delegationId, executionId, fallback, caller, outcome }) {
    if (disposed) return null
    let stored
    try {
      stored = await store.read(TABLES.delegations, key)
    } catch (error) {
      log('warn', `subagent-lite: could not re-read ${delegationId} before recording its result`, error)
    }
    const base = pickBase(stored, fallback)
    if (executionId !== undefined && executionId !== null && base.execution.id !== executionId) return null
    const handoffForThisExecution = base.handoff !== null
      && base.handoff !== undefined
      && base.handoff.executionId === base.execution.id
    if (base.status === STATUS.WAITING_LEAD && handoffForThisExecution) {
      return finishHandoffExecution({ key, base, outcome })
    }
    if (base.result.version > 0
      && (base.status === STATUS.PENDING_ACCEPTANCE || base.status === STATUS.FAILED
        || base.status === STATUS.ACCEPTED_RESULT || base.status === STATUS.CLOSED
        || base.status === STATUS.IN_RETENTION || base.status === STATUS.RECLAIMED)) {
      return null
    }

    let stopReason
    let summary
    let diagnostic
    let succeeded
    const endToken = tokenOf(base.treeId, base.delegationId, base.execution.id)
    const endInfo = nativeEnds.get(endToken)
    nativeEnds.delete(endToken)
    const earlySnapshot = takeEndSnapshot(base.childSessionId, endInfo?.runId ?? base.execution.nativeRunId ?? null)
    if (outcome.ok) {
      const result = outcome.result ?? {}
      stopReason = typeof result.stopReason === 'string' && result.stopReason !== '' ? result.stopReason : 'error'
      summary = sanitizeText(textFromContentBlocks(result.output), LIMITS.RESULT_SUMMARY_MAX)
      diagnostic = sanitizeText(typeof result.diagnostic === 'string' ? result.diagnostic : '', LIMITS.RESULT_DIAGNOSTIC_MAX)
      succeeded = stopReason === 'completed'
    } else {
      const info = endInfo
      stopReason = info !== undefined && typeof info.stopReason === 'string' && info.stopReason !== ''
        ? info.stopReason
        : 'error'
      summary = info === undefined ? '' : sanitizeText(textFromContentBlocks(info.lastAssistantMessage), LIMITS.RESULT_SUMMARY_MAX)
      diagnostic = info !== undefined && typeof info.diagnostic === 'string'
        ? sanitizeText(info.diagnostic, LIMITS.RESULT_DIAGNOSTIC_MAX)
        : sanitizeText(describeError(outcome.error), LIMITS.RESULT_DIAGNOSTIC_MAX)
      succeeded = false
    }
    if (outcome.ok && endInfo !== undefined && stopReason === 'completed') {
      if (summary === '') summary = sanitizeText(textFromContentBlocks(endInfo.lastAssistantMessage), LIMITS.RESULT_SUMMARY_MAX)
    }

    const settledAt = now()
    const foreground = waiters.has(endToken)
    // A Watchdog-requested stop that ends as an abnormal stop is a confirmed
    // terminal failure (T05 task return); a Lead/user-requested stop is not.
    const watchdogStop = base.stop !== null && base.stop !== undefined
      && base.stop.executionId === base.execution.id
      && base.stop.requestedBy === 'watchdog'
    const failureKind = succeeded ? null : (watchdogStop ? 'watchdog-stop-confirmed' : terminalFailureKindOf(stopReason))
    const transitioned = applyTransition(base, {
      to: succeeded ? STATUS.PENDING_ACCEPTANCE : STATUS.FAILED,
      at: settledAt,
      reason: succeeded ? 'execution-completed' : 'execution-failed',
      callerScope: 'lite',
      evidence: { kind: 'result', ref: stopReason },
    })
    const next = transitioned.record
    const executionIdNow = next.execution.id
    next.execution = {
      ...next.execution,
      endedAt: settledAt,
      nativeRunId: next.execution.nativeRunId ?? (endInfo !== undefined ? endInfo.runId ?? null : null),
      history: [
        ...(next.execution.history ?? []),
        {
          executionId: executionIdNow,
          attempt: next.execution.attempt,
          nativeRunId: next.execution.nativeRunId ?? null,
          startedAt: next.execution.startedAt,
          endedAt: settledAt,
          outcome: succeeded ? 'success' : 'failure',
          stopReason,
          resultVersion: next.result.version + 1,
        },
      ],
    }
    // Keep the stop request that produced this outcome readable to the notice
    // and to `status` (a Watchdog stop is reported as such), but it is no
    // longer an active stop: the execution has ended.
    const stopForResult = next.stop === null || next.stop === undefined ? null : { ...next.stop }
    next.stop = null
    next.waitReason = null
    next.frozen = null
    next.result = {
      ...next.result,
      version: next.result.version + 1,
      outcome: succeeded ? 'success' : 'failure',
      stopReason,
      failureKind,
      summary: summary === '' ? null : summary,
      diagnostic: diagnostic === '' ? null : diagnostic,
      returnedAt: settledAt,
      notification: foreground ? 'received' : 'pending-delivery',
      notifiedAt: foreground ? settledAt : null,
      evidenceId: transitioned.evidenceId,
    }
    // T07: capture the retention baseline and the threshold effective when
    // THIS result was returned, so a later settings change is not retroactive.
    const settingsForRetention = await readSettings()
    const leadSteps = await readLeadStepCounter(base.treeId)
    next.retention = {
      resultReturnedAt: settledAt,
      baseLeadStep: leadSteps,
      minLeadSteps: retentionMinOf(settingsForRetention),
      acceptedAt: null,
      closedAt: null,
      reclaimedAt: null,
    }
    next.watchdog = emptyWatchdogBlock()
    next.lastStop = stopForResult
    next.task = { ...next.task, text: null }
    if (next.recovery !== undefined && next.recovery !== null
      && !['confirmed', 'restored', 'not-required'].includes(next.recovery.state)) {
      next.recovery = { ...next.recovery, state: 'confirmed', confirmedAt: settledAt, confirmedBy: 'system', disposition: 'settled' }
    }
    try {
      await store.write(TABLES.delegations, key, next)
    } catch (error) {
      log('error', `subagent-lite: could not persist the result for ${delegationId}; no notification was sent`, error)
      const blocked = applyTransition(base, {
        to: STATUS.NEEDS_VERIFICATION,
        at: now(),
        reason: 'result-write-failed',
        callerScope: 'lite',
        evidence: { kind: 'result-write-failed', ref: errorCodeOf(error) },
      }).record
      try {
        await store.write(TABLES.delegations, key, blocked)
      } catch {
        // Storage is unavailable; the next process re-reads the host facts.
      }
      return blocked
    }
    let settled = next
    if (succeeded && stopReason === 'completed') {
      // A normal end never completes or returns tasks: remind the Lead once
      // about anything still in progress for this member. Always replace the
      // reminder with the current scan (including an empty list) so a previous
      // execution's open tasks never leak into a later result.
      const board = await readBoardTasks(caller)
      if (board.available === true && board.enabled === true) {
        const open = board.tasks
          .filter(task => task.ownerId === settled.childSessionId && task.status === 'in_progress')
          .map(task => ({ taskId: task.id, revision: task.revision ?? null, status: task.status }))
        const previous = Array.isArray(settled.openTasks) ? settled.openTasks : []
        if (open.length > 0 || previous.length > 0) {
          const nextSettled = structuredClone(settled)
          nextSettled.openTasks = open
          nextSettled.updatedAt = now()
          if (open.length > 0) {
            appendEvidence(nextSettled, {
              kind: 'normal-end-open-tasks',
              at: now(),
              reason: 'normal-end-with-in-progress-tasks',
              callerScope: 'lite',
              ref: open.map(task => task.taskId).join(','),
            })
          }
          settled = nextSettled
          try {
            await store.write(TABLES.delegations, key, settled)
          } catch (error) {
            log('warn', `subagent-lite: could not record the open-task reminder for ${delegationId}`, error)
          }
        }
      }
    }
    if (!succeeded) {
      if (failureKind !== null && settled.childSessionId !== null && settled.childSessionId !== undefined) {
        const failedRunId = settled.execution.nativeRunId
          ?? endInfo?.runId
          ?? latestMemberRun(settled.childSessionId)?.runId
          ?? null
        const reconciled = await runReconciliation({
          treeId,
          caller,
          memberSessionId: settled.childSessionId,
          memberName: settled.member.name,
          failedRunId,
          executionId: executionIdNow,
          failureKind,
          stopReason,
          source: 'lite',
          record: settled,
          snapshot: earlySnapshot,
          notify: false,
        })
        if (!reconciled.deduped && reconciled.record !== settled && reconciled.record !== undefined && reconciled.record !== null) {
          settled = reconciled.record
          try {
            await store.write(TABLES.delegations, key, settled)
          } catch (error) {
            log('warn', `subagent-lite: could not record the task return details for ${delegationId}`, error)
          }
        }
      }
    }
    // The execution ended: its progress state and pending stop timers are done.
    progressStates.delete(endToken)
    if (settled.childSessionId !== null && settled.childSessionId !== undefined) {
      if (progressByChild.get(settled.childSessionId) === endToken) progressByChild.delete(settled.childSessionId)
    }
    for (const [token, timer] of [...escalationTimers.entries()]) {
      if (!token.startsWith(`${treeId}|${delegationId}|`)) continue
      escalationTimers.delete(token)
      try {
        timer.cancel?.()
      } catch {
        // A cancelled timer may already have fired.
      }
    }
    await maybeReclaim(treeId, await readLeadStepCounter(treeId), { locked: true })
    refreshWatchdogSoon()
    if (foreground) {
      const waiter = waiters.get(endToken)
      if (waiter !== undefined && waiter.resolved !== true) {
        // Resolve the tool call's waiter while the tree lock is still held so
        // a caller abort cannot slip between the result write and the
        // single foreground delivery.
        resolveWaiter(endToken, settled)
        return settled
      }
      // The caller aborted the foreground wait while the result was being
      // persisted (the waiter is already gone). The tool call can no longer
      // deliver the result, so deliver it once to the Lead as a background
      // notification instead of persisting an undelivered `received` state.
      const fallback = {
        ...settled,
        result: { ...settled.result, notification: 'pending-delivery', notifiedAt: null },
        updatedAt: now(),
      }
      try {
        await store.write(TABLES.delegations, key, fallback)
      } catch (error) {
        log('warn', `subagent-lite: could not persist the fallback notification state for ${delegationId}`, error)
      }
      return deliverNotification(fallback, key, caller)
    }
    return deliverNotification(settled, key, caller)
  }

  async function finishHandoffExecution({ key, base, outcome }) {
    if (base.execution.endedAt !== null && base.execution.endedAt !== undefined) return base
    if (base.handoff?.endedAt !== undefined && base.handoff.endedAt !== null) return base
    const endedAt = now()
    const next = structuredClone(base)
    const stopReason = outcome.ok
      ? (typeof outcome.result?.stopReason === 'string' && outcome.result.stopReason !== '' ? outcome.result.stopReason : 'completed')
      : 'error'
    next.execution = {
      ...next.execution,
      endedAt,
      history: [
        ...(next.execution.history ?? []),
        {
          executionId: next.execution.id,
          attempt: next.execution.attempt,
          nativeRunId: next.execution.nativeRunId ?? null,
          startedAt: next.execution.startedAt,
          endedAt,
          outcome: 'handoff',
          stopReason,
          resultVersion: next.result.version,
        },
      ],
    }
    next.handoff = { ...next.handoff, endedAt, endStopReason: stopReason }
    next.updatedAt = endedAt
    appendEvidence(next, {
      kind: 'execution-ended',
      at: endedAt,
      reason: 'handoff-execution-ended',
      callerScope: 'lite',
      ref: stopReason,
    })
    try {
      await store.write(TABLES.delegations, key, next)
    } catch (error) {
      log('warn', `subagent-lite: could not record the handoff execution end for ${base.delegationId}`, error)
    }
    const handoffToken = tokenOf(base.treeId, base.delegationId, base.execution.id)
    progressStates.delete(handoffToken)
    if (base.childSessionId !== null && progressByChild.get(base.childSessionId) === handoffToken) progressByChild.delete(base.childSessionId)
    refreshWatchdogSoon()
    return next
  }

  function buildNotification(record) {
    const success = record.result.outcome === 'success'
    const lines = []
    lines.push(`[subagent-lite] Delegation ${record.delegationId} ${success ? 'finished' : 'failed'} (${record.result.stopReason}).`)
    lines.push(`Role: ${record.role.name}; lifetime: ${record.lifetime}; member: ${record.member.name ?? 'unknown'}; child session: ${record.childSessionId ?? 'unknown'}; execution: ${record.execution.id ?? 'unknown'}.`)
    if (record.result.summary !== null) lines.push('Result:', record.result.summary)
    if (record.result.diagnostic !== null) lines.push('Diagnostic:', record.result.diagnostic)
    if (record.taskClaim?.state === 'failed' || record.taskClaim?.state === 'unverified') {
      const unverified = record.taskClaim.state === 'unverified'
      lines.push(unverified
        ? `Task claim outcome unverified (${record.taskClaim.code ?? 'unknown'}): ${record.taskClaim.detail ?? 'the bound team task claim write was not confirmed'}. No business tool was allowed for this execution and it was ended safely; the claim was not retried, and the task return path re-read the board.`
        : `Task claim not confirmed (${record.taskClaim.code ?? 'unknown'}): ${record.taskClaim.detail ?? 'the bound team task could not be claimed'}. No business tool was allowed for this execution and it was ended safely.`)
    }
    const taskReturns = Array.isArray(record.taskReturns) ? record.taskReturns : []
    if (taskReturns.length > 0) {
      lines.push('Task return attempt for the failed member (itemized; nothing was rerun or rolled back, and no native inbox was cleared):')
      for (const item of taskReturns.slice(-20)) {
        lines.push(`- ${item.taskId}: ${item.outcome}${item.reason ? ` - ${item.reason}` : ''}`)
      }
    }
    if (Array.isArray(record.openTasks) && record.openTasks.length > 0) {
      lines.push(`Still in progress and owned by this member after its normal end (not auto-completed and not returned): ${record.openTasks.map(task => `${task.taskId}@r${task.revision ?? '?'}`).join(', ')}.`)
    }
    if ((record.lastStop ?? record.stop) !== null && (record.lastStop ?? record.stop) !== undefined
      && (record.lastStop ?? record.stop).requestedBy === 'watchdog') {
      lines.push('The Watchdog requested this stop after the alert and the required rechecks; it is not end evidence by itself, and the recorded outcome is the real one.')
    }
    lines.push(success
      ? `Review the result with AgentControl {"action":"result","delegation_id":"${record.delegationId}"}; acceptance is still required, and the delegation leaves the active view only after both acceptance and the minimum Lead-step retention.`
      : `Investigate with AgentControl {"action":"result","delegation_id":"${record.delegationId}"}; nothing is retried automatically. A temporary failure with no successful result can be closed with AgentControl close after review.`)
    return boundText(lines.join('\n'), LIMITS.NOTIFICATION_MAX)
  }

  // ---- T05: task claim outcomes, normal-end reminders, failure returns ----

  function latestMemberRun(memberSessionId) {
    return memberRunStarts.get(memberSessionId) ?? null
  }

  function rememberEndSnapshot(childSessionId, runId, snapshot) {
    if (snapshot === undefined || snapshot === null) return
    if (typeof childSessionId !== 'string' || typeof runId !== 'string') return
    endSnapshots.set(`${childSessionId}|${runId}`, snapshot)
    while (endSnapshots.size > 200) {
      const oldest = endSnapshots.keys().next().value
      endSnapshots.delete(oldest)
    }
  }

  function takeEndSnapshot(childSessionId, runId) {
    if (typeof childSessionId !== 'string' || typeof runId !== 'string') return undefined
    const key = `${childSessionId}|${runId}`
    const snapshot = endSnapshots.get(key)
    endSnapshots.delete(key)
    return snapshot
  }

  function newerRunExists(memberSessionId, failedRunId) {
    if (typeof failedRunId !== 'string' || failedRunId === '') return false
    const latest = memberRunStarts.get(memberSessionId)
    return latest !== undefined && latest.runId !== failedRunId
  }

  function rememberMemberRun(info) {
    if (info === null || typeof info !== 'object' || typeof info.id !== 'string' || typeof info.runId !== 'string') return
    memberRunStarts.set(info.id, { runId: info.runId, order: ++runSeq })
    while (memberRunStarts.size > 500) {
      const oldest = memberRunStarts.keys().next().value
      memberRunStarts.delete(oldest)
    }
  }

  async function readBoardTasks(caller) {
    try {
      if (typeof host.listBoardTasks !== 'function') return { available: false, enabled: false, reason: 'TEAMS_UNAVAILABLE', tasks: [] }
      const board = await host.listBoardTasks(caller)
      if (board === undefined || board === null) return { available: false, enabled: false, reason: 'TEAMS_UNAVAILABLE', tasks: [] }
      return { ...board, tasks: Array.isArray(board.tasks) ? board.tasks : [] }
    } catch (error) {
      return { available: false, enabled: false, reason: errorCodeOf(error) ?? 'TASK_LIST_FAILED', tasks: [] }
    }
  }

  function returnReason(text) {
    return boundText(sanitizeText(text ?? '', TASK_RETURN_REASON_MAX), TASK_RETURN_REASON_MAX)
  }

  function taskReturnItem({ taskId, revision, outcome, reason, at, evidence, ...extra }) {
    return {
      taskId,
      revision: revision ?? null,
      outcome,
      reason: returnReason(reason),
      at: at ?? now(),
      evidence: evidence ?? null,
      ...extra,
    }
  }

  function attachTaskReturns(record, items, at) {
    if (!Array.isArray(items) || items.length === 0) return record
    const next = structuredClone(record)
    for (const item of items) {
      const id = appendEvidence(next, {
        kind: 'task-return',
        at: item.at,
        reason: `task-return-${item.outcome}`,
        callerScope: 'lite',
        ref: item.taskId,
      })
      item.evidenceId = id
    }
    next.taskReturns = [...(next.taskReturns ?? []), ...items].slice(-TASK_RETURNS_KEEP)
    next.updatedAt = at
    return next
  }

  function reconciliationMessage(report) {
    const lines = []
    lines.push(`[subagent-lite] Terminal failure task return for member ${report.memberName ?? report.memberSessionId} (${report.stopReason}${report.source ? `, source ${report.source}` : ''}).`)
    lines.push(`Tree: ${report.treeId}; member session: ${report.memberSessionId}; failure kind: ${report.failureKind}.`)
    if (report.items.length === 0) {
      lines.push('No in-progress task owned by this member was found to return.')
    } else {
      lines.push('Task return attempt (itemized; nothing was rerun or rolled back, and no native inbox was cleared):')
      for (const item of report.items) {
        lines.push(`- ${item.taskId}: ${item.outcome}${item.reason !== null && item.reason !== undefined && item.reason !== '' ? ` - ${item.reason}` : ''}`)
      }
    }
    for (const notice of report.notices ?? []) lines.push(`Notice: ${notice}`)
    return boundText(lines.join('\n'), LIMITS.NOTIFICATION_MAX)
  }

  async function notifyReconciliation(report, caller) {
    if (caller === undefined || caller === null) return false
    try {
      await host.notifyLead(caller, reconciliationMessage(report))
      return true
    } catch (error) {
      log('warn', `subagent-lite: could not deliver the task return report for member ${report.memberSessionId}`, error)
      return false
    }
  }

  /**
   * Reconcile a confirmed terminal failure for one member (Lite-managed or
   * third-party). Must be called under the tree lock. Snapshots the in-progress
   * tasks owned by the failed member's session id, re-verifies tree, project,
   * owner, revision, subsequent execution and write authority per item, and
   * only releases tasks whose every condition is provable. Returns the report
   * and the record with itemized taskReturns appended.
   */
  async function runReconciliation({ treeId, caller, memberSessionId, memberName, failedRunId, executionId, failureKind, stopReason, source, record, snapshot = null, retryTag = null, notify = false }) {
    const tokens = []
    if (typeof retryTag === 'string' && retryTag !== '') {
      // An explicit retry (for example a claim-unknown return pending a
      // readable board) is a fresh attempt and is allowed past prior tokens.
      tokens.push(`retry|${retryTag}`)
    } else {
      if (typeof failedRunId === 'string' && failedRunId !== '') tokens.push(`run|${treeId}|${memberSessionId}|${failedRunId}`)
      if (typeof executionId === 'string' && executionId !== '') tokens.push(`exec|${treeId}|${memberSessionId}|${executionId}`)
      if (tokens.length === 0) tokens.push(`member|${treeId}|${memberSessionId}|${failureKind}|${stopReason}`)
    }
    if (tokens.some(token => reconciledTokens.has(token))) {
      return { deduped: true, report: null, record }
    }
    for (const token of tokens) rememberBoundedToken(reconciledTokens, token, RECONCILED_TOKEN_LIMIT)
    const at = now()
    const report = {
      treeId,
      memberSessionId,
      memberName: memberName ?? record?.member?.name ?? null,
      stopReason: stopReason ?? failureKind,
      failureKind,
      at,
      source: source ?? 'lite',
      items: [],
      notices: [],
    }
    const runIdForCheck = failedRunId ?? record?.execution?.nativeRunId ?? null
    const newer = newerRunExists(memberSessionId, runIdForCheck)
    const runUnknown = runIdForCheck === null
    const board = snapshot ?? await readBoardTasks(caller)
    if (board.available !== true || board.enabled !== true) {
      report.notices.push(`the native task board could not be listed (${board.reason ?? 'unavailable'})`)
    }
    const boardTasks = board.available === true && board.enabled === true ? board.tasks : []
    const candidates = boardTasks
      .filter(task => task.ownerId === memberSessionId && task.status === 'in_progress')
      .map(task => ({ taskId: task.id, revision: task.revision }))
    const boundTaskId = record?.task?.teamTaskId ?? null
    if (typeof boundTaskId === 'string' && boundTaskId !== '' && !candidates.some(candidate => candidate.taskId === boundTaskId)) {
      const bound = boardTasks.find(task => task.id === boundTaskId)
      candidates.push({
        taskId: boundTaskId,
        revision: bound === undefined ? (record?.task?.revision ?? null) : bound.revision,
        expected: true,
      })
    }
    // Project: the task board belongs to the current tree project. A Lite grant
    // proves the member's project; a third-party member proves it through its
    // live session cwd when available.
    let projectProblem = null
    let currentProject = null
    try {
      currentProject = await host.projectRoot(caller)
    } catch (error) {
      projectProblem = `the current project could not be resolved (${describeError(error)})`
    }
    if (projectProblem === null) {
      const authorizedProject = typeof record?.role?.projectRoot === 'string' && record.role.projectRoot !== ''
        ? record.role.projectRoot
        : null
      if (authorizedProject !== null) {
        if (authorizedProject !== currentProject) {
          projectProblem = `the tree runs in project ${JSON.stringify(currentProject)} but the member was authorized in ${JSON.stringify(authorizedProject)}`
        }
      } else {
        let profile
        try {
          profile = typeof host.memberProfile === 'function' ? host.memberProfile(memberSessionId) : undefined
        } catch {
          profile = undefined
        }
        if (profile?.live === true && typeof profile.cwd === 'string' && profile.cwd !== '') {
          if (profile.cwd !== currentProject) {
            projectProblem = `the member's session project ${JSON.stringify(profile.cwd)} differs from the tree project ${JSON.stringify(currentProject)}`
          }
        } else if (profile?.live !== true) {
          projectProblem = 'the member project could not be verified'
        } else {
          projectProblem = 'the member session project could not be verified'
        }
      }
    }
    if (projectProblem !== null) report.notices.push(projectProblem)

    if (runUnknown) {
      report.notices.push('the failed run could not be identified, so a newer execution cannot be ruled out; no task was returned')
      for (const candidate of candidates) {
        report.items.push(taskReturnItem({
          taskId: candidate.taskId,
          revision: candidate.revision,
          outcome: 'skipped',
          reason: 'the failed run could not be identified; a newer execution cannot be ruled out, so no task was returned',
          at: now(),
          evidence: `snapshot at ${at}: task ${candidate.taskId}@${candidate.revision ?? 'unknown'}; skipped (failed run unknown)`,
        }))
      }
    } else if (newer) {
      report.notices.push('a newer execution for this member started before reconciliation; old tasks are not returned')
      for (const candidate of candidates) {
        report.items.push(taskReturnItem({
          taskId: candidate.taskId,
          revision: candidate.revision,
          outcome: 'skipped',
          reason: 'a newer execution for this member started before reconciliation; old tasks are not returned',
          at: now(),
          evidence: `snapshot at ${at}: task ${candidate.taskId}@${candidate.revision ?? 'unknown'}; skipped (newer execution)`,
        }))
      }
    } else if (projectProblem !== null) {
      for (const candidate of candidates) {
        report.items.push(taskReturnItem({
          taskId: candidate.taskId,
          revision: candidate.revision,
          outcome: 'skipped',
          reason: `project check failed: ${projectProblem}; no task was returned`,
          at: now(),
          evidence: `snapshot at ${at}: task ${candidate.taskId}@${candidate.revision ?? 'unknown'}; skipped (project unverified)`,
        }))
      }
    } else {
      for (const candidate of candidates) {
        const itemAt = now()
        const baseEvidence = `snapshot at ${at}: task ${candidate.taskId}@${candidate.revision ?? 'unknown'}`
        if (newerRunExists(memberSessionId, runIdForCheck)) {
          report.items.push(taskReturnItem({
            taskId: candidate.taskId,
            revision: candidate.revision,
            outcome: 'skipped',
            reason: 'a newer execution for this member started during reconciliation; old tasks are not returned',
            at: itemAt,
            evidence: `${baseEvidence}; skipped (newer execution)`,
          }))
          continue
        }
        let facts
        try {
          facts = await host.taskFacts(caller, candidate.taskId)
        } catch (error) {
          facts = { available: false, enabled: false, reason: errorCodeOf(error) ?? 'TASK_LOOKUP_FAILED' }
        }
        if (facts === undefined || facts === null || facts.available !== true || facts.enabled !== true) {
          report.items.push(taskReturnItem({
            taskId: candidate.taskId,
            revision: candidate.revision,
            outcome: 'unverified',
            reason: `the task could not be verified (${facts?.reason ?? 'unavailable'}); nothing was written`,
            at: itemAt,
            evidence: `${baseEvidence}; verification unavailable (${facts?.reason ?? 'unavailable'})`,
          }))
          continue
        }
        const task = facts.task
        if (task === undefined || task === null) {
          report.items.push(taskReturnItem({
            taskId: candidate.taskId,
            revision: candidate.revision,
            outcome: 'conflict',
            reason: 'the task was not found on the native board during verification; nothing was written',
            at: itemAt,
            evidence: `${baseEvidence}; task not found`,
          }))
          continue
        }
        if (task.status === 'completed') {
          report.items.push(taskReturnItem({
            taskId: candidate.taskId,
            revision: task.revision ?? candidate.revision,
            outcome: 'completed',
            reason: `task is completed at revision ${task.revision}; nothing was written`,
            at: itemAt,
            evidence: `${baseEvidence}; observed completed at revision ${task.revision}`,
            observedStatus: 'completed',
          }))
          continue
        }
        if (task.status === 'deleted') {
          report.items.push(taskReturnItem({
            taskId: candidate.taskId,
            revision: task.revision ?? candidate.revision,
            outcome: 'conflict',
            reason: 'the task is deleted; nothing was written',
            at: itemAt,
            evidence: `${baseEvidence}; observed deleted at revision ${task.revision}`,
            observedStatus: 'deleted',
          }))
          continue
        }
        if (task.ownerId === undefined || task.ownerId === null) {
          if (task.status === 'pending') {
            report.items.push(taskReturnItem({
              taskId: candidate.taskId,
              revision: task.revision ?? candidate.revision,
              outcome: 'returned',
              reason: `task is already unowned pending at revision ${task.revision}; no write was needed (released concurrently or by another actor)`,
              at: itemAt,
              evidence: `${baseEvidence}; observed unowned pending at revision ${task.revision}`,
              observedStatus: 'pending',
            }))
          } else {
            report.items.push(taskReturnItem({
              taskId: candidate.taskId,
              revision: task.revision ?? candidate.revision,
              outcome: 'conflict',
              reason: `task is ${task.status} with no owner; only in_progress tasks owned by the failed member can be returned`,
              at: itemAt,
              evidence: `${baseEvidence}; observed ${task.status} unowned at revision ${task.revision}`,
              observedStatus: task.status,
            }))
          }
          continue
        }
        if (task.ownerId !== memberSessionId) {
          report.items.push(taskReturnItem({
            taskId: candidate.taskId,
            revision: task.revision ?? candidate.revision,
            outcome: 'reassigned',
            reason: `task is now owned by another member (session ${task.ownerId}); no force write`,
            at: itemAt,
            evidence: `${baseEvidence}; observed owner ${task.ownerId} at revision ${task.revision}`,
            observedOwnerId: task.ownerId,
            observedStatus: task.status,
          }))
          continue
        }
        if (task.status !== 'in_progress') {
          report.items.push(taskReturnItem({
            taskId: candidate.taskId,
            revision: task.revision ?? candidate.revision,
            outcome: 'skipped',
            reason: `task is ${task.status} while still listing the failed member as owner; only in_progress tasks can be released`,
            at: itemAt,
            evidence: `${baseEvidence}; observed ${task.status} owned by member at revision ${task.revision}`,
          }))
          continue
        }
        if (task.revision !== candidate.revision) {
          report.items.push(taskReturnItem({
            taskId: candidate.taskId,
            revision: candidate.revision,
            outcome: 'conflict',
            reason: `task revision changed from ${candidate.revision} to ${task.revision} before the return write; no force write`,
            at: itemAt,
            evidence: `${baseEvidence}; observed revision ${task.revision} still owned by member`,
            observedRevision: task.revision,
          }))
          continue
        }
        let release
        try {
          release = await host.releaseTask({
            caller,
            treeId,
            memberId: memberSessionId,
            taskId: task.id,
            expectedRevision: task.revision,
          })
        } catch (error) {
          release = { ok: false, code: errorCodeOf(error) ?? 'TASK_RETURN_FAILED', detail: describeError(error) }
        }
        if (release !== undefined && release !== null && release.ok === true) {
          report.items.push(taskReturnItem({
            taskId: candidate.taskId,
            revision: task.revision,
            outcome: 'returned',
            reason: `released to unowned pending at revision ${release.task?.revision ?? 'unknown'}`,
            at: now(),
            evidence: `${baseEvidence}; release expectedRevision=${task.revision} succeeded; observed ${release.task?.status ?? 'pending'} revision ${release.task?.revision ?? 'unknown'} owner ${release.task?.ownerId ?? 'none'}`,
            newRevision: release.task?.revision ?? null,
          }))
          continue
        }
        const code = release?.code ?? 'TASK_RETURN_FAILED'
        const detail = release?.detail ?? code
        let again
        try {
          again = await host.taskFacts(caller, task.id)
        } catch (error) {
          again = { available: false, enabled: false, reason: errorCodeOf(error) ?? 'TASK_LOOKUP_FAILED' }
        }
        if (again === undefined || again === null || again.available !== true || again.enabled !== true) {
          report.items.push(taskReturnItem({
            taskId: candidate.taskId,
            revision: task.revision,
            outcome: 'unverified',
            reason: `the release failed (${code}) and the task could not be re-read (${again?.reason ?? 'unavailable'}); the real state is unknown`,
            at: now(),
            evidence: `${baseEvidence}; release failed (${code}); re-read unavailable (${again?.reason ?? 'unavailable'})`,
            code,
          }))
          continue
        }
        const after = again.task
        if (after === undefined || after === null) {
          report.items.push(taskReturnItem({
            taskId: candidate.taskId,
            revision: task.revision,
            outcome: 'conflict',
            reason: `the release failed (${code}) and the task is no longer on the board; no force write`,
            at: now(),
            evidence: `${baseEvidence}; release failed (${code}); re-read found no task`,
            code,
          }))
          continue
        }
        if (after.status === 'completed') {
          report.items.push(taskReturnItem({
            taskId: candidate.taskId,
            revision: after.revision ?? task.revision,
            outcome: 'completed',
            reason: `the release failed (${code}); re-read shows the task completed at revision ${after.revision}`,
            at: now(),
            evidence: `${baseEvidence}; release failed (${code}); observed completed at revision ${after.revision}`,
            code,
            observedStatus: 'completed',
          }))
          continue
        }
        if (after.status === 'deleted') {
          report.items.push(taskReturnItem({
            taskId: candidate.taskId,
            revision: after.revision ?? task.revision,
            outcome: 'conflict',
            reason: `the release failed (${code}); re-read shows the task deleted`,
            at: now(),
            evidence: `${baseEvidence}; release failed (${code}); observed deleted at revision ${after.revision}`,
            code,
            observedStatus: 'deleted',
          }))
          continue
        }
        if (after.ownerId !== memberSessionId) {
          if (after.ownerId === undefined || after.ownerId === null) {
            if (after.status === 'pending') {
              const unconfirmed = code === 'TEAM_TASK_PERSISTENCE_UNCONFIRMED'
              report.items.push(taskReturnItem({
                taskId: candidate.taskId,
                revision: task.revision,
                outcome: 'returned',
                reason: unconfirmed
                  ? `the release outcome was unknown (${code}); re-read shows the task unowned pending at revision ${after.revision}`
                  : `the release failed (${code}) but re-read shows the task already unowned pending at revision ${after.revision}`,
                at: now(),
                evidence: `${baseEvidence}; release failed (${code}); observed unowned pending at revision ${after.revision}${unconfirmed ? ' (persistence unconfirmed)' : ''}`,
                code,
                ...(unconfirmed ? { unconfirmed: true } : {}),
                observedStatus: 'pending',
                newRevision: after.revision ?? null,
              }))
            } else {
              report.items.push(taskReturnItem({
                taskId: candidate.taskId,
                revision: task.revision,
                outcome: 'conflict',
                reason: `the release failed (${code}); re-read shows the task ${after.status} with no owner`,
                at: now(),
                evidence: `${baseEvidence}; release failed (${code}); observed ${after.status} unowned at revision ${after.revision}`,
                code,
                observedStatus: after.status,
              }))
            }
          } else {
            report.items.push(taskReturnItem({
              taskId: candidate.taskId,
              revision: after.revision ?? task.revision,
              outcome: 'reassigned',
              reason: `the release failed (${code}); the task is now owned by another member (session ${after.ownerId})`,
              at: now(),
              evidence: `${baseEvidence}; release failed (${code}); observed owner ${after.ownerId} at revision ${after.revision}`,
              code,
              observedOwnerId: after.ownerId,
            }))
          }
          continue
        }
        if (after.revision !== task.revision) {
          report.items.push(taskReturnItem({
            taskId: candidate.taskId,
            revision: task.revision,
            outcome: 'conflict',
            reason: `the release failed (${code}) and the task revision changed from ${task.revision} to ${after.revision}; no force write`,
            at: now(),
            evidence: `${baseEvidence}; release failed (${code}); observed revision ${after.revision} still owned by member`,
            code,
            observedRevision: after.revision,
          }))
          continue
        }
        if (code === 'TEAM_TASK_PERSISTENCE_UNCONFIRMED') {
          report.items.push(taskReturnItem({
            taskId: candidate.taskId,
            revision: task.revision,
            outcome: 'unverified',
            reason: `the release outcome is unknown (${code}); re-read still shows the task in_progress owned by the failed member at revision ${after.revision}; no retry`,
            at: now(),
            evidence: `${baseEvidence}; release outcome unknown (${code}); re-read still in_progress owned by member at revision ${after.revision}`,
            code,
          }))
          continue
        }
        if (code === 'TEAM_TASK_UNAUTHORIZED' || code === 'TEAM_LEAD_REQUIRED' || code === 'TASK_RETURN_UNAVAILABLE') {
          report.items.push(taskReturnItem({
            taskId: candidate.taskId,
            revision: task.revision,
            outcome: 'skipped',
            reason: `the return write was not permitted (${code}); no force write`,
            at: now(),
            evidence: `${baseEvidence}; release rejected (${code}); task still in_progress owned by member at revision ${after.revision}`,
            code,
          }))
          continue
        }
        report.items.push(taskReturnItem({
          taskId: candidate.taskId,
          revision: task.revision,
          outcome: 'unverified',
          reason: `the return write failed (${code}: ${detail}) and the task is still in_progress owned by the failed member; no retry`,
          at: now(),
          evidence: `${baseEvidence}; release failed (${code}); task still in_progress owned by member at revision ${after.revision}`,
          code,
        }))
      }
    }
    let updatedRecord = record
    if (record !== undefined && record !== null) updatedRecord = attachTaskReturns(record, report.items, at)
    if (notify && (report.items.length > 0 || report.notices.length > 0)) await notifyReconciliation(report, caller)
    return { deduped: false, report, record: updatedRecord }
  }

  // ---- AgentControl -------------------------------------------------------

  async function control(input, caller, exec) {
    if (!IMPLEMENTED_CONTROL_ACTIONS.includes(input.action)) {
      throw new LiteError('ACTION_NOT_SUPPORTED', `AgentControl action ${JSON.stringify(input.action)} is not available in this build; a later ticket implements it. Nothing was changed.`)
    }
    if (input.action === 'roles') return listRoles(caller)
    if (input.action === 'status') return delegationStatus(caller, input.delegationId)
    if (input.action === 'result') return delegationResult(caller, input.delegationId)
    // Read-only actions stay available while the plugin is stopping; anything
    // that could create, resume, restore or stop work is refused.
    assertAccepting(`${input.action} delegations`)
    if (input.action === 'handoff') return handoff(input, caller, exec)
    if (input.action === 'resume') return resume(input, caller)
    if (input.action === 'cancel') return cancel(input, caller)
    if (input.action === 'stop') return stop(input, caller)
    if (input.action === 'accept') return accept(input, caller)
    return closeDelegation(input, caller)
  }

  async function loadRecord(treeId, delegationId, action) {
    if (delegationId === undefined || delegationId === null || delegationId === '') {
      throw new LiteError('INVALID_ARGUMENT', `${action} requires delegation_id, for example {"action":"${action}","delegation_id":"d-1"}.`)
    }
    let record
    try {
      record = await store.read(TABLES.delegations, delegationKey(treeId, delegationId))
    } catch (error) {
      throw new LiteError('STORAGE_READ_FAILED', `Could not read delegation ${delegationId} (${describeError(error)}).`)
    }
    if (record === undefined) {
      if (await findOtherTree(treeId, delegationId)) {
        throw new LiteError('CROSS_TREE_DENIED', `Delegation ${delegationId} belongs to another agent tree. Delegations are visible only inside the tree where they were accepted; nothing was changed.`)
      }
      throw new LiteError('DELEGATION_NOT_FOUND', `No delegation ${delegationId} exists in this agent tree.`)
    }
    return record
  }

  // ---- T03/T04 lifecycle actions -----------------------------------------

  async function handoff(input, caller, exec) {
    if (caller === undefined || caller === null) {
      throw new LiteError('CALLER_REQUIRED', 'AgentControl handoff requires a calling agent (exec.agent was undefined).')
    }
    if (caller.rootId === caller.id) {
      throw new LiteError('SUBAGENT_ONLY', 'Only a subagent may hand off its own current work; the Lead cannot hand work back to itself. Use AgentControl status/result to review delegations.')
    }
    if (exec === undefined || exec === null || typeof exec.concludeTurn !== 'function') {
      throw new LiteError('HANDOFF_UNAVAILABLE', 'Handoff needs the host tool context to end the current turn safely; nothing was changed.')
    }
    const treeId = caller.rootId
    let question = typeof input.question === 'string' ? input.question.trim() : ''
    if (question === '') {
      throw new LiteError('INVALID_ARGUMENT', 'handoff requires a non-empty question describing the decision the Lead must make. Nothing was changed.')
    }
    question = sanitizeText(question, LIMITS.HANDOFF_QUESTION_MAX)
    const childSessionId = caller.id
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch (error) {
      throw new LiteError('STORAGE_READ_FAILED', `Could not read Lite delegations for this handoff (${describeError(error)}). Nothing was changed.`)
    }
    const mine = all.filter(record => record.treeId === treeId && record.childSessionId === childSessionId)
    const current = mine.find(record => record.status === STATUS.RUNNING || record.status === STATUS.STARTING)
    if (current === undefined) {
      const one = mine.length === 1 ? mine[0] : undefined
      const detail = one === undefined
        ? 'this agent has no current managed delegation execution'
        : `delegation ${one.delegationId} is ${one.status}, not an active execution`
      throw new LiteError('HANDOFF_NOT_OWN_WORK', `Handoff is only allowed for the calling subagent's own current managed execution; ${detail}. Nothing was changed.`)
    }
    if (input.delegationId !== undefined && input.delegationId !== null && input.delegationId !== current.delegationId) {
      throw new LiteError('HANDOFF_NOT_OWN_WORK', `Handoff may only target the calling subagent's own current delegation ${current.delegationId}; refusing ${input.delegationId}. Nothing was changed.`)
    }
    if (input.executionId !== undefined && input.executionId !== null && input.executionId !== current.execution.id) {
      throw new LiteError('STALE_EXECUTION', `Execution ${input.executionId} is not the current execution of delegation ${current.delegationId} (current: ${current.execution.id}); this stale handoff is refused. Nothing was changed.`)
    }
    const key = delegationKey(treeId, current.delegationId)
    const executionId = current.execution.id
    return withTreeLock(treeId, async () => {
      const record = await loadRecord(treeId, current.delegationId, 'handoff')
      if (record.status !== STATUS.RUNNING && record.status !== STATUS.STARTING) {
        throw new LiteError('HANDOFF_NOT_OWN_WORK', `Delegation ${record.delegationId} is ${record.status}; it has no live execution to hand back. Nothing was changed.`)
      }
      if (record.execution.id !== executionId) {
        throw new LiteError('HANDOFF_NOT_OWN_WORK', `Delegation ${record.delegationId} has moved to a newer execution ${record.execution.id}; this stale handoff is refused.`)
      }
      const at = now()
      const transitioned = applyTransition(record, {
        to: STATUS.WAITING_LEAD,
        at,
        reason: 'handoff-requested',
        callerScope: 'subagent',
        evidence: { kind: 'handoff', ref: executionId },
      })
      const next = transitioned.record
      next.handoff = {
        question,
        at,
        executionId,
        notification: 'none',
        notifiedAt: null,
        answeredAt: null,
      }
      next.waitReason = { kind: 'lead-decision', since: at }
      next.updatedAt = at
      try {
        await store.write(TABLES.delegations, key, next)
      } catch (error) {
        throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the handoff before ending the execution (${describeError(error)}). The execution was not ended; try again.`, { cause: error })
      }
      exec.concludeTurn()
      const waitingForeground = waiters.has(tokenOf(treeId, record.delegationId, executionId))
      if (!waitingForeground) {
        const noticeToken = `handoff|${treeId}|${record.delegationId}|${executionId}`
        if (!handoffNotified.has(noticeToken)) {
          handoffNotified.add(noticeToken)
          const text = buildHandoffNotice(next)
          try {
            await host.notifyLead(caller, text)
            const delivered = {
              ...next,
              handoff: { ...next.handoff, notification: 'received', notifiedAt: now() },
              updatedAt: now(),
            }
            next.handoff = delivered.handoff
            await store.write(TABLES.delegations, key, delivered).catch(error => {
              log('warn', `subagent-lite: handoff notice for ${record.delegationId} was delivered but not acknowledged`, error)
            })
          } catch (error) {
            log('warn', `subagent-lite: could not deliver the handoff question for ${record.delegationId}`, error)
            next.handoff = { ...next.handoff, notification: 'failed', notifiedAt: now() }
            await store.write(TABLES.delegations, key, next).catch(() => {})
          }
        }
      } else {
        resolveWaiter(tokenOf(treeId, record.delegationId, executionId), next)
      }
      return handoffReceipt(next)
    })
  }

  function buildHandoffNotice(record) {
    const lines = [
      `[subagent-lite] Delegation ${record.delegationId} handed control back and needs a Lead decision (execution ${record.handoff.executionId}).`,
      `Role: ${record.role.name}; member: ${record.member.name ?? 'unknown'}; child session: ${record.childSessionId ?? 'unknown'}.`,
      'Question:',
      record.handoff.question,
      `Reply with AgentControl {"action":"resume","delegation_id":"${record.delegationId}","message":"..."}; the same session and delegation continue in a new execution. Handoff is not success or acceptance.`,
    ]
    return boundText(lines.join('\n'), LIMITS.NOTIFICATION_MAX)
  }

  /**
   * Lead-only explicit continuation of the same delegation and child session,
   * and the Lead's explicit confirmation for a frozen delegation.
   */
  async function resume(input, caller) {
    assertLead(caller, 'resume delegations')
    const treeId = caller.rootId
    callersByTree.set(treeId, caller)
    return withTreeLock(treeId, async () => {
      if (!startupReconciled) await reconcileStartup()
      if (!startupReconciled) {
        const error = startupReconcileError
        throw new LiteError('RECOVERY_UNRESOLVED', `Restart reconciliation of saved delegations has not completed (${error?.code ?? 'RECOVERY_PENDING'}: ${error?.detail ?? 'reconciliation has not run yet'}). Nothing was confirmed, started or resent. Make storage readable and retry (AgentControl status retries reconciliation).`)
      }
      if (Array.isArray(input.delegationIds) && input.delegationIds.length > 0) {
        return confirmRecoveryBatch({ caller, treeId, ids: input.delegationIds })
      }
      const record = await loadRecord(treeId, input.delegationId, 'resume')
      const key = delegationKey(treeId, record.delegationId)
      const message = typeof input.message === 'string'
        ? input.message.trim()
        : (typeof input.question === 'string' ? input.question.trim() : '')
      if (record.recovery !== undefined && record.recovery !== null
        && record.recovery.state === 'confirmed'
        && record.recovery.disposition === 'native-facts-unavailable'
        && record.status === STATUS.NEEDS_VERIFICATION
        && input.confirm === true) {
        // The Lead retries the item verification once the native catalog is readable.
        return confirmPossiblyExecuted({ caller, record, key, treeId, confirm: true })
      }
      if (isRecoveryGated(record)) {
        if (record.recovery.category === 'unstarted') {
          return confirmUnstarted({ caller, record, key, treeId, message })
        }
        return confirmPossiblyExecuted({ caller, record, key, treeId, confirm: input.confirm === true })
      }
      if (record.status === STATUS.FROZEN) {
        return confirmFrozen({ caller, record, key, treeId, message })
      }
      if (record.status === STATUS.WAITING_DEPENDENCY && record.childSessionId !== null && record.childSessionId !== undefined) {
        // A queued resume that is waiting for its bound task dependencies: a
        // further Lead message stays queued behind it without using capacity.
        return appendResumeMessage(record, key, message)
      }
      assertResumable(record)
      if (isExecutionActive(record)) {
        return enqueueResumeBehindExecution(record, key, message)
      }
      if ((record.resumeQueue ?? []).length > 0) {
        const receipt = await enqueueResumeRequest(record, key, message, { reason: record.status === STATUS.WAITING_CAPACITY ? 'capacity' : 'queue' })
        const requestId = receipt.requestId
        delete receipt.requestId
        await pumpLocked(treeId, {})
        return resumeReceiptAfterPump(treeId, record.delegationId, requestId, receipt)
      }
      // Direct request: revalidate before queueing/starting so a stale or
      // unauthorized continuation fails with the actionable Lite error.
      const plan = await planContinuation({ caller, record, signal: undefined })
      const taskCheck = await checkTaskForDispatch(caller, record)
      if (taskCheck.ok !== true) {
        throw new LiteError(taskCheck.freeze.code ?? 'TASK_CHANGED', `Delegation ${record.delegationId} cannot be resumed because its bound team task or Teams board changed: ${taskCheck.freeze.detail ?? taskCheck.freeze.reason}. Nothing was started; resubmit or cancel the delegation.`)
      }
      const tree = (await readTree(treeId)) ?? createTreeRecord(treeId, now())
      if (readyQueueOf(tree).length > 0) {
        const receipt = await enqueueResumeRequest(record, key, message, { reason: 'capacity' })
        const requestId = receipt.requestId
        delete receipt.requestId
        const pumpContext = { direct: { delegationId: record.delegationId, foreground: false } }
        await pumpLocked(treeId, pumpContext)
        const current = (await store.read(TABLES.delegations, key)) ?? record
        if (pumpContext.directOutcome?.kind === 'failed' || pumpContext.directOutcome?.kind === 'verification') return pumpContext.directOutcome.receipt
        if (pumpContext.directOutcome?.kind === 'started') return resumeRunningReceipt(current, current.execution.id)
        if (current.status === STATUS.FROZEN) return resumeStateReceipt(current, true)
        if (current.status === STATUS.RUNNING || current.status === STATUS.STARTING) return resumeRunningReceipt(current, current.execution.id)
        return resumeReceiptAfterPump(treeId, record.delegationId, requestId, receipt)
      }
      const { requestId } = reserveResumeRequestId(record)
      const result = await startResumeAttempt({
        caller,
        record,
        key,
        plan,
        message,
        requestId,
        queued: false,
        direct: true,
        notifyOnFailure: false,
      })
      if (result.kind === 'started') return result.receipt
      if (result.kind === 'capacity') {
        ensureReminder(result.record, await readSettings())
        return resumeQueuedReceipt(result.record)
      }
      if (result.kind === 'verification') return result.receipt
      if (result.kind === 'deferred') return resumeQueuedReceipt({ ...record, status: STATUS.WAITING_CAPACITY, waitReason: startWait('capacity', now(), { readyAt: now() }) })
      return result.receipt
    })
  }

  /** Reuse AgentControl resume as the Lead's explicit confirmation of a frozen request. */
  async function confirmFrozen({ caller, record, key, treeId, message }) {
    const treeIdOfRecord = record.treeId
    const hasChild = record.childSessionId !== null && record.childSessionId !== undefined
    if (!hasChild && message !== '') {
      throw new LiteError('INVALID_ARGUMENT', `Delegation ${record.delegationId} has no child session yet; resume confirms the frozen request without a message. Nothing was changed.`)
    }
    if (hasChild && (record.resumeQueue ?? []).length === 0 && message === '') {
      throw new LiteError('NOT_RESUMABLE', `Delegation ${record.delegationId} has no queued resume request to confirm. Supply a message to resume the same child session, or cancel the frozen request. Nothing was changed.`)
    }
    let currentRoot
    try {
      currentRoot = await host.projectRoot(caller)
    } catch (error) {
      throw new LiteError('PROJECT_CHANGED', `The current project could not be resolved while confirming ${record.delegationId}: ${describeError(error)} No change was made; the delegation stays frozen.`, { cause: error })
    }
    if (typeof record.role.projectRoot === 'string' && record.role.projectRoot !== '' && currentRoot !== record.role.projectRoot) {
      throw new LiteError('PROJECT_CHANGED', `Delegation ${record.delegationId} was granted in project ${JSON.stringify(record.role.projectRoot)} but the tree now runs in ${JSON.stringify(currentRoot)}. It stays frozen; return to the original project or cancel it.`)
    }
    // Task facts: the Lead's confirmation accepts a newer revision, but never
    // claims over a new owner, a completed task, or disabled Teams.
    let task = null
    if (record.task.teamTaskId !== null && record.task.teamTaskId !== undefined) {
      const facts = await readTaskFacts(caller, record.task.teamTaskId)
      if (facts.available !== true) {
        throw new LiteError(facts.reason === 'TEAMS_UNAVAILABLE' ? 'TEAMS_UNAVAILABLE' : 'TASK_LOOKUP_FAILED', `Team task ${record.task.teamTaskId} cannot be read (${facts.reason ?? 'unavailable'}); ${record.delegationId} stays frozen.`, { cause: undefined })
      }
      if (facts.enabled !== true) {
        throw new LiteError('TEAMS_DISABLED', `The native Teams board is still disabled for this tree; ${record.delegationId} stays frozen.`)
      }
      const boundTask = facts.task
      if (boundTask === undefined || boundTask === null) {
        throw new LiteError('TASK_NOT_FOUND', `Team task ${record.task.teamTaskId} no longer exists; ${record.delegationId} stays frozen. Cancel it or bind new work to an existing task.`)
      }
      if (boundTask.status === 'deleted') {
        throw new LiteError('TASK_DELETED', `Team task ${boundTask.id} was deleted; ${record.delegationId} stays frozen.`)
      }
      const own = hasChild && boundTask.ownerId === record.childSessionId
      if (boundTask.ownerId !== undefined && boundTask.ownerId !== null && !own) {
        throw new LiteError('TASK_ALREADY_CLAIMED', `Team task ${boundTask.id} is owned by another member; ${record.delegationId} will not claim over it and stays frozen.`)
      }
      if (boundTask.status === 'completed') {
        throw new LiteError('TASK_COMPLETED', `Team task ${boundTask.id} is already completed; ${record.delegationId} stays frozen.`)
      }
      task = boundTask
    }
    // Role, trust, authorization and model must be valid again before the
    // request re-enters the ready queue.
    let plan
    if (hasChild) {
      plan = await planContinuation({ caller, record, signal: undefined })
    } else {
      plan = await resolveNewPlan(caller, record, undefined)
    }
    const at = now()
    const taskReady = task === null || task.ready === true || (hasChild && task.ownerId === record.childSessionId)
    const next = structuredClone(record)
    let appendedRequestId = null
    next.frozen = null
    if (!hasChild) {
      next.resumeBaseStatus = null
      next.resumeBaseDelivery = null
    }
    next.updatedAt = at
    // Same rule as confirmUnstarted: a confirmation never erases the
    // start-time captured grant, so a rebuilt session cannot pick up a tool or
    // skill added after the execution started.
    next.role = roleSnapshotWithGrant(plan.role, plan.projectRoot, plan, { captured: record.role?.captured })
    if (task !== null) next.task = { ...next.task, ...taskSnapshotOf(task, at) }
    if (hasChild && message !== '') {
      const reservation = reserveResumeRequestId(next)
      appendedRequestId = reservation.requestId
      next.resumeRequestSeq = reservation.seq
      next.resumeQueue = [...(next.resumeQueue ?? []), { requestId: appendedRequestId, message, at }]
      next.resumeBaseStatus = record.resumeBaseStatus ?? record.status
      next.resumeBaseDelivery = record.resumeBaseDelivery ?? record.delivery
      next.delivery = { ...record.delivery, state: 'pending-delivery', messageId: null, updatedAt: at }
    }
    const transitioned = applyTransition(next, {
      to: taskReady ? STATUS.WAITING_CAPACITY : STATUS.WAITING_DEPENDENCY,
      at,
      reason: 'frozen-confirmed',
      callerScope: 'lead',
      evidence: { kind: 'frozen-confirmed', ref: record.frozen?.code ?? record.frozen?.reason ?? null },
    }).record
    Object.assign(next, transitioned)
    if (taskReady) {
      next.waitReason = startWait('capacity', at, { readyAt: at })
      next.delivery = { ...next.delivery, state: 'pending-delivery', messageId: null, updatedAt: at }
    } else {
      next.waitReason = startWait('dependency', at, { detail: `task ${task.id} is blocked by incomplete dependencies` })
      next.delivery = { ...next.delivery, state: 'pending-delivery', messageId: null, updatedAt: at }
    }
    try {
      await persistRecord(key, next)
    } catch (error) {
      throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the confirmation of ${record.delegationId} (${describeError(error)}); it stays frozen.`, { cause: error })
    }
    if (taskReady) {
      await addQueueEntry(treeIdOfRecord, {
        delegationId: record.delegationId,
        kind: hasChild ? 'resume' : 'new',
        readyAt: at,
        ...(hasChild ? { requestId: next.resumeQueue[0]?.requestId } : {}),
        at,
      })
      await pumpLocked(treeIdOfRecord, {})
    }
    ensureReminder(next, await readSettings())
    const current = (await store.read(TABLES.delegations, key)) ?? next
    schedulePump(treeIdOfRecord)
    if (current.status === STATUS.FAILED) return failureReceiptFromRecord(current, { background: true })
    if (appendedRequestId !== null && (current.status === STATUS.RUNNING || current.status === STATUS.STARTING)
      && (current.resumeQueue ?? []).some(item => item.requestId === appendedRequestId)) {
      return queuedResumeReceipt(current, 'execution-active', `Delegation ${current.delegationId} is running; the newly confirmed message stays queued behind this execution and starts only after its end evidence.`)
    }
    return resumeStateReceipt(current, hasChild)
  }

  function resumeStateReceipt(record, hasChild) {
    const running = record.status === STATUS.RUNNING || record.status === STATUS.STARTING
    const receipt = {
      action: 'resume',
      state: running ? 'running' : 'queued',
      delegation_id: record.delegationId,
      status: record.status,
      ...taskFieldsOf(record),
      ...(record.childSessionId === null || record.childSessionId === undefined ? {} : { child_session_id: record.childSessionId }),
      wait_reason: record.waitReason?.kind ?? (record.status === STATUS.WAITING_CAPACITY ? 'capacity' : record.status === STATUS.WAITING_DEPENDENCY ? 'dependency' : 'frozen'),
      background: true,
      next_actor: nextActorOf(record.status),
      lifetime: record.lifetime,
      role: record.role.name,
      message: running
        ? `Delegation ${record.delegationId} was confirmed and started${hasChild ? ' a new execution of the same child session' : ''} as execution ${record.execution.id}. The result is delivered once when it ends.`
        : `Delegation ${record.delegationId} was confirmed and re-queued with a new ready time. It is ${record.status}; no old queue position was kept.`,
    }
    if (record.execution.id !== null && record.execution.id !== undefined) receipt.execution_id = record.execution.id
    if (record.status === STATUS.WAITING_DEPENDENCY) receipt.queue_reason = 'waiting-dependency'
    else if (record.status === STATUS.WAITING_CAPACITY) receipt.queue_reason = 'waiting-capacity'
    if (record.frozen !== null && record.frozen !== undefined) {
      receipt.frozen_reason = record.frozen.reason
      if (record.frozen.detail !== null && record.frozen.detail !== undefined) receipt.frozen_detail = record.frozen.detail
    }
    return receipt
  }

  async function enqueueResumeBehindExecution(record, key, message) {
    const at = now()
    const next = structuredClone(record)
    const { requestId, seq } = reserveResumeRequestId(next)
    next.resumeRequestSeq = seq
    next.resumeQueue = [...(next.resumeQueue ?? []), { requestId, message, at }]
    // Keep the running execution's status/delivery as the base so withdrawing
    // the queued resume can restore them exactly.
    next.resumeBaseStatus = next.resumeBaseStatus ?? record.status
    next.resumeBaseDelivery = next.resumeBaseDelivery ?? record.delivery
    next.delivery = { ...next.delivery, state: 'pending-delivery', messageId: null, updatedAt: at }
    next.updatedAt = at
    try {
      await persistRecord(key, next)
    } catch (error) {
      throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the queued resume (${describeError(error)}); nothing was started.`, { cause: error })
    }
    return queuedResumeReceipt(next, 'execution-active', `Delegation ${record.delegationId} is ${record.status}; the resume request is queued behind the current execution and starts only after its end evidence. No new execution started yet.`)
  }

  async function appendResumeMessage(record, key, message) {
    const at = now()
    const next = structuredClone(record)
    const { requestId, seq } = reserveResumeRequestId(next)
    next.resumeRequestSeq = seq
    next.resumeQueue = [...(next.resumeQueue ?? []), { requestId, message, at }]
    next.delivery = { ...next.delivery, state: 'pending-delivery', messageId: null, updatedAt: at }
    next.updatedAt = at
    try {
      await persistRecord(key, next)
    } catch (error) {
      throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the queued resume (${describeError(error)}); nothing was started.`, { cause: error })
    }
    return queuedResumeReceipt(next, 'dependency', `Delegation ${record.delegationId} is waiting for its bound team task dependencies; the resume request is queued with pending delivery and uses no subagent slot.`)
  }

  async function enqueueResumeRequest(record, key, message, { reason }) {
    const at = now()
    const wasQueued = record.status === STATUS.WAITING_CAPACITY
    const { requestId, seq } = reserveResumeRequestId(record)
    const next = structuredClone(record)
    next.resumeRequestSeq = seq
    if (record.status !== STATUS.WAITING_CAPACITY) {
      const transitioned = applyTransition(record, {
        to: STATUS.WAITING_CAPACITY,
        at,
        reason: reason === 'capacity' ? 'resume-capacity-wait' : 'resume-queued',
        callerScope: 'lead',
        evidence: { kind: 'resume-queued', ref: requestId },
      }).record
      Object.assign(next, transitioned)
      next.waitReason = startWait('capacity', at, { readyAt: at })
      next.resumeBaseStatus = record.resumeBaseStatus ?? record.status
      next.resumeBaseDelivery = record.resumeBaseDelivery ?? record.delivery
    }
    next.resumeQueue = [...(next.resumeQueue ?? []), { requestId, message, at }]
    next.delivery = { ...next.delivery, state: 'pending-delivery', messageId: null, updatedAt: at }
    next.frozen = null
    next.updatedAt = at
    try {
      await persistRecord(key, next)
    } catch (error) {
      throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the queued resume (${describeError(error)}); nothing was started.`, { cause: error })
    }
    if (!wasQueued) {
      await addQueueEntry(record.treeId, {
        delegationId: record.delegationId,
        kind: 'resume',
        readyAt: next.waitReason?.readyAt ?? at,
        requestId: next.resumeQueue[0]?.requestId ?? requestId,
        at,
      })
    }
    ensureReminder(next, await readSettings())
    return { ...resumeQueuedReceipt(next), requestId }
  }

  async function resumeReceiptAfterPump(treeId, delegationId, requestId, fallbackReceipt) {
    const current = await store.read(TABLES.delegations, delegationKey(treeId, delegationId))
    if (current === undefined || current === null) return fallbackReceipt
    if (current.status === STATUS.RUNNING || current.status === STATUS.STARTING) {
      const stillQueued = (current.resumeQueue ?? []).some(entry => entry.requestId === requestId)
      if (stillQueued) return queuedResumeReceipt(current, 'execution-active', `Delegation ${current.delegationId} is running; the new resume request stays queued behind this execution and starts only after its end evidence.`)
      return resumeRunningReceipt(current, current.execution.id)
    }
    if (current.status === STATUS.WAITING_CAPACITY) return queuedResumeReceipt(current, 'capacity', `Delegation ${current.delegationId} cannot start another execution now: it is queued in this tree's ready FIFO. No new execution started and no result version changed.`)
    if (current.status === STATUS.WAITING_DEPENDENCY) return resumeQueuedReceipt(current, 'dependency', `Delegation ${current.delegationId} is waiting for its team task dependencies; no capacity is used.`)
    if (current.status === STATUS.FROZEN) return resumeStateReceipt(current, true)
    if (current.status === STATUS.FAILED) return failureReceiptFromRecord(current, { background: true })
    return fallbackReceipt
  }

  function assertResumable(record) {
    if (record.childSessionId === null) {
      throw new LiteError('NOT_RESUMABLE', `Delegation ${record.delegationId} has no child session yet; it has not started. Nothing was resumed.`)
    }
    if (record.status === STATUS.CLOSED) {
      throw new LiteError('DELEGATION_CLOSED', `Delegation ${record.delegationId} is closed; it cannot be resumed. Nothing was resumed.`)
    }
    if (record.status === STATUS.NEEDS_VERIFICATION) {
      const recovery = record.recovery
      const checked = recovery !== undefined && recovery !== null
        && recovery.state === 'confirmed'
        && record.childSessionId !== null && record.childSessionId !== undefined
        && (recovery.disposition !== 'run-outcome-unknown' || recovery.resumeAllowed === true)
      if (!checked) {
        throw new LiteError('NEEDS_VERIFICATION', `Delegation ${record.delegationId} needs verification; its outcome is unknown. Verify with the host before resuming.`)
      }
    }
    if ([STATUS.PENDING_VALIDATION, STATUS.ACCEPTED, STATUS.WAITING_DEPENDENCY, STATUS.FROZEN, STATUS.RECLAIMED].includes(record.status)) {
      throw new LiteError('NOT_RESUMABLE', `Delegation ${record.delegationId} is ${record.status} and has no resumable child session. Nothing was resumed.`)
    }
  }

  function isExecutionActive(record) {
    if (record.status === STATUS.STARTING || record.status === STATUS.RUNNING || record.status === STATUS.STOPPING) return true
    if (record.status === STATUS.WAITING_LEAD && (record.execution.endedAt === null || record.execution.endedAt === undefined)) return true
    return false
  }

  function resumeRunningReceipt(record, executionId) {
    return {
      action: 'resume',
      state: 'running',
      delegation_id: record.delegationId,
      status: STATUS.RUNNING,
      role: record.role.name,
      lifetime: record.lifetime,
      ...taskFieldsOf(record),
      member_name: record.member.name,
      child_session_id: record.childSessionId,
      execution_id: executionId ?? record.execution.id,
      background: true,
      next_actor: 'subagent',
      message: `Delegation ${record.delegationId} resumed in the same child session ${record.childSessionId} as new execution ${executionId ?? record.execution.id}. The result is delivered once when this execution ends.`,
    }
  }

  function queuedResumeReceipt(record, waitReason, message) {
    const receipt = {
      action: 'resume',
      state: 'queued',
      delegation_id: record.delegationId,
      status: record.status,
      execution_id: record.execution.id,
      child_session_id: record.childSessionId,
      wait_reason: waitReason,
      queue_reason: waitReason === 'capacity' ? 'waiting-capacity' : waitReason === 'dependency' ? 'waiting-dependency' : waitReason,
      background: true,
      next_actor: nextActorOf(record.status),
      lifetime: record.lifetime,
      ...taskFieldsOf(record),
      message,
    }
    if (record.waitReason?.readyAt !== undefined && record.waitReason.readyAt !== null) receipt.ready_at = record.waitReason.readyAt
    if (record.frozen !== null && record.frozen !== undefined) {
      receipt.frozen_reason = record.frozen.reason
      if (record.frozen.detail !== null && record.frozen.detail !== undefined) receipt.frozen_detail = record.frozen.detail
    }
    return receipt
  }

  function resumeQueuedReceipt(record) {
    return queuedResumeReceipt(record, 'capacity', `Delegation ${record.delegationId} cannot start another execution now: the tree is at capacity. Its resume request is queued in the ready FIFO; the child session ${record.childSessionId ?? record.childSessionId} is kept and the queued message is pending delivery, not received. No new execution started and no result version changed.`)
  }

  // ---- cancel / stop / accept / close ------------------------------------

  async function cancel(input, caller, scope = 'lead') {
    assertLead(caller, 'cancel delegations')
    const treeId = caller.rootId
    callersByTree.set(treeId, caller)
    const observed = await loadRecord(treeId, input.delegationId, 'cancel')
    const observedNotCancelled = (message) => ({
      action: 'cancel',
      state: 'not-cancelled',
      delegation_id: observed.delegationId,
      status: observed.status,
      ...(observed.execution.id === null || observed.execution.id === undefined ? {} : { execution_id: observed.execution.id }),
      next_actor: nextActorOf(observed.status),
      message,
    })
    const queuedResumeBehindExecution = (status, record) => (status === STATUS.RUNNING || status === STATUS.STOPPING)
      && Array.isArray(record.resumeQueue) && record.resumeQueue.length > 0
    if (observed.status === STATUS.STARTING || observed.status === STATUS.RUNNING || observed.status === STATUS.STOPPING || observed.status === STATUS.WAITING_LEAD) {
      // A resume queued behind a running execution can be withdrawn on its own:
      // cancel must not become a stop, and the execution stays untouched.
      if (!queuedResumeBehindExecution(observed.status, observed)) {
        return observedNotCancelled(`Delegation ${observed.delegationId} is already ${observed.status}: the start already happened, so cancel is not converted into a stop and nothing changed. Use stop with execution_id ${observed.execution.id ?? 'unknown'} to target the active execution.`)
      }
    }
    if (observed.status === STATUS.CLOSED) {
      return observed.cancelled !== undefined && observed.cancelled !== null
        ? {
          action: 'cancel',
          state: 'cancelled',
          cancellation: 'already-cancelled',
          delegation_id: observed.delegationId,
          status: STATUS.CLOSED,
          next_actor: 'none',
          message: `Delegation ${observed.delegationId} had already been cancelled before dispatch. No child session or queued record remains.`,
        }
        : observedNotCancelled(`Delegation ${observed.delegationId} is already closed; cancel changes nothing.`)
    }
    if (observed.status === STATUS.NEEDS_VERIFICATION) {
      throw new LiteError('NEEDS_VERIFICATION', `Delegation ${observed.delegationId} needs verification; cancel would guess whether it was dispatched. Verify with the host first.`)
    }
    if (![STATUS.PENDING_VALIDATION, STATUS.ACCEPTED, STATUS.WAITING_DEPENDENCY, STATUS.WAITING_CAPACITY, STATUS.FROZEN].includes(observed.status)
      && !queuedResumeBehindExecution(observed.status, observed)) {
      return observedNotCancelled(`Delegation ${observed.delegationId} is ${observed.status}; only a request that has not been dispatched can be cancelled. Nothing changed.`)
    }
    const cancelledResult = await withTreeLock(treeId, async () => {
      const record = await loadRecord(treeId, input.delegationId, 'cancel')
      const key = delegationKey(treeId, record.delegationId)
      const notCancelled = (message) => ({
        action: 'cancel',
        state: 'not-cancelled',
        delegation_id: record.delegationId,
        status: record.status,
        ...(record.execution.id === null || record.execution.id === undefined ? {} : { execution_id: record.execution.id }),
        next_actor: nextActorOf(record.status),
        message,
      })
      if (record.status === STATUS.CLOSED) {
        return record.cancelled !== undefined && record.cancelled !== null
          ? {
            action: 'cancel',
            state: 'cancelled',
            cancellation: 'already-cancelled',
            delegation_id: record.delegationId,
            status: STATUS.CLOSED,
            child_session_id: null,
            next_actor: 'none',
            message: `Delegation ${record.delegationId} had already been cancelled before dispatch. No child session or queued record remains.`,
          }
          : notCancelled(`Delegation ${record.delegationId} is already closed; cancel changes nothing.`)
      }
      if (queuedResumeBehindExecution(record.status, record)) {
        // Withdraw only the queued resume(s): the running/stopping execution
        // keeps its slot, ownership and stop state. Never stops anything.
        const next = structuredClone(record)
        const baseDelivery = record.resumeBaseDelivery
        next.resumeQueue = []
        next.resumeBaseStatus = null
        next.resumeBaseDelivery = null
        if (baseDelivery !== null && baseDelivery !== undefined) next.delivery = baseDelivery
        next.updatedAt = now()
        await removeFromTreeQueue(treeId, record.delegationId)
        clearReminders(treeId, record.delegationId)
        try {
          await store.write(TABLES.delegations, key, next)
        } catch (error) {
          throw new LiteError('STORAGE_WRITE_FAILED', `Could not withdraw the queued resume for ${record.delegationId} (${describeError(error)}).`, { cause: error })
        }
        return {
          action: 'cancel',
          state: 'cancelled',
          cancellation: 'queued-resume',
          delegation_id: record.delegationId,
          status: record.status,
          child_session_id: record.childSessionId,
          ...(record.execution.id === null || record.execution.id === undefined ? {} : { execution_id: record.execution.id }),
          next_actor: nextActorOf(record.status),
          message: `The queued resume request for delegation ${record.delegationId} was withdrawn and its extra stored message text was cleared. The ${record.status} execution${record.execution.id === null || record.execution.id === undefined ? '' : ` ${record.execution.id}`} was not stopped and keeps its slot and ownership; only the queued continuation was cancelled.`,
        }
      }
      if (record.status === STATUS.STARTING || record.status === STATUS.RUNNING || record.status === STATUS.STOPPING || record.status === STATUS.WAITING_LEAD) {
        return notCancelled(`Delegation ${record.delegationId} is already ${record.status}: the start already happened, so cancel is not converted into a stop and nothing changed. Use stop with execution_id ${record.execution.id ?? 'unknown'} to target the active execution.`)
      }
      if (record.status === STATUS.NEEDS_VERIFICATION) {
        throw new LiteError('NEEDS_VERIFICATION', `Delegation ${record.delegationId} needs verification; cancel would guess whether it was dispatched. Verify with the host first.`)
      }
      const undelivered = [STATUS.PENDING_VALIDATION, STATUS.ACCEPTED, STATUS.WAITING_DEPENDENCY, STATUS.WAITING_CAPACITY, STATUS.FROZEN]
      if (!undelivered.includes(record.status)) {
        return notCancelled(`Delegation ${record.delegationId} is ${record.status}; only a request that has not been dispatched can be cancelled. Nothing changed.`)
      }
      if (record.childSessionId !== null) {
        // A queued resume behind an existing child session: withdraw the queued
        // request, not the delegation itself.
        const queue = record.resumeQueue ?? []
        if (queue.length === 0 && record.status !== STATUS.FROZEN) {
          return notCancelled(`Delegation ${record.delegationId} already has a child session; only a request that has not been dispatched can be cancelled. Use stop for its execution. Nothing changed.`)
        }
        const next = structuredClone(record)
        const baseStatus = record.resumeBaseStatus ?? STATUS.PENDING_ACCEPTANCE
        const baseDelivery = record.resumeBaseDelivery ?? null
        next.resumeQueue = []
        next.resumeBaseStatus = null
        next.resumeBaseDelivery = null
        if (baseDelivery !== null && baseDelivery !== undefined) next.delivery = baseDelivery
        if (record.status === STATUS.WAITING_CAPACITY || record.status === STATUS.FROZEN || record.status === STATUS.WAITING_DEPENDENCY) next.status = baseStatus
        next.frozen = null
        next.waitReason = null
        next.updatedAt = now()
        if (next.recovery !== undefined && next.recovery !== null) {
          next.recovery = recoveryConfirmed(next, next.updatedAt, 'cancelled-queued-resume')
        }
        await removeFromTreeQueue(treeId, record.delegationId)
        clearReminders(treeId, record.delegationId)
        try {
          await store.write(TABLES.delegations, key, next)
        } catch (error) {
          throw new LiteError('STORAGE_WRITE_FAILED', `Could not withdraw the queued resume for ${record.delegationId} (${describeError(error)}).`, { cause: error })
        }
        return {
          action: 'cancel',
          state: 'cancelled',
          cancellation: 'queued-resume',
          delegation_id: record.delegationId,
          status: next.status,
          child_session_id: record.childSessionId,
          next_actor: nextActorOf(next.status),
          message: `The queued resume request for delegation ${record.delegationId} was withdrawn and its extra stored message text was cleared. Its existing child session and previous result are unchanged; the queued message was never marked received.`,
        }
      }
      // Not dispatched and no child session: revoke the record entirely.
      const at = now()
      const cancelled = applyTransition(record, {
        to: STATUS.CLOSED,
        at,
        reason: 'cancelled-before-dispatch',
        callerScope: scope,
        evidence: { kind: 'cancelled', ref: null },
      }).record
      cancelled.cancelled = { at, by: scope }
      cancelled.waitReason = null
      cancelled.frozen = null
      cancelled.delivery = { state: 'none', messageId: null, updatedAt: at }
      cancelled.resumeQueue = []
      cancelled.resumeBaseStatus = null
      cancelled.resumeBaseDelivery = null
      cancelled.task = { ...cancelled.task, text: null }
      if (cancelled.recovery !== undefined && cancelled.recovery !== null) {
        cancelled.recovery = recoveryConfirmed(cancelled, at, 'cancelled')
      }
      try {
        await store.write(TABLES.delegations, key, cancelled)
      } catch (error) {
        throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the cancellation of ${record.delegationId} (${describeError(error)}).`, { cause: error })
      }
      await removeFromTreeQueue(treeId, record.delegationId)
      clearReminders(treeId, record.delegationId)
      return {
        action: 'cancel',
        state: 'cancelled',
        cancellation: 'before-dispatch',
        delegation_id: record.delegationId,
        status: STATUS.CLOSED,
        next_actor: 'none',
        role: record.role.name,
        lifetime: record.lifetime,
        message: `Delegation ${record.delegationId} was cancelled before dispatch. No child session was created, no queued record remains, and the stored task text was cleared.`,
      }
    })
    // Removing a queued request is a local change: the next ready request may
    // now be dispatchable (for example after cancelling the FIFO head).
    schedulePump(treeId)
    return cancelledResult
  }

  /**
   * Is the child's current native run still the one this execution owns?
   * `mismatched` is true only when the host could report a run identity and it
   * differs from the record's bound run; an unreadable host reports
   * `available: false` and the caller keeps its best available guard.
   */
  async function currentRunMismatch({ record, childSessionId, executionId }) {
    const boundRunId = record.execution?.nativeRunId
      ?? boundRuns.get(tokenOf(record.treeId, record.delegationId, executionId))
      ?? record.lastStop?.runId
      ?? null
    if (boundRunId === null || boundRunId === undefined) return { available: false, mismatched: false, observedRunId: null }
    if (typeof host.nativeFacts !== 'function') return { available: false, mismatched: false, observedRunId: null }
    let facts
    try {
      facts = await host.nativeFacts({
        treeId: record.treeId,
        childSessionId,
        reservedChildId: null,
        taskId: record.task?.teamTaskId ?? null,
      })
    } catch {
      return { available: false, mismatched: false, observedRunId: null }
    }
    const session = facts?.session
    const observed = []
    if (session !== null && session !== undefined && session.available === true) {
      const fromFacts = session.activeRunId ?? session.lastRunId ?? null
      if (typeof fromFacts === 'string' && fromFacts !== '') observed.push(fromFacts)
    }
    // Fallback guard: the latest `subagent/start` observed for this child
    // (available even when the host exposes no run facts).
    const latest = latestMemberRun(childSessionId)
    if (latest !== null && typeof latest.runId === 'string' && latest.runId !== '') observed.push(latest.runId)
    if (observed.length === 0) {
      return { available: session?.available === true, mismatched: false, observedRunId: null }
    }
    const mismatchedId = observed.find(id => id !== boundRunId) ?? null
    return { available: true, mismatched: mismatchedId !== null, observedRunId: mismatchedId ?? observed[0] }
  }

  /**
   * Shared stop path for AgentControl stop and for interrupting a foreground
   * wait. It persists `stopping` before the host interrupt and only asks the
   * host to stop the exact execution. A rejected interrupt reverts to
   * `running`; neither outcome releases capacity or ownership.
   */
  async function stopExecutionLocked({ record, key, caller, executionId, by = 'lead' }) {
    if (record.execution.id !== executionId) return { state: 'stale', record }
    if (record.status === STATUS.STOPPING) return { state: 'already-stopping', record }
    if (record.status !== STATUS.RUNNING) return { state: 'not-running', record }
    const at = now()
    const stopping = applyTransition(record, {
      to: STATUS.STOPPING,
      at,
      reason: 'stop-requested',
      callerScope: by === 'watchdog' ? 'watchdog' : by === 'user' ? 'user' : 'lead',
      evidence: { kind: 'stop-requested', ref: executionId },
    }).record
    stopping.stop = { executionId, requestedAt: at, requestedBy: by }
    stopping.waitReason = { kind: 'stop-pending', since: at }
    try {
      await store.write(TABLES.delegations, key, stopping)
    } catch (error) {
      return { state: 'storage-failed', record, error }
    }
    // For a Lite-started run the native run id is bound; re-read the child's
    // current run immediately before interrupting so a newer run (a native
    // message waking the same child between the check and the interrupt) is
    // never cancelled by a stale stop. Hosts that cannot report run identity
    // keep the best available guard (see docs/COMPATIBILITY.md).
    const runGuard = await currentRunMismatch({ record, childSessionId: record.childSessionId, executionId })
    if (runGuard.mismatched === true) {
      const reverted = applyTransition(stopping, {
        to: STATUS.RUNNING,
        at: now(),
        reason: 'stop-run-stale',
        callerScope: 'lite',
        evidence: { kind: 'stop-run-stale', ref: runGuard.observedRunId ?? null },
      }).record
      reverted.stop = null
      reverted.waitReason = null
      try {
        await store.write(TABLES.delegations, key, reverted)
      } catch {
        // The persisted stopping record stays; T06 reconciles.
      }
      return { state: 'stale-run', record: reverted, observedRunId: runGuard.observedRunId ?? null }
    }
    try {
      await host.interrupt(caller, record.childSessionId, executionId)
    } catch (error) {
      const reverted = applyTransition(stopping, {
        to: STATUS.RUNNING,
        at: now(),
        reason: 'stop-request-failed',
        callerScope: 'lite',
        evidence: { kind: 'stop-request-failed', ref: errorCodeOf(error) },
      }).record
      reverted.stop = null
      reverted.waitReason = null
      try {
        await store.write(TABLES.delegations, key, reverted)
      } catch {
        // The persisted stopping record stays; T06 reconciles.
      }
      return { state: 'interrupt-failed', record: reverted, error }
    }
    // A successful interrupt is not end evidence. If no end evidence arrives
    // within the escalation delay, the Lead gets exactly one reminder.
    await armStopEscalation(stopping)
    armWatchdog()
    return { state: 'stopping', record: stopping }
  }



  // ---- Lead step counter and retention (T07) -----------------------------

  function counterChainsFor(treeId) {
    let chain = leadStepChains.get(treeId)
    if (chain === undefined) {
      chain = { value: null, pending: Promise.resolve() }
      leadStepChains.set(treeId, chain)
    }
    return chain
  }

  /** Read the durable Lead step counter of one tree. */
  async function readLeadStepCounter(treeId) {
    const chain = counterChainsFor(treeId)
    if (chain.value !== null) return chain.value
    let record
    try {
      record = await store.read(TABLES.counters, treeId)
    } catch {
      record = undefined
    }
    if (record !== undefined && record !== null && Number.isInteger(record.leadSteps)) {
      chain.value = record.leadSteps
      return chain.value
    }
    // A tree restored by an older build has no counter yet: the retention
    // baselines it persisted are the best available starting point, and they
    // never make an elapsed retention look unearned.
    let baseline = 0
    try {
      const all = await store.list(TABLES.delegations)
      for (const item of all) {
        if (item.treeId !== treeId) continue
        const base = item.retention?.baseLeadStep
        if (Number.isInteger(base)) baseline = Math.max(baseline, base)
      }
    } catch {
      baseline = 0
    }
    chain.value = baseline
    return chain.value
  }

  /** Count one completed Lead model step; retention is measured in these steps. */
  function noteLeadStep(session) {
    if (disposed) return
    const sessionId = session?.id ?? session?.header?.id
    if (typeof sessionId !== 'string' || sessionId === '') return
    const treeId = treeIdOfSession(sessionId) ?? sessionId
    const chain = counterChainsFor(treeId)
    const run = async () => {
      // Count Lead steps only for trees Lite actually manages; an unrelated
      // root session never creates a Lite counter.
      const known = treeIdOfSession(treeId) !== undefined || (await store.read(TABLES.trees, treeId)) !== undefined
      if (!known) return
      const current = await readLeadStepCounter(treeId)
      const next = current + 1
      chain.value = next
      try {
        await store.write(TABLES.counters, treeId, createCounterRecord({ treeId, leadSteps: next, at: now() }))
      } catch (error) {
        // The counter is a derived cache; keep the in-memory value so this
        // process stays monotonic and reconcile on the next step.
        log('warn', `subagent-lite: could not persist the Lead step counter for tree ${treeId}`, error)
        return
      }
      await maybeReclaim(treeId, next)
    }
    chain.pending = chain.pending.then(run, run)
  }

  /**
   * Effective retention for a record. A result returned by this build already
   * carries the threshold and Lead-step baseline captured at return time; a
   * legacy record (pre-T07) gets the current threshold from now on, never a
   * retroactive shorter period.
   */
  function retentionBaseline(record, { at, minLeadSteps, leadSteps }) {
    const current = record.retention ?? {}
    const hasBaseline = current.resultReturnedAt !== null && current.resultReturnedAt !== undefined
    const hasThreshold = Number.isInteger(current.minLeadSteps) && Number.isInteger(current.baseLeadStep)
    if (hasBaseline && hasThreshold) {
      return {
        resultReturnedAt: current.resultReturnedAt,
        baseLeadStep: current.baseLeadStep,
        minLeadSteps: current.minLeadSteps,
        acceptedAt: current.acceptedAt ?? null,
        closedAt: current.closedAt ?? null,
        reclaimedAt: current.reclaimedAt ?? null,
      }
    }
    return {
      resultReturnedAt: hasBaseline ? current.resultReturnedAt : (record.result?.returnedAt ?? at),
      baseLeadStep: leadSteps,
      minLeadSteps,
      acceptedAt: current.acceptedAt ?? null,
      closedAt: current.closedAt ?? null,
      reclaimedAt: null,
    }
  }

  /** Transition a reviewed temporary record to `reclaimed` when retention elapsed. */
  /**
   * A reviewed result whose minimum retention has not elapsed yet is expressed
   * as the spec's `in-retention` state (not left as the review status): the
   * review transition stays in the record's evidence/transitions, and the
   * retention block drives grouping until `reclaimed`.
   */
  function enterRetention(record, { at }) {
    return applyTransition(record, {
      to: STATUS.IN_RETENTION,
      at,
      reason: 'retention-waiting',
      callerScope: 'lite',
      evidence: { kind: 'retention-waiting', ref: String(record.result.version) },
    }).record
  }

  async function reclaimOnReview(record, { at, leadSteps, reason }) {
    if (reclaimDecision(record, leadSteps).reclaim !== true) return record
    const transitioned = applyTransition(record, {
      to: STATUS.RECLAIMED,
      at,
      reason,
      callerScope: 'lite',
      evidence: { kind: 'reclaimed', ref: `step-${leadSteps}` },
    }).record
    return {
      ...transitioned,
      waitReason: null,
      frozen: null,
      retention: { ...transitioned.retention, reclaimedAt: at },
      updatedAt: at,
    }
  }

  /**
   * Logically reclaim temporary delegations whose latest result was reviewed
   * AND whose minimum Lead-step retention elapsed. Reclaim only leaves the
   * active view: the native child session, history and failure evidence stay.
   */
  async function maybeReclaim(treeId, leadSteps, { locked = false } = {}) {
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch {
      return []
    }
    const reclaimed = []
    for (const record of all) {
      if (record.treeId !== treeId) continue
      if (record.lifetime !== 'temporary') continue
      const decision = reclaimDecision(record, leadSteps)
      const legacyReviewed = ['in-retention', 'accepted-result', 'closed'].includes(record.status)
        && (record.result?.version ?? 0) > 0
        && reviewOf(record) !== null
        && !hasRetentionBaseline(record.retention)
      if (decision.reclaim !== true && !legacyReviewed) continue
      const at = now()
      const key = delegationKey(treeId, record.delegationId)
      const run = async () => {
        let current
        try {
          current = await store.read(TABLES.delegations, key)
        } catch {
          return null
        }
        if (current === undefined || current === null) return null
        // A reviewed temporary record written before T07 has no captured
        // threshold: stamp one from now (never retroactive) instead of
        // reclaiming it on the first Lead step after the upgrade.
        if (current.lifetime === 'temporary'
          && ['in-retention', 'accepted-result', 'closed'].includes(current.status)
          && (current.result?.version ?? 0) > 0
          && reviewOf(current) !== null
          && !hasRetentionBaseline(current.retention)) {
          const settings = await readSettings()
          const stamped = structuredClone(current)
          stamped.retention = {
            ...retentionBaseline(current, { at, minLeadSteps: retentionMinOf(settings), leadSteps }),
            acceptedAt: current.retention?.acceptedAt ?? null,
            closedAt: current.retention?.closedAt ?? null,
            reclaimedAt: null,
          }
          stamped.updatedAt = at
          await writeDelegationBestEffort(key, stamped)
          return null
        }
        if (reclaimDecision(current, leadSteps).reclaim !== true) return null
        const transitioned = applyTransition(current, {
          to: STATUS.RECLAIMED,
          at,
          reason: 'retention-elapsed-after-review',
          callerScope: 'lite',
          evidence: { kind: 'reclaimed', ref: `step-${leadSteps}` },
        }).record
        const next = {
          ...transitioned,
          waitReason: null,
          frozen: null,
          retention: { ...transitioned.retention, reclaimedAt: at },
          updatedAt: at,
        }
        try {
          await store.write(TABLES.delegations, key, next)
        } catch (error) {
          log('warn', `subagent-lite: could not reclaim ${current.delegationId}`, error)
          return null
        }
        return next
      }
      const result = locked ? await run() : await withTreeLock(treeId, run)
      if (result !== null && result !== undefined) reclaimed.push(result)
    }
    return reclaimed
  }

  // ---- Watchdog (T07) -----------------------------------------------------

  /** Active Lite executions the Watchdog may observe (recovery-gated work is skipped). */
  async function activeWatchdogRecords() {
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch {
      return []
    }
    return all.filter(record => (record.status === STATUS.RUNNING || record.status === STATUS.STARTING
      || record.status === STATUS.STOPPING)
      && !isRecoveryGated(record)
      && record.execution.id !== null && record.execution.id !== undefined
      && record.childSessionId !== null && record.childSessionId !== undefined)
  }

  /** Progress state for one record, recreated when the execution changed. */
  function progressStateOf(record) {
    const token = tokenOf(record.treeId, record.delegationId, record.execution.id)
    let state = progressStates.get(token)
    if (state === undefined) {
      const watchdog = record.watchdog ?? emptyWatchdogBlock()
      state = emptyProgressState()
      state.executionId = record.execution.id
      state.progressAt = watchdog.progressAt ?? record.execution.startedAt ?? record.updatedAt
      progressStates.set(token, state)
      progressByChild.set(record.childSessionId, token)
    }
    return { token, state }
  }

  /** Prepare persisted watchdog state when an execution starts, resumes or is adopted. */
  function startWatchdogExecution(record, at, { baselineAt } = {}) {
    const next = structuredClone(record)
    const progressAt = Number.isFinite(baselineAt) ? baselineAt : (record.execution.startedAt ?? at)
    next.watchdog = {
      ...emptyWatchdogBlock(),
      executionId: record.execution.id,
      progressAt,
    }
    const token = tokenOf(record.treeId, record.delegationId, record.execution.id)
    progressStates.delete(token)
    const state = emptyProgressState()
    state.executionId = record.execution.id
    state.progressAt = progressAt
    progressStates.set(token, state)
    if (record.childSessionId !== null && record.childSessionId !== undefined) progressByChild.set(record.childSessionId, token)
    return next
  }

  /** Record a visible progress signal for an execution (in memory + debounced persist). */
  function noteProgress({ childSessionId, executionToken, kind }) {
    let token = executionToken
    if (token === undefined || token === null) token = progressByChild.get(childSessionId)
    if (token === undefined || token === null) return false
    const state = progressStates.get(token)
    if (state === undefined) return false
    markProgress(state, now())
    Promise.resolve()
      .then(() => persistWatchdogProgress(token, state.progressAt, kind))
      .catch(error => log('warn', 'subagent-lite: could not record the Watchdog progress baseline', error))
    return true
  }

  async function persistWatchdogProgress(token, progressAt, kind) {
    const parts = String(token).split('|')
    if (parts.length < 3) return
    const [treeId, delegationId, executionId] = parts
    await withTreeLock(treeId, async () => {
      const key = delegationKey(treeId, delegationId)
      let record
      try {
        record = await store.read(TABLES.delegations, key)
      } catch {
        return
      }
      if (record === undefined || record === null) return
      if (record.execution.id !== executionId) return
      const watchdog = record.watchdog ?? emptyWatchdogBlock()
      if (watchdog.alert === null || watchdog.alert === undefined) {
        // No alert to clear: the next Watchdog tick persists the progress
        // baseline, so a busy execution does not write on every tool result.
        return
      }
      // Real progress after an alert clears the anomaly (a later stall alerts
      // again), but it must never erase the durable stop markers: the
      // escalation is one-shot per stop request and the auto-stop request is
      // what makes the eventual abnormal end a Watchdog-confirmed return.
      const next = structuredClone(record)
      next.watchdog = {
        ...watchdog,
        executionId,
        progressAt,
        alert: null,
        rechecks: 0,
        waitKind: null,
      }
      if (kind !== undefined) {
        appendEvidence(next, {
          kind: 'watchdog-progress',
          at: progressAt,
          reason: 'watchdog-progress',
          callerScope: 'lite',
          ref: kind,
        })
      }
      next.updatedAt = progressAt
      await writeDelegationBestEffort(key, next)
    })
  }

  async function writeDelegationBestEffort(key, record) {
    try {
      await store.write(TABLES.delegations, key, record)
    } catch (error) {
      log('warn', 'subagent-lite: could not record the Watchdog state', error)
    }
  }

  /** Host session events: child assistant/tool/step signals feed progress tracking. */
  function noteChildSessionEvent(session, event) {
    if (event === null || event === undefined || typeof event !== 'object') return
    const sessionId = session?.id ?? session?.header?.id
    if (typeof sessionId !== 'string' || sessionId === '') return
    const token = progressByChild.get(sessionId)
    const treeId = token === undefined ? treeIdOfSession(sessionId) : undefined
    const state = token === undefined ? undefined : progressStates.get(token)
    if (token === undefined && treeId === undefined) return
    const at = now()
    switch (event.type) {
      case 'assistant/message':
      case 'assistant/attempt':
      case 'step/end':
      case 'turn/end':
        if (!noteProgress({ childSessionId: sessionId, executionToken: token, kind: event.type })) {
          noteLeadStepFallback(session, event)
        }
        return
      case 'tool/call': {
        const name = typeof event.data?.name === 'string' ? event.data.name : (typeof event.data?.toolName === 'string' ? event.data.toolName : 'tool')
        const callId = typeof event.data?.callId === 'string' ? event.data.callId : `${name}-${event.seq ?? 0}`
        if (state !== undefined) {
          markToolCall(state, { callId, name, at })
          Promise.resolve()
            .then(() => persistWatchdogProgress(token, state.progressAt, 'tool/call'))
            .catch(error => log('warn', 'subagent-lite: could not record the Watchdog tool dispatch', error))
          armWatchdog()
        }
        return
      }
      case 'tool/result': {
        const callId = typeof event.data?.message?.callId === 'string'
          ? event.data.message.callId
          : (typeof event.data?.callId === 'string' ? event.data.callId : null)
        if (state !== undefined && callId !== null) {
          markToolResult(state, { callId, at })
          Promise.resolve()
            .then(() => persistWatchdogProgress(token, state.progressAt, 'tool/result'))
            .catch(error => log('warn', 'subagent-lite: could not record the Watchdog tool progress', error))
          armWatchdog()
        }
        return
      }
      default:
        return
    }
  }

  function treeIdOfSession(sessionId) {
    for (const [treeId, caller] of callersByTree) {
      if (caller?.root?.id === sessionId || caller?.root?.session?.id === sessionId || treeId === sessionId) return treeId
    }
    return undefined
  }

  /** A host tool result for an agent is visible progress (defence in depth). */
  function noteToolResultProgress(agentId) {
    if (typeof agentId !== 'string' || agentId === '') return
    const token = progressByChild.get(agentId)
    if (token === undefined) return
    const state = progressStates.get(token)
    if (state === undefined) return
    markProgress(state, now())
    Promise.resolve()
      .then(() => persistWatchdogProgress(token, state.progressAt, 'tool/result'))
      .catch(error => log('warn', 'subagent-lite: could not record the Watchdog tool progress', error))
  }

  /** A wait started on a live agent (approval or user answer): excluded from anomalies. */
  function noteAgentPaused({ agent, id } = {}) {
    if (agent === undefined || agent === null || typeof agent.id !== 'string') return
    const token = progressByChild.get(agent.id)
    const state = token === undefined ? undefined : progressStates.get(token)
    const waitId = typeof id === 'string' && id !== '' ? id : `pause-${agent.id}`
    if (state !== undefined) {
      addWait(state, { id: waitId, kind: 'approval-or-user', at: now() })
      armWatchdog()
    }
    Promise.resolve()
      .then(() => persistWatchdogWait(agent.id, 'approval-or-user', true))
      .catch(error => log('warn', 'subagent-lite: could not record the Watchdog wait', error))
  }

  function noteAgentResumed({ agent, id } = {}) {
    if (agent === undefined || agent === null || typeof agent.id !== 'string') return
    const token = progressByChild.get(agent.id)
    const state = token === undefined ? undefined : progressStates.get(token)
    const waitId = typeof id === 'string' && id !== '' ? id : `pause-${agent.id}`
    if (state !== undefined) {
      const at = now()
      endWait(state, waitId, at)
      Promise.resolve()
        .then(() => persistWatchdogProgress(token, state.progressAt, 'wait-ended'))
        .catch(error => log('warn', 'subagent-lite: could not record the Watchdog wait end', error))
      armWatchdog()
    }
    Promise.resolve()
      .then(() => persistWatchdogWait(agent.id, null, false))
      .catch(error => log('warn', 'subagent-lite: could not record the Watchdog wait end', error))
  }

  async function persistWatchdogWait(childSessionId, waitKind, active) {
    const token = progressByChild.get(childSessionId)
    if (token === undefined) return
    const [treeId, delegationId, executionId] = String(token).split('|')
    await withTreeLock(treeId, async () => {
      const key = delegationKey(treeId, delegationId)
      let record
      try {
        record = await store.read(TABLES.delegations, key)
      } catch {
        return
      }
      if (record === undefined || record === null) return
      if (record.execution.id !== executionId) return
      const watchdog = record.watchdog ?? emptyWatchdogBlock()
      if ((watchdog.waitKind ?? null) === (active ? waitKind : null)) return
      const at = now()
      const next = structuredClone(record)
      next.watchdog = {
        ...watchdog,
        executionId,
        waitKind: active ? waitKind : null,
        ...(active || watchdog.progressAt !== null ? {} : { progressAt: at }),
      }
      if (!active) next.watchdog.progressAt = at
      next.updatedAt = at
      await writeDelegationBestEffort(key, next)
    })
  }

  /**
   * Arm exactly one Watchdog check timer at an absolute due time. The timer is
   * re-armed synchronously from its own callback on a fixed cadence, so a
   * deterministic (manual) clock sees every 5-minute check; the check disarms
   * it when no Lite execution is active any more.
   */
  function armWatchdogAt(dueAt) {
    if (disposed || watchdogTimer !== null) return
    const delay = Math.max(0, dueAt - now())
    watchdogTimer = schedule(() => {
      watchdogTimer = null
      const settings = effectiveSettings(settingsCache ?? defaultSettingsRecord())
      // Stay on the fixed grid. A late timer (a process pause or a deterministic
      // test clock that jumped) still evaluates the check point it represents,
      // never the jump target, so every 5-minute check is observed.
      armWatchdogAt(dueAt + settings.watchdogCheckMs)
      const checkAt = Math.min(now(), dueAt)
      Promise.resolve()
        .then(() => runWatchdogCheck(checkAt))
        .catch(error => log('error', 'subagent-lite: Watchdog check failed', error))
    }, delay)
  }

  /** Arm the next check `delayMs` from now (default: the configured cadence). */
  function armWatchdog(delayMs) {
    if (disposed || watchdogTimer !== null) return
    const settings = effectiveSettings(settingsCache ?? defaultSettingsRecord())
    const wait = Number.isInteger(delayMs) && delayMs > 0 ? delayMs : settings.watchdogCheckMs
    armWatchdogAt(now() + wait)
  }

  async function rescheduleWatchdog() {
    if (disposed) return
    if (watchdogTimer !== null) {
      try {
        watchdogTimer()
      } catch {
        // A fired timer may already be gone.
      }
      watchdogTimer = null
    }
    if ((await anyActiveExecution())) armWatchdog()
  }

  async function anyActiveExecution() {
    return (await activeWatchdogRecords()).length > 0
  }

  /** Disarm the Watchdog soon after the last execution ended. */
  function refreshWatchdogSoon() {
    Promise.resolve()
      .then(async () => {
        if (disposed) return
        if (watchdogTimer !== null && !(await anyActiveExecution())) maybeDisarmWatchdog(0)
      })
      .catch(error => log('warn', 'subagent-lite: could not refresh the Watchdog timer', error))
  }

  /** Stop arming the Watchdog when nothing is active (timers stay clean). */
  function maybeDisarmWatchdog(activeCount) {
    if (activeCount > 0) return
    if (watchdogTimer !== null) {
      try {
        watchdogTimer()
      } catch {
        // ignored
      }
      watchdogTimer = null
    }
  }

  /** One Watchdog pass: alert once per anomaly, then gate auto-stop. */
  async function runWatchdogCheck(at = now()) {
    if (disposed) return
    const settings = await readSettings()
    const records = await activeWatchdogRecords()
    if (records.length === 0) {
      maybeDisarmWatchdog(0)
      return
    }
    const capabilities = capabilityView(capabilitySnapshot)
    // Only an explicit `auto_stop_allowed: true` from the capability snapshot
    // allows automatic stops; unknown or degraded monitoring never does.
    const autoStopAllowed = capabilities !== undefined && capabilities.auto_stop_allowed === true
    for (const record of records) {
      if (record.status === STATUS.STOPPING) continue
      try {
        await checkOneExecution(record, settings, autoStopAllowed, at)
      } catch (error) {
        log('warn', `subagent-lite: Watchdog check for ${record.delegationId} failed`, error)
      }
    }
    await checkStopEscalations(settings)
    armWatchdog(settings.watchdogCheckMs)
  }

  async function checkOneExecution(observed, settings, autoStopAllowed, checkAt) {
    if (disposed) return
    const treeId = observed.treeId
    const key = delegationKey(treeId, observed.delegationId)
    await withTreeLock(treeId, async () => {
      let record
      try {
        record = await store.read(TABLES.delegations, key)
      } catch {
        return
      }
      if (record === undefined || record === null) return
      if (record.execution.id !== observed.execution.id) return
      if (isRecoveryGated(record)) return
      const { state } = progressStateOf(record)
      const at = Number.isFinite(checkAt) ? checkAt : now()
      const watchdog = record.watchdog ?? emptyWatchdogBlock()
      if (state.progressAt === null) state.progressAt = watchdog.progressAt ?? record.execution.startedAt ?? at
      const verdict = evaluateWatchdog({ state, settings, at })
      const next = structuredClone(record)
      let changed = false
      if ((next.watchdog ?? null) === null) {
        next.watchdog = emptyWatchdogBlock()
        changed = true
      }
      if (next.watchdog.progressAt !== state.progressAt) {
        next.watchdog.progressAt = state.progressAt
        changed = true
      }
      if (verdict.waitKind !== null) {
        if (next.watchdog.waitKind !== verdict.waitKind) {
          next.watchdog.waitKind = verdict.waitKind
          changed = true
        }
        if (next.watchdog.alert !== null && next.watchdog.alert !== undefined) {
          next.watchdog.alert = null
          next.watchdog.rechecks = 0
          changed = true
        }
        if (changed) {
          next.updatedAt = at
          await writeDelegationBestEffort(key, next)
        }
        return
      }
      if (next.watchdog.waitKind !== null) {
        next.watchdog.waitKind = null
        changed = true
      }
      if (verdict.anomaly === null) {
        if (changed) {
          next.updatedAt = at
          await writeDelegationBestEffort(key, next)
        }
        return
      }
      const anomaly = verdict.anomaly
      const alreadyAlerted = alertCovers(next.watchdog, record.execution.id)
      if (alreadyAlerted) {
        // Auto-stop recheck: count the checks after the alert while the same
        // execution is still stalled; never re-alert.
        // A later check counts only once the next cadence has passed: the
        // check that raised the alert is not one of the required rechecks.
        if (settings.watchdogAutoStopEnabled !== false && at - next.watchdog.alert.at >= settings.watchdogCheckMs) {
          const rechecks = (next.watchdog.rechecks ?? 0) + 1
          if (rechecks !== next.watchdog.rechecks) {
            next.watchdog.rechecks = rechecks
            changed = true
          }
        }
        if (changed) {
          next.updatedAt = at
          await writeDelegationBestEffort(key, next)
        }
        await maybeAutoStop({ record: next, settings, autoStopAllowed, anomaly })
        return
      }
      next.watchdog = {
        ...next.watchdog,
        executionId: record.execution.id,
        progressAt: state.progressAt,
        alert: { kind: anomaly.kind, at, since: anomaly.since, ...(anomaly.tool === undefined ? {} : { tool: anomaly.tool }) },
        rechecks: 0,
      }
      next.updatedAt = at
      appendEvidence(next, {
        kind: 'watchdog-alert',
        at,
        reason: anomaly.kind === 'same-tool' ? 'watchdog-same-tool' : 'watchdog-no-progress',
        callerScope: 'lite',
        ref: anomaly.tool ?? String(anomaly.elapsedMs),
      })
      await writeDelegationBestEffort(key, next)
      const caller = await callerOfTree(treeId)
      if (caller !== undefined) {
        try {
          await host.notifyLead(caller, buildWatchdogNotice(next, anomaly, settings, autoStopAllowed))
        } catch (error) {
          log('warn', `subagent-lite: could not deliver the Watchdog alert for ${record.delegationId}`, error)
        }
      }
    })
  }

  async function callerOfTree(treeId) {
    let caller = callersByTree.get(treeId)
    if (caller !== undefined) return caller
    try {
      caller = typeof host.treeCaller === 'function' ? await host.treeCaller(treeId) : undefined
    } catch {
      caller = undefined
    }
    if (caller !== undefined && caller !== null) callersByTree.set(treeId, caller)
    return caller
  }

  function buildWatchdogNotice(record, anomaly, settings, autoStopAllowed) {
    const minutes = Math.max(1, Math.round(anomaly.elapsedMs / 60000))
    const lines = []
    if (anomaly.kind === 'same-tool') {
      lines.push(`[subagent-lite] Watchdog: delegation ${record.delegationId} has had the same tool (${anomaly.tool ?? 'unknown'}) dispatched for about ${minutes} minute(s) with no visible progress.`)
    } else {
      lines.push(`[subagent-lite] Watchdog: delegation ${record.delegationId} has shown no visible progress for about ${minutes} minute(s).`)
    }
    lines.push(`Execution ${record.execution.id ?? 'unknown'}; member ${record.member.name ?? 'unknown'}; child session ${record.childSessionId ?? 'unknown'}; status ${record.status}.`)
    lines.push('Recognized waits (approval, user answer, teammate wait) are excluded, so a normal wait is never reported as stalled.')
    if (settings.watchdogAutoStopEnabled !== true) {
      lines.push('Nothing was stopped: auto-stop is off (it is off by default). Next: inspect the member with send_message or AgentControl result; stop it explicitly with AgentControl stop if it is stuck.')
    } else if (autoStopAllowed !== true) {
      lines.push('Nothing was stopped: the host monitoring signals are insufficient for this execution, so Watchdog never auto-stops it. Next: inspect it and stop it explicitly if needed.')
    } else {
      lines.push(`Auto-stop is enabled: if this execution is still stalled after at least ${Math.round(settings.watchdogAutoStopMinWaitMs / 60000)} more minute(s) and ${settings.watchdogAutoStopChecks} further check(s), Watchdog requests a stop. Any progress, a new execution, or insufficient evidence cancels that.`)
    }
    return boundText(lines.join('\n'), LIMITS.NOTIFICATION_MAX)
  }

  /** Request a stop only when the auto-stop gate is fully satisfied. */
  async function maybeAutoStop({ record, settings, autoStopAllowed, anomaly }) {
    if (settings.watchdogAutoStopEnabled !== true) return
    if (autoStopAllowed !== true) return
    const at = now()
    if (!autoStopDue({ watchdog: record.watchdog, executionId: record.execution.id, at, settings })) return
    if (anomaly === null || anomaly === undefined) return
    const treeId = record.treeId
    const key = delegationKey(treeId, record.delegationId)
    const caller = await callerOfTree(treeId)
    if (caller === undefined) return
    // Called while holding the tree lock: re-read, re-verify the exact
    // execution, then request the stop through the normal stop path.
    let current
    try {
      current = await store.read(TABLES.delegations, key)
    } catch {
      return
    }
    if (current === undefined || current === null) return
    // Evidence must still prove this exact execution is the stalled one.
    if (current.execution.id !== record.execution.id) return
    if (current.status !== STATUS.RUNNING) return
    if (isRecoveryGated(current)) return
    const watchdog = current.watchdog ?? emptyWatchdogBlock()
    if (!autoStopDue({ watchdog, executionId: current.execution.id, at, settings })) return
    const withRequest = structuredClone(current)
    appendEvidence(withRequest, {
      kind: 'watchdog-auto-stop',
      at,
      reason: 'watchdog-auto-stop',
      callerScope: 'lite',
      ref: anomaly.kind,
    })
    withRequest.watchdog = { ...watchdog, stopRequest: { at } }
    withRequest.updatedAt = at
    try {
      await store.write(TABLES.delegations, key, withRequest)
    } catch (error) {
      log('warn', `subagent-lite: could not record the Watchdog auto-stop for ${current.delegationId}`, error)
      return
    }
    // A Watchdog-requested stop is marked durably on stop.requestedBy; when end
    // evidence arrives as an abnormal stop it goes through the T05 task-return
    // seam (see settleExecution).
    await stopExecutionLocked({
      record: withRequest,
      key,
      caller,
      executionId: current.execution.id,
      by: 'watchdog',
    })
  }


  // ---- Stop-confirmation escalation (T07) ---------------------------------

  /** Arm the single 5-minute escalation reminder for one stop request. */
  async function armStopEscalation(record) {
    if (disposed) return
    const stop = record.stop
    if (stop === null || stop === undefined) return
    const settings = await readSettings()
    const token = `${record.treeId}|${record.delegationId}|${record.execution.id}|${stop.requestedAt}`
    if (escalationTimers.has(token)) return
    const dueAt = stop.requestedAt + settings.stopEscalationMs
    const cancel = schedule(() => {
      escalationTimers.delete(token)
      Promise.resolve()
        .then(() => fireStopEscalation(record.treeId, record.delegationId, record.execution.id, stop.requestedAt))
        .catch(error => log('warn', `subagent-lite: stop escalation for ${record.delegationId} failed`, error))
    }, Math.max(0, dueAt - now()))
    escalationTimers.set(token, { cancel, dueAt })
  }

  async function fireStopEscalation(treeId, delegationId, executionId, requestedAt) {
    if (disposed) return
    const key = delegationKey(treeId, delegationId)
    await withTreeLock(treeId, async () => {
      let record
      try {
        record = await store.read(TABLES.delegations, key)
      } catch {
        return
      }
      if (record === undefined || record === null) return
      if (record.status !== STATUS.STOPPING) return
      if (record.execution.id !== executionId) return
      const stop = record.stop
      if (stop === null || stop === undefined || stop.executionId !== executionId || stop.requestedAt !== requestedAt) return
      const watchdog = record.watchdog ?? emptyWatchdogBlock()
      if (watchdog.escalation !== null && watchdog.escalation !== undefined
        && watchdog.escalation.executionId === executionId) return
      const at = now()
      const next = structuredClone(record)
      next.watchdog = { ...watchdog, executionId, escalation: { at, executionId } }
      next.updatedAt = at
      appendEvidence(next, {
        kind: 'stop-escalation',
        at,
        reason: 'stop-confirmation-escalated',
        callerScope: 'lite',
        ref: executionId,
      })
      try {
        await store.write(TABLES.delegations, key, next)
      } catch (error) {
        log('warn', `subagent-lite: could not record the stop escalation for ${delegationId}`, error)
        return
      }
      const caller = await callerOfTree(treeId)
      if (caller === undefined) return
      const minutes = Math.max(1, Math.round((at - requestedAt) / 60000))
      const lines = [
        `[subagent-lite] Stop escalation: delegation ${delegationId} is still stopping ${minutes} minute(s) after the stop request (execution ${executionId}, member ${record.member.name ?? 'unknown'}).`,
        'This reminder is not end evidence: capacity and task ownership stay with this execution, no task was returned, and no new execution was dispatched.',
      ]
      if (isRecoveryGated(record)) {
        lines.push('This record came from before a restart and is waiting for the Lead to verify it with AgentControl resume confirm:true; the stop escalation is sent once and never duplicates.')
      }
      lines.push(`Next: check the host member/session and confirm whether execution ${executionId} ended; end evidence settles it by the real outcome (a real success still counts as success).`)
      const text = boundText(lines.join('\n'), LIMITS.NOTIFICATION_MAX)
      try {
        await host.notifyLead(caller, text)
      } catch (error) {
        log('warn', `subagent-lite: could not deliver the stop escalation for ${delegationId}`, error)
      }
    })
  }

  /** Backstop used by the Watchdog tick if a stop timer was lost. */
  async function checkStopEscalations(settings) {
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch {
      return
    }
    for (const record of all) {
      if (record.status !== STATUS.STOPPING) continue
      const stop = record.stop
      if (stop === null || stop === undefined) continue
      const watchdog = record.watchdog ?? emptyWatchdogBlock()
      if (watchdog.escalation !== null && watchdog.escalation !== undefined
        && watchdog.escalation.executionId === record.execution.id) continue
      if (now() - stop.requestedAt < settings.stopEscalationMs) continue
      await fireStopEscalation(record.treeId, record.delegationId, record.execution.id, stop.requestedAt)
    }
  }

  async function stop(input, caller, scope = 'lead') {
    assertLead(caller, 'stop executions')
    const treeId = caller.rootId
    return withTreeLock(treeId, async () => {
      const record = await loadRecord(treeId, input.delegationId, 'stop')
      if (input.executionId === undefined || input.executionId === null) {
        throw new LiteError('INVALID_ARGUMENT', 'stop requires execution_id: it targets one specific active execution, for example {"action":"stop","delegation_id":"d-1","execution_id":"r-1-1"}. Nothing was changed.')
      }
      const key = delegationKey(treeId, record.delegationId)
      const outcome = await stopExecutionLocked({ record, key, caller, executionId: input.executionId, by: scope })
      if (outcome.state === 'stale') {
        throw new LiteError('STALE_EXECUTION', `Execution ${input.executionId} is not the current execution of delegation ${record.delegationId} (current: ${record.execution.id ?? 'none'}). Nothing was stopped and no newer execution or other member was affected.`)
      }
      if (outcome.state === 'stale-run') {
        throw new LiteError('STALE_EXECUTION', `Execution ${input.executionId} of delegation ${record.delegationId} is no longer the child's current native run (now ${outcome.observedRunId ?? 'unknown'}); a newer run started, so the stop was NOT sent and nothing was stopped. Target the current execution or leave the newer run alone.`)
      }
      if (outcome.state === 'storage-failed') {
        throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the stop request for ${record.delegationId} (${describeError(outcome.error)}); the host interrupt was not sent.`, { cause: outcome.error })
      }
      if (outcome.state === 'interrupt-failed') {
        throw new LiteError('INTERRUPT_FAILED', `The host rejected the stop request for execution ${input.executionId}: ${describeError(outcome.error)}. Nothing was stopped.`, { cause: outcome.error })
      }
      if (outcome.state === 'already-stopping') {
        return stopReceipt(record, 'stopping', `Stop was already requested for execution ${input.executionId}; it is still stopping and end evidence has not arrived. Capacity and ownership remain with this execution.`)
      }
      if (outcome.state === 'not-running') {
        throw new LiteError('NOT_RUNNING', `Delegation ${record.delegationId} is ${record.status}; there is no running execution ${input.executionId} to stop. Nothing was changed.`)
      }
      return stopReceipt(outcome.record, 'stopping', `Stop requested for execution ${input.executionId} of delegation ${record.delegationId}. A successful interrupt request is not end evidence: it remains stopping and keeps capacity and ownership until the host confirms the execution ended.`)
    })
  }

  function stopReceipt(record, state, message) {
    const receipt = {
      action: 'stop',
      state,
      delegation_id: record.delegationId,
      status: record.status,
      execution_id: record.execution.id,
      next_actor: nextActorOf(record.status),
      lifetime: record.lifetime,
      message,
    }
    if (record.member.name !== null) receipt.member_name = record.member.name
    if (record.childSessionId !== null) receipt.child_session_id = record.childSessionId
    return receipt
  }

  async function accept(input, caller) {
    assertLead(caller, 'accept results')
    const treeId = caller.rootId
    if (!Number.isInteger(input.resultVersion)) {
      throw new LiteError('INVALID_ARGUMENT', 'accept requires result_version matching the latest successful result, for example {"action":"accept","delegation_id":"d-1","result_version":1}.')
    }
    return withTreeLock(treeId, async () => {
      const record = await loadRecord(treeId, input.delegationId, 'accept')
      const key = delegationKey(treeId, record.delegationId)
      if (record.acceptance !== null && record.acceptance !== undefined
        && record.acceptance.resultVersion === input.resultVersion
        && (record.status === STATUS.ACCEPTED_RESULT || record.status === STATUS.IN_RETENTION || record.status === STATUS.RECLAIMED)) {
        return acceptReceipt(record, 'accepted', `Result version ${requestedVersionOr(input, record)} of delegation ${record.delegationId} was already accepted; nothing changed and the acceptance time is unchanged.`)
      }
      if (record.result.version !== input.resultVersion) {
        throw new LiteError('STALE_RESULT_VERSION', `Delegation ${record.delegationId} has result version ${record.result.version}; result version ${input.resultVersion} is stale and cannot be accepted. A newer execution or result exists. Nothing changed.`)
      }
      if (record.result.outcome !== 'success') {
        throw new LiteError('RESULT_NOT_SUCCESS', `Delegation ${record.delegationId} has a failure result (${record.result.stopReason ?? 'unknown'}); it cannot be accepted. Use close for a temporary failure, or investigate with result.`)
      }
      if (record.status !== STATUS.PENDING_ACCEPTANCE) {
        throw new LiteError('ACTIVE_EXECUTION', `Delegation ${record.delegationId} is ${record.status}; its result cannot be accepted while another execution is active. Nothing changed.`)
      }
      const at = now()
      const settings = await readSettings()
      const leadSteps = await readLeadStepCounter(treeId)
      const accepted = applyTransition(record, {
        to: STATUS.ACCEPTED_RESULT,
        at,
        reason: 'result-accepted',
        callerScope: 'lead',
        evidence: { kind: 'acceptance', ref: String(input.resultVersion) },
      }).record
      accepted.acceptance = { resultVersion: input.resultVersion, acceptedAt: at, acceptedBy: 'lead' }
      accepted.retention = {
        ...retentionBaseline(record, { at, minLeadSteps: retentionMinOf(settings), leadSteps }),
        acceptedAt: at,
      }
      // Both conditions now hold? Then this temporary delegation is logically
      // reclaimed immediately; otherwise it enters the explicit retention
      // state the spec names (`in-retention`) instead of staying `accepted-result`.
      // Persistent agents are never auto-reclaimed and carry no retention
      // phase, so they stay `accepted-result`; a temporary result waiting out
      // its minimum retention is expressed as `in-retention`.
      const acceptedReviewed = accepted.lifetime !== 'temporary'
        ? accepted
        : reclaimDecision(accepted, leadSteps).reclaim === true
          ? accepted
          : enterRetention(accepted, { at })
      const acceptedFinal = await reclaimOnReview(acceptedReviewed, { at, leadSteps, reason: 'accepted-and-retention-elapsed' })
      try {
        await store.write(TABLES.delegations, key, acceptedFinal)
      } catch (error) {
        throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the acceptance of delegation ${record.delegationId} (${describeError(error)}); nothing changed.`, { cause: error })
      }
      if (acceptedFinal.status === STATUS.RECLAIMED) {
        return acceptReceipt(acceptedFinal, 'accepted', `Delegation ${record.delegationId} result version ${input.resultVersion} accepted. Its minimum retention had already elapsed, so it is now logically reclaimed: it leaves the active view while the native session, history and failure evidence remain.`)
      }
      return acceptReceipt(acceptedFinal, 'accepted', `Delegation ${record.delegationId} result version ${input.resultVersion} accepted. Acceptance is recorded; the native teams board was not changed. The delegation stays in its minimum retention until the Lead-step threshold elapses.`)
    })
  }

  function acceptReceipt(record, state, message) {
    return {
      action: 'accept',
      state,
      delegation_id: record.delegationId,
      status: record.status,
      outcome: 'success',
      result_version: record.result.version,
      accepted_version: acceptedVersionOf(record),
      next_actor: nextActorOf(record.status),
      lifetime: record.lifetime,
      member_name: record.member.name,
      child_session_id: record.childSessionId,
      execution_id: record.execution.id,
      message,
    }
  }

  function acceptedVersionOf(record) {
    return record.acceptance?.resultVersion ?? record.result.version
  }

  function requestedVersionOr(input, record) {
    return Number.isInteger(input.resultVersion) ? input.resultVersion : record.result.version
  }

  async function closeDelegation(input, caller) {
    assertLead(caller, 'close failed delegations')
    const treeId = caller.rootId
    return withTreeLock(treeId, async () => {
      const record = await loadRecord(treeId, input.delegationId, 'close')
      const key = delegationKey(treeId, record.delegationId)
      const requestedVersion = Number.isInteger(input.resultVersion) ? input.resultVersion : record.result.version
      if (record.closure !== null && record.closure !== undefined && record.closure.resultVersion === requestedVersion) {
        return closeReceipt(record, 'closed', `Delegation ${record.delegationId} was already closed for result version ${requestedVersion}; nothing changed, and the failure diagnostic and native session reference remain.`)
      }
      if (record.lifetime !== 'temporary') {
        throw new LiteError('PERSISTENT_NOT_CLOSABLE', `Delegation ${record.delegationId} is persistent; close is only for a temporary delegation whose final outcome has no successful result. Nothing changed.`)
      }
      if (record.status === STATUS.CLOSED) {
        if ((record.closure === null || record.closure === undefined)
          && record.cancelled !== undefined && record.cancelled !== null) {
          throw new LiteError('NOT_CLOSABLE', `Delegation ${record.delegationId} was cancelled before dispatch; it has no failure result to close. Nothing changed.`)
        }
        throw new LiteError('STALE_RESULT_VERSION', `Delegation ${record.delegationId} is already closed for result version ${record.closure?.resultVersion ?? 'unknown'}; result version ${requestedVersion} is stale and cannot be closed again. Nothing changed.`)
      }
      if (record.result.version !== requestedVersion) {
        throw new LiteError('STALE_RESULT_VERSION', `Delegation ${record.delegationId} has result version ${record.result.version}; result version ${requestedVersion} is stale and cannot be closed. Nothing changed.`)
      }
      if (record.status !== STATUS.FAILED || record.result.outcome !== 'failure') {
        throw new LiteError('NOT_CLOSABLE', `Delegation ${record.delegationId} is ${record.status}${record.result.outcome === 'success' ? ' with a successful result' : ''}; close is only for a temporary failure, refusal, output-limit, or step-budget-exhausted result with no successful result. Nothing changed.`)
      }
      // A success from an earlier execution whose result was superseded by the
      // latest failure can no longer be accepted (accept only ever targets the
      // latest result version), so it must not trap the failure forever. It is
      // kept in execution.history and named on the closure; the failure itself
      // is never rewritten as success and no board call is made.
      const supersededSuccesses = (record.execution.history ?? [])
        .filter(entry => entry.outcome === 'success')
        .map(entry => entry.resultVersion)
        .filter(version => Number.isInteger(version))
      const at = now()
      const settings = await readSettings()
      const leadSteps = await readLeadStepCounter(treeId)
      const closed = applyTransition(record, {
        to: STATUS.CLOSED,
        at,
        reason: 'temporary-failure-closed',
        callerScope: 'lead',
        evidence: { kind: 'closure', ref: String(requestedVersion) },
      }).record
      closed.closure = {
        resultVersion: requestedVersion,
        closedAt: at,
        reason: 'temporary-failure',
        stopReason: closed.result.stopReason ?? null,
        diagnostic: closed.result.diagnostic ?? null,
        childSessionId: closed.childSessionId,
        ...(supersededSuccesses.length === 0 ? {} : { supersededSuccessVersions: supersededSuccesses }),
      }
      closed.retention = {
        ...retentionBaseline(record, { at, minLeadSteps: retentionMinOf(settings), leadSteps }),
        closedAt: at,
      }
      closed.waitReason = null
      const closedReviewed = reclaimDecision(closed, leadSteps).reclaim === true
        ? closed
        : enterRetention(closed, { at })
      const closedFinal = await reclaimOnReview(closedReviewed, { at, leadSteps, reason: 'closed-and-retention-elapsed' })
      try {
        await store.write(TABLES.delegations, key, closedFinal)
      } catch (error) {
        throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the closure of delegation ${record.delegationId} (${describeError(error)}); nothing changed.`, { cause: error })
      }
      if (closedFinal.status === STATUS.RECLAIMED) {
        return closeReceipt(closedFinal, 'closed', `Delegation ${record.delegationId} closed for result version ${requestedVersion}. The real failure (${closedFinal.result.stopReason ?? 'unknown'}) and diagnostic are preserved; its minimum retention had already elapsed, so it is now logically reclaimed and leaves the active view (the native failed session ${closedFinal.childSessionId ?? 'none'} remains openable). Close did not complete or return any teams task.`)
      }
      return closeReceipt(closedFinal, 'closed', `Delegation ${record.delegationId} closed for result version ${requestedVersion}. The real failure (${closedFinal.result.stopReason ?? 'unknown'}) and diagnostic are preserved, the native failed session ${closedFinal.childSessionId ?? 'none'} remains openable, and close itself did not complete or return any teams task. The delegation stays in its minimum retention until the Lead-step threshold elapses.`)
    })
  }

  function closeReceipt(record, state, message) {
    const receipt = {
      action: 'close',
      state,
      delegation_id: record.delegationId,
      status: record.status,
      outcome: record.result.outcome ?? 'failure',
      result_version: record.result.version,
      closed_version: record.closure?.resultVersion ?? record.result.version,
      next_actor: nextActorOf(record.status),
      lifetime: record.lifetime,
      message,
    }
    if (record.result.stopReason !== null) receipt.stop_reason = record.result.stopReason
    if (record.result.diagnostic !== null) receipt.diagnostic = record.result.diagnostic
    if (record.member.name !== null) receipt.member_name = record.member.name
    if (record.childSessionId !== null) receipt.child_session_id = record.childSessionId
    if (record.execution.id !== null) receipt.execution_id = record.execution.id
    return receipt
  }

  // ---- Native evidence correlation ---------------------------------------

  function noteNativeStart(info) {
    if (info === null || typeof info !== 'object' || typeof info.id !== 'string') return
    rememberNativeStart(info)
    rememberMemberRun(info)
    const token = pendingRunBind.get(info.id)
    if (token !== undefined && typeof info.runId === 'string') {
      pendingRunBind.delete(info.id)
      boundRuns.set(token, info.runId)
      Promise.resolve()
        .then(() => persistRunBinding(token, info))
        .catch(error => log('warn', 'subagent-lite: could not persist the native run binding', error))
    }
  }

  async function persistRunBinding(token, info) {
    const parts = token.split('|')
    if (parts.length < 3) return
    const treeId = parts[0]
    const delegationId = parts[1]
    const executionId = parts[2]
    await withTreeLock(treeId, async () => {
      const key = delegationKey(treeId, delegationId)
      let record
      try {
        record = await store.read(TABLES.delegations, key)
      } catch {
        return
      }
      if (record === undefined || record === null) return
      if (record.childSessionId !== info.id) return
      if (record.execution.id !== executionId) return
      if (record.execution.nativeRunId !== null && record.execution.nativeRunId !== undefined) return
      const next = structuredClone(record)
      next.execution = { ...next.execution, nativeRunId: info.runId }
      next.updatedAt = now()
      try {
        await store.write(TABLES.delegations, key, next)
      } catch (error) {
        log('warn', `subagent-lite: could not record the native run id for ${delegationId}`, error)
      }
    })
  }

  /**
   * Correlate native `subagent/end` evidence. The run must match the current
   * execution's bound run id (from start or `subagent/start`); an unmatched or
   * stale end is ignored and can never settle a newer execution.
   */
  async function noteNativeEnd(info, snapshot) {
    if (info === null || typeof info !== 'object' || typeof info.id !== 'string' || typeof info.runId !== 'string') return
    rememberEndSnapshot(info.id, info.runId, snapshot)
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch {
      return
    }
    const records = all.filter(record => record.childSessionId === info.id)
    const activeStatuses = [STATUS.STARTING, STATUS.RUNNING, STATUS.STOPPING, STATUS.WAITING_LEAD]
    let owned = null
    for (const record of records) {
      const token = tokenOf(record.treeId, record.delegationId, record.execution.id)
      const expectedRun = record.execution.nativeRunId ?? boundRuns.get(token) ?? null
      if (expectedRun !== null && expectedRun === info.runId) {
        owned = { record, treeId: record.treeId, key: delegationKey(record.treeId, record.delegationId), token }
        break
      }
      if (expectedRun === null && activeStatuses.includes(record.status)) {
        owned = { record, treeId: record.treeId, key: delegationKey(record.treeId, record.delegationId), token }
        break
      }
    }
    if (owned !== null) {
      const { treeId, key, token } = owned
      await withTreeLock(treeId, async () => {
        let record
        try {
          record = await store.read(TABLES.delegations, key)
        } catch {
          return
        }
        if (record === undefined || record === null) return
        if (record.childSessionId !== info.id) return
        if (record.execution.id === null || record.execution.id === undefined) return
        const currentToken = tokenOf(treeId, record.delegationId, record.execution.id)
        const expectedRun = record.execution.nativeRunId ?? boundRuns.get(currentToken) ?? null
        if (expectedRun === null || expectedRun !== info.runId) return
        nativeEnds.set(currentToken, info)
        const settleOutcome = { ok: true, result: { stopReason: info.stopReason, output: info.lastAssistantMessage ?? [] } }
        if (record.status === STATUS.WAITING_LEAD && record.handoff !== null && record.handoff !== undefined && record.handoff.executionId === record.execution.id) {
          await settleExecution({
            treeId,
            key,
            delegationId: record.delegationId,
            executionId: record.execution.id,
            fallback: record,
            caller: callersByTree.get(treeId),
            outcome: settleOutcome,
          })
          boundRuns.delete(currentToken)
          return
        }
        if (record.status === STATUS.STOPPING) {
          const settled = await settleExecution({
            treeId,
            key,
            delegationId: record.delegationId,
            executionId: record.execution.id,
            fallback: record,
            caller: callersByTree.get(treeId),
            outcome: settleOutcome,
          })
          if (settled !== null) resolveWaiter(currentToken, settled)
          boundRuns.delete(currentToken)
          return
        }
        if ((record.status === STATUS.RUNNING || record.status === STATUS.STARTING) && !watched.has(currentToken)) {
          // No activation watcher owns this execution (cold resume via
          // sendMessage, or a resumed process): the native end is the settle path.
          const settled = await settleExecution({
            treeId,
            key,
            delegationId: record.delegationId,
            executionId: record.execution.id,
            fallback: record,
            caller: callersByTree.get(treeId),
            outcome: settleOutcome,
          })
          if (settled !== null) resolveWaiter(currentToken, settled)
          boundRuns.delete(currentToken)
        }
      })
      schedulePump(treeId)
      return
    }
    await observeExternalEnd(info, records, takeEndSnapshot(info.id, info.runId))
    schedulePumpAll()
  }

  /**
   * A member end that is not the current Lite execution: third-party members
   * (no Lite record) and stale old runs of a Lite member. Global governance
   * observes the same terminal failures; a newer execution skips old tasks.
   */
  async function observeExternalEnd(info, records, snapshot) {
    let treeId
    let caller
    if (records.length > 0) {
      treeId = records[0].treeId
      caller = callersByTree.get(treeId)
    }
    if (caller === undefined) {
      let resolved
      try {
        resolved = typeof host.resolveMemberTree === 'function' ? host.resolveMemberTree(info) : undefined
      } catch {
        resolved = undefined
      }
      if (resolved !== undefined && resolved !== null) {
        treeId = resolved.treeId
        caller = resolved.caller
      }
    }
    if (treeId === undefined) return
    if (caller === undefined) {
      try {
        caller = typeof host.treeCaller === 'function' ? await host.treeCaller(treeId) : undefined
      } catch {
        caller = undefined
      }
    }
    if (caller === undefined) return
    callersByTree.set(treeId, caller)
    const stopReason = typeof info.stopReason === 'string' ? info.stopReason : ''
    const failureKind = terminalFailureKindOf(stopReason)
    if (failureKind === null && stopReason !== 'completed') return
    const memberName = records[0]?.member?.name ?? null
    await withTreeLock(treeId, async () => {
      const board = snapshot ?? await readBoardTasks(caller)
      if (board.available !== true || board.enabled !== true) return
      if (failureKind !== null) {
        await runReconciliation({
          treeId,
          caller,
          memberSessionId: info.id,
          memberName,
          failedRunId: info.runId,
          executionId: null,
          failureKind,
          stopReason,
          source: 'native',
          record: undefined,
          snapshot,
          notify: true,
        })
        return
      }
      // Normal end of a third-party / stale execution: remind once, never
      // auto-complete or return. A newer execution means this is old evidence.
      if (newerRunExists(info.id, info.runId)) return
      const open = board.tasks.filter(task => task.ownerId === info.id && task.status === 'in_progress')
      if (open.length === 0) return
      const token = `normal|${treeId}|${info.id}|${info.runId}`
      if (blockedWorkReports.has(token)) return
      rememberBoundedToken(blockedWorkReports, token, BLOCKED_REPORT_LIMIT)
      const detail = open.map(task => `${task.id}@r${task.revision ?? '?'}`).join(', ')
      const text = boundText(
        `[subagent-lite] Member ${memberName ?? info.id} (session ${info.id}) ended normally, but still owns in-progress task(s): ${detail}. Nothing was auto-completed or returned; review the board and complete, reassign or resume explicitly.`,
        LIMITS.NOTIFICATION_MAX,
      )
      try {
        await host.notifyLead(caller, text)
      } catch (error) {
        log('warn', `subagent-lite: could not deliver the normal-end open-task reminder for member ${info.id}`, error)
      }
    })
  }

  /**
   * Native Teams board changes are appended as `team/task` / `team/mode`
   * session events on the tree root's session. They are pump triggers, not
   * delegation authority: Lite re-reads the board itself.
   */
  function noteSessionEvent(session, event) {
    if (event === null || event === undefined || typeof event !== 'object') return
    if (event.type === 'team/task' || event.type === 'team/mode') {
      let treeId = session?.id ?? session?.header?.id
      if (typeof treeId !== 'string' || treeId === '') return
      if (!callersByTree.has(treeId)) {
        // The event's session id is the board root's session; map it to the
        // tree id (root agent id) when they differ on the host.
        for (const [key, caller] of callersByTree) {
          if (caller?.root?.id === treeId || caller?.root?.session?.id === treeId) {
            treeId = key
            break
          }
        }
      }
      schedulePump(treeId)
      return
    }
    // T07 progress signals: Lead steps feed retention; child session events
    // feed the Watchdog (assistant messages, tool dispatch/result, steps).
    const sessionId = session?.id ?? session?.header?.id
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (event.type === 'step/end' && isLeadSession(session)) {
      noteLeadStep(session)
      return
    }
    noteChildSessionEvent(session, event)
  }

  /** A tree root (Lead) session, not a subagent session. */
  function isLeadSession(session) {
    const header = session?.header
    if (header === null || header === undefined || typeof header !== 'object') return false
    if (header.origin === 'subagent') return false
    if (header.parentSession !== undefined && header.parentSession !== null) return false
    return true
  }

  /** Fallback path for step/end on a root session (Lead step counting). */
  function noteLeadStepFallback(session, event) {
    if (event?.type === 'step/end' && isLeadSession(session)) noteLeadStep(session)
  }

  /**
   * Record and report a blocked old work attempt (task authorization lost:
   * returned, reassigned, completed, unverifiable or a late native wake).
   * Never reclaims the task, clears the native inbox, or retries work.
   */
  async function noteTaskAuthorizationLost(info) {
    if (!isRecord(info) || typeof info.memberSessionId !== 'string' || info.memberSessionId === '') {
      return { recorded: false, notified: false }
    }
    const memberSessionId = info.memberSessionId
    const at = now()
    const code = typeof info.code === 'string' && info.code !== '' ? info.code : 'TASK_AUTHORIZATION_LOST'
    const reason = returnReason(info.reason ?? 'the task authorization ended')
    let all = []
    try {
      all = await store.list(TABLES.delegations)
    } catch {
      all = []
    }
    let records = all.filter(record => record.childSessionId === memberSessionId
      && (typeof info.treeId !== 'string' || info.treeId === '' || record.treeId === info.treeId))
    if (records.length === 0) records = all.filter(record => record.childSessionId === memberSessionId)
    const treeId = typeof info.treeId === 'string' && info.treeId !== '' ? info.treeId : (records[0]?.treeId ?? null)
    const recordFor = records.find(record => record.task?.teamTaskId === info.taskId) ?? records[0] ?? null
    if (recordFor !== null) {
      const key = delegationKey(recordFor.treeId, recordFor.delegationId)
      await withTreeLock(recordFor.treeId, async () => {
        let record
        try {
          record = await store.read(TABLES.delegations, key)
        } catch {
          return
        }
        if (record === undefined || record === null) return
        const taskId = typeof info.taskId === 'string' && info.taskId !== '' ? info.taskId : (record.task.teamTaskId ?? 'unknown')
        const blocks = Array.isArray(record.taskBlocks) ? record.taskBlocks : []
        const already = blocks.some(block => block.taskId === taskId && block.code === code)
        const next = structuredClone(record)
        if (!already) {
          next.taskBlocks = [...blocks, { taskId, at, reason, code, source: info.source ?? 'execution' }].slice(-TASK_BLOCKS_KEEP)
          appendEvidence(next, {
            kind: 'task-work-blocked',
            at,
            reason: 'task-work-blocked',
            callerScope: 'subagent',
            ref: taskId,
          })
        }
        next.updatedAt = at
        try {
          await store.write(TABLES.delegations, key, next)
        } catch (error) {
          log('warn', `subagent-lite: could not record the blocked task work for ${record.delegationId}`, error)
        }
      })
    }
    const token = `blocked|${treeId ?? 'unknown'}|${memberSessionId}|${info.taskId ?? 'unknown'}|${code}`
    if (blockedWorkReports.has(token)) return { recorded: recordFor !== null, notified: false }
    rememberBoundedToken(blockedWorkReports, token, BLOCKED_REPORT_LIMIT)
    let caller = treeId !== null ? callersByTree.get(treeId) : undefined
    if (caller === undefined && treeId !== null && typeof host.treeCaller === 'function') {
      try {
        caller = await host.treeCaller(treeId)
      } catch {
        caller = undefined
      }
    }
    if (caller === undefined) return { recorded: recordFor !== null, notified: false }
    callersByTree.set(treeId, caller)
    const text = boundText(
      `[subagent-lite] Blocked old work for member ${memberSessionId} (session id): team task ${info.taskId ?? 'unknown'} is no longer authorized (${reason}${code ? `; ${code}` : ''}). No business tool ran, the task was not reclaimed, and the native inbox was not cleared. Review the blocked wake; resume the member only if the work is still authorized.`,
      LIMITS.NOTIFICATION_MAX,
    )
    try {
      await host.notifyLead(caller, text)
      return { recorded: recordFor !== null, notified: true }
    } catch (error) {
      log('warn', `subagent-lite: could not report the blocked task work for member ${memberSessionId}`, error)
      return { recorded: recordFor !== null, notified: false }
    }
  }

  /**
   * T07 seam: reconcile a confirmed terminal member failure. Watchdog calls
   * this after end evidence confirms an abnormal stop; failureKind must be a
   * terminal kind (for example "watchdog-stop-confirmed") and runId or
   * executionId lets Lite rule out a newer execution. Returns the itemized
   * report; duplicate triggers for the same run/execution are deduped.
   */
  async function triggerTerminalFailure(request) {
    if (!isRecord(request)) {
      throw new LiteError('INVALID_ARGUMENT', 'triggerTerminalFailure requires an object with memberSessionId, failureKind, and runId or executionId.')
    }
    const memberSessionId = request.memberSessionId
    if (typeof memberSessionId !== 'string' || memberSessionId === '') {
      throw new LiteError('INVALID_ARGUMENT', 'triggerTerminalFailure requires memberSessionId (the failed member session id).')
    }
    const failureKind = typeof request.failureKind === 'string' && request.failureKind !== ''
      ? request.failureKind
      : terminalFailureKindOf(request.stopReason)
    if (failureKind === null || !TERMINAL_FAILURE_KINDS.includes(failureKind)) {
      return {
        triggered: false,
        reason: 'not-a-terminal-failure-kind',
        memberSessionId,
        failureKind: failureKind ?? null,
      }
    }
    const runId = typeof request.runId === 'string' && request.runId !== '' ? request.runId : null
    const executionId = typeof request.executionId === 'string' && request.executionId !== '' ? request.executionId : null
    if (runId === null && executionId === null) {
      throw new LiteError('INVALID_ARGUMENT', 'triggerTerminalFailure requires runId or executionId so a newer execution can be ruled out before returning tasks.')
    }
    const stopReason = typeof request.stopReason === 'string' && request.stopReason !== '' ? request.stopReason : failureKind
    let treeId = typeof request.treeId === 'string' && request.treeId !== '' ? request.treeId : undefined
    let caller = treeId !== undefined ? callersByTree.get(treeId) : undefined
    let records = []
    try {
      records = (await store.list(TABLES.delegations)).filter(record => record.childSessionId === memberSessionId
        && (treeId === undefined || record.treeId === treeId))
    } catch {
      records = []
    }
    if (treeId === undefined) treeId = records[0]?.treeId
    if (treeId === undefined) {
      let resolved
      try {
        resolved = typeof host.resolveMemberTree === 'function'
          ? host.resolveMemberTree({ id: memberSessionId, runId, parentSessionId: request.parentSessionId })
          : undefined
      } catch {
        resolved = undefined
      }
      if (resolved !== undefined && resolved !== null) {
        treeId = resolved.treeId
        caller = caller ?? resolved.caller
      }
    }
    if (treeId === undefined) {
      return { triggered: false, reason: 'tree-unavailable', memberSessionId, failureKind }
    }
    if (caller === undefined) {
      try {
        caller = typeof host.treeCaller === 'function' ? await host.treeCaller(treeId) : undefined
      } catch {
        caller = undefined
      }
    }
    if (caller === undefined) {
      return { triggered: false, reason: 'caller-unavailable', treeId, memberSessionId, failureKind }
    }
    callersByTree.set(treeId, caller)
    return withTreeLock(treeId, async () => {
      const record = executionId !== null
        ? records.find(item => item.execution?.id === executionId) ?? null
        : records[0] ?? null
      const pendingClaimReturn = record !== null && record.taskClaim?.returnPending === true
      const result = await runReconciliation({
        treeId,
        caller,
        memberSessionId,
        memberName: record?.member?.name ?? null,
        failedRunId: runId,
        executionId,
        failureKind,
        stopReason,
        source: typeof request.source === 'string' && request.source !== '' ? request.source : 'watchdog',
        record: record ?? undefined,
        retryTag: pendingClaimReturn
          ? `claim|${treeId}|${record.delegationId}|${executionId ?? runId ?? 'x'}|${++retrySeq}`
          : null,
        notify: true,
      })
      if (result.deduped) {
        return { triggered: false, deduped: true, treeId, memberSessionId, failureKind }
      }
      let nextRecord = result.record
      if (pendingClaimReturn && nextRecord !== undefined && nextRecord !== null && nextRecord.taskClaim !== undefined && nextRecord.taskClaim !== null) {
        const replay = structuredClone(nextRecord)
        replay.taskClaim.returnPending = (result.report?.items ?? []).some(item => item.outcome === 'unverified')
        replay.updatedAt = now()
        nextRecord = replay
      }
      if (record !== null && nextRecord !== undefined && nextRecord !== null && nextRecord !== record) {
        try {
          await store.write(TABLES.delegations, delegationKey(treeId, record.delegationId), nextRecord)
        } catch (error) {
          log('warn', `subagent-lite: could not record the task return details for ${record.delegationId}`, error)
        }
      }
      return {
        triggered: true,
        treeId,
        memberSessionId,
        failureKind,
        stopReason,
        report: result.report,
      }
    })
  }

  // ---- Views --------------------------------------------------------------

  async function listRoles(caller) {
    assertLead(caller, 'query roles')
    let resolved
    try {
      const projectRoot = await host.projectRoot(caller)
      const facts = await host.roleFacts(caller, projectRoot)
      resolved = await roles.list({ caller, projectRoot, knownTools: facts.knownTools, knownSkills: facts.knownSkills })
    } catch (error) {
      throw new LiteError('ROLE_LOOKUP_FAILED', `Could not read the role catalog: ${describeError(error)}. Nothing was changed.`, { cause: error })
    }
    const all = resolved.roles
    const dedicated = all.filter(role => role.effective === true && role.source !== 'builtin')
    const builtin = all.filter(role => role.source === 'builtin')
    const unusable = all.filter(role => role.effective !== true && role.source !== 'builtin')
    const dedicatedLimit = Math.max(0, LIMITS.ROLE_LIST_MAX - builtin.length)
    const ordered = [
      ...dedicated.slice(0, dedicatedLimit),
      ...builtin,
      ...dedicated.slice(dedicatedLimit),
      ...unusable,
    ]
    const effectiveCount = dedicated.length + builtin.length
    const views = ordered.slice(0, LIMITS.ROLE_LIST_MAX).map(roleView)
    return {
      action: 'roles',
      state: 'ok',
      roles: views,
      total: all.length,
      truncated: all.length > views.length,
      message: `${effectiveCount} usable role(s) of ${all.length}. Prefer a dedicated role the user configured when it matches the work; an explicitly chosen role is never replaced with general-purpose. Role instructions are not included; choose an effective role by name and description.`,
    }
  }

  async function planContinuation({ caller, record, signal }) {
    const roleName = record?.role?.name
    if (typeof roleName !== 'string' || roleName === '') {
      throw new LiteError('ROLE_UNAVAILABLE', 'This delegation has no recorded role and cannot be continued safely.')
    }
    const source = record.role.source ?? 'builtin'
    let currentRoot
    try {
      currentRoot = await host.projectRoot(caller, signal)
    } catch (error) {
      throw new LiteError('PROJECT_CHANGED', `The current project could not be resolved for continuation: ${describeError(error)}`, { cause: error })
    }
    if (typeof record.role.projectRoot === 'string' && record.role.projectRoot !== '' && currentRoot !== record.role.projectRoot) {
      throw new LiteError('PROJECT_CHANGED', `This delegation was granted in project ${JSON.stringify(record.role.projectRoot)} but the tree now runs in ${JSON.stringify(currentRoot)}. It cannot be continued with the old role grant; resume it explicitly in the original project or create a new delegation.`)
    }
    const projectRoot = record.role.projectRoot ?? currentRoot
    const facts = await host.roleFacts(caller, projectRoot, signal)
    let resolved
    if (typeof roles.getForSource === 'function') {
      resolved = await roles.getForSource(roleName, {
        source,
        caller,
        projectRoot,
        signal,
        knownTools: facts.knownTools,
        knownSkills: facts.knownSkills,
      })
    } else {
      resolved = await roles.get(roleName, {
        caller,
        projectRoot,
        signal,
        knownTools: facts.knownTools,
        knownSkills: facts.knownSkills,
      })
    }
    const role = resolved.role
    if (role === undefined || role.available === false) {
      const reason = role?.reason ?? 'the latest definition is deleted, invalid, or no longer trusted'
      throw new LiteError('ROLE_UNAVAILABLE', `Role ${JSON.stringify(roleName)} cannot be continued: ${reason}. Nothing was resumed and the role was not switched to another definition.`)
    }
    let modelPlan
    try {
      modelPlan = await host.resolveModel({
        caller,
        role,
        model: record.request?.model ?? null,
        thinking: record.request?.thinking ?? null,
        signal,
      })
    } catch (error) {
      if (error instanceof LiteError) throw error
      throw new LiteError('MODEL_UNAVAILABLE', `Could not validate the model selection for continuation: ${describeError(error)}`, { cause: error })
    }
    const provider = record.request?.inheritContext === true ? 'fork' : 'spawn'
    // A continuation is delivered with `sendMessage` into the existing child
    // session, not with a new provider activation: a Fork-origin session can
    // resume even when no live fork provider remains. Only NEW Fork starts
    // require the fork provider (checked by resolveNewPlan / acceptance).
    if (typeof host.checkResume === 'function') {
      const resumeCapability = host.checkResume()
      if (resumeCapability !== null && resumeCapability.ok === false) {
        throw new LiteError(resumeCapability.code ?? 'CAPABILITY_UNAVAILABLE', resumeCapability.message ?? 'The host cannot continue an existing child session safely.')
      }
    }
    const grant = {
      tools: role.scope.tools.mode === 'inherit' ? null : new Set(role.scope.tools.names),
      skills: role.scope.skills.mode === 'inherit' ? null : new Set(role.scope.skills.names),
      maxSteps: role.max_steps ?? null,
      preloadSkills: role.preload_skills ?? [],
    }
    const preload = []
    for (const name of grant.preloadSkills) {
      const skill = await host.readSkill(name, caller, signal, projectRoot)
      if (skill === undefined) {
        throw new LiteError('ROLE_SKILL_UNAVAILABLE', `Preload skill ${JSON.stringify(name)} is not available; the continuation cannot be started safely.`)
      }
      preload.push({ name, content: skill.content })
    }
    return {
      role,
      projectRoot,
      provider,
      modelPlan,
      grant,
      preload,
      knownSkills: facts.knownSkills,
      knownTools: facts.knownTools ?? [],
    }
  }

  async function findOtherTree(treeId, delegationId) {
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch {
      return false
    }
    return all.some(record => record.delegationId === delegationId && record.treeId !== treeId)
  }

  async function delegationStatus(caller, delegationId) {
    assertLead(caller, 'query delegation status')
    const treeId = caller.rootId
    if (!startupReconciled) await reconcileStartup()
    if (delegationId !== undefined && delegationId !== null) {
      const record = await store.read(TABLES.delegations, delegationKey(treeId, delegationId))
      if (record === undefined) {
        if (await findOtherTree(treeId, delegationId)) {
          throw new LiteError('CROSS_TREE_DENIED', `Delegation ${delegationId} belongs to another agent tree. Delegations are visible only inside the tree where they were accepted; nothing was read.`)
        }
        throw new LiteError('DELEGATION_NOT_FOUND', `No delegation ${delegationId} exists in this agent tree. Use AgentControl {"action":"status"} to list this tree's delegations.`)
      }
      const view = {
        action: 'status',
        state: 'ok',
        delegation: statusView(record, await readLeadStepCounter(treeId)),
        message: `Delegation ${delegationId} is ${record.status}; next: ${nextActorOf(record.status)}.`,
      }
      const capabilities = capabilityView(capabilitySnapshot)
      const notices = [...(capabilities?.notices ?? []), ...recoveryNotices()].slice(0, 12)
      if (capabilities !== undefined) view.capabilities = capabilities
      view.notices = notices
      view.recovery_status = recoveryStatusView()
      return view
    }
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch (error) {
      throw new LiteError('STORAGE_READ_FAILED', `Could not read delegation status (${describeError(error)}).`)
    }
    const treeRecords = all.filter(record => record.treeId === treeId)
    // T07: a logically reclaimed delegation leaves the active view; its native
    // child session/history and failure evidence remain readable with status or
    // result addressed by delegation_id.
    const inTree = treeRecords.filter(record => record.status !== STATUS.RECLAIMED)
    const reclaimedCount = treeRecords.length - inTree.length
    inTree.sort((a, b) => delegationNumber(b.delegationId) - delegationNumber(a.delegationId))
    const leadSteps = await readLeadStepCounter(treeId)
    const shown = inTree.slice(0, LIMITS.STATUS_LIST_MAX)
    const listView = {
      action: 'status',
      state: 'ok',
      delegations: shown.map(record => statusView(record, leadSteps)),
      total: inTree.length,
      truncated: inTree.length > shown.length,
      ...(reclaimedCount > 0 ? { reclaimed_total: reclaimedCount } : {}),
      message: inTree.length === 0
        ? (reclaimedCount > 0
          ? `No active delegations remain; ${reclaimedCount} logically reclaimed delegation(s) keep their native sessions and history (query one by delegation_id).`
          : 'No delegations exist in this agent tree yet.')
        : `${inTree.length} active delegation(s) in this tree${inTree.length > shown.length ? `; showing the newest ${shown.length}` : ''}${reclaimedCount > 0 ? `; ${reclaimedCount} reclaimed delegation(s) are outside the active view` : ''}.`,
    }
    const capabilities = capabilityView(capabilitySnapshot)
    const notices = [...(capabilities?.notices ?? []), ...recoveryNotices()].slice(0, 12)
    if (capabilities !== undefined) listView.capabilities = capabilities
    listView.notices = notices
    listView.recovery_status = recoveryStatusView()
    return listView
  }

  async function delegationResult(caller, delegationId) {
    assertLead(caller, 'read delegation results')
    if (delegationId === undefined || delegationId === null) {
      throw new LiteError('INVALID_ARGUMENT', 'result requires delegation_id, for example {"action":"result","delegation_id":"d-1"}. Use AgentControl {"action":"status"} to list this tree\'s delegation ids.')
    }
    const treeId = caller.rootId
    let record
    try {
      record = await store.read(TABLES.delegations, delegationKey(treeId, delegationId))
    } catch (error) {
      throw new LiteError('STORAGE_READ_FAILED', `Could not read delegation ${delegationId} (${describeError(error)}).`)
    }
    if (record === undefined) {
      if (await findOtherTree(treeId, delegationId)) {
        throw new LiteError('CROSS_TREE_DENIED', `Delegation ${delegationId} belongs to another agent tree. Delegations are visible only inside the tree where they were accepted; nothing was read.`)
      }
      return {
        action: 'result',
        delegation_id: delegationId,
        state: 'unavailable',
        message: `No delegation ${delegationId} exists in this agent tree, so no result is available.`,
      }
    }
    return resultView(record, await readLeadStepCounter(treeId))
  }

  // ---- Views --------------------------------------------------------------

  function taskReturnsView(record) {
    return (Array.isArray(record.taskReturns) ? record.taskReturns : []).slice(-20).map(item => ({ ...item }))
  }

  function openTasksView(record) {
    return (Array.isArray(record.openTasks) ? record.openTasks : []).slice(-20).map(item => ({ ...item }))
  }

  function taskBlocksView(record) {
    return (Array.isArray(record.taskBlocks) ? record.taskBlocks : []).slice(-10).map(item => ({ ...item }))
  }

  function taskClaimView(record) {
    if (record.taskClaim === undefined || record.taskClaim === null) return undefined
    const claim = record.taskClaim
    // Task-claim delivery keeps the same four-value vocabulary as prompts and
    // notifications: claiming = pending-delivery, claimed = received, failed =
    // explicit failure, unverified = delivery unknown.
    const delivery = claim.delivery !== undefined && claim.delivery !== null
      ? claim.delivery
      : claim.state === 'claimed' ? 'received'
        : claim.state === 'claiming' ? 'pending-delivery'
          : claim.state === 'unverified' ? 'unknown'
            : claim.state === 'failed' ? 'failed'
              : undefined
    return {
      state: claim.state,
      ...(delivery === undefined ? {} : { delivery }),
      ...(claim.code === undefined ? {} : { code: claim.code }),
      ...(claim.detail === undefined ? {} : { detail: claim.detail }),
      ...(claim.at === undefined ? {} : { at: claim.at }),
      ...(claim.revision === undefined || claim.revision === null ? {} : { revision: claim.revision }),
      ...(claim.ownerId === undefined || claim.ownerId === null ? {} : { ownerId: claim.ownerId }),
      ...(claim.persistence === undefined ? {} : { persistence: claim.persistence }),
      ...(claim.uncertain === true ? { uncertain: true } : {}),
      ...(claim.returnPending === true ? { returnPending: true } : {}),
    }
  }

  function identityFields(record) {
    const fields = { role: record.role.name, lifetime: record.lifetime }
    if (record.member.name !== null) fields.member_name = record.member.name
    if (record.childSessionId !== null) fields.child_session_id = record.childSessionId
    if (record.execution.id !== null) fields.execution_id = record.execution.id
    return fields
  }

  /** Bounded Watchdog/retention state for Lead views and T08. */
  function watchdogView(watchdog) {
    if (watchdog === null || watchdog === undefined) return undefined
    const view = {}
    if (watchdog.executionId !== null && watchdog.executionId !== undefined) view.execution_id = watchdog.executionId
    if (watchdog.progressAt !== null && watchdog.progressAt !== undefined) view.last_progress_at = watchdog.progressAt
    if (watchdog.waitKind !== null && watchdog.waitKind !== undefined) view.wait = watchdog.waitKind
    if (watchdog.alert !== null && watchdog.alert !== undefined) {
      view.alert = {
        kind: watchdog.alert.kind,
        at: watchdog.alert.at,
        since: watchdog.alert.since,
        ...(watchdog.alert.tool === undefined || watchdog.alert.tool === null ? {} : { tool: watchdog.alert.tool }),
      }
    }
    if (Number.isInteger(watchdog.rechecks) && watchdog.rechecks > 0) view.rechecks = watchdog.rechecks
    if (watchdog.stopRequest !== null && watchdog.stopRequest !== undefined) {
      view.auto_stop_requested_at = watchdog.stopRequest.at
    }
    if (watchdog.escalation !== null && watchdog.escalation !== undefined) {
      view.stop_escalated_at = watchdog.escalation.at
      view.stop_escalated_execution_id = watchdog.escalation.executionId
    }
    return Object.keys(view).length === 0 ? undefined : view
  }

  function statusView(record, leadSteps) {
    const view = {
      delegation_id: record.delegationId,
      role: record.role.name,
      lifetime: record.lifetime,
      status: record.status,
      next_actor: nextActorOf(record.status),
      next_step: nextStepOf(record.status),
      created_at: record.createdAt,
      updated_at: record.updatedAt,
    }
    if (record.member.name !== null) view.member_name = record.member.name
    if (record.childSessionId !== null) view.child_session_id = record.childSessionId
    if (record.execution.id !== null) view.execution_id = record.execution.id
    if (record.waitReason !== null) {
      view.wait_reason = record.waitReason.kind
      if (typeof record.waitReason.since === 'number') view.waiting_since = record.waitReason.since
      if (typeof record.waitReason.readyAt === 'number') view.ready_at = record.waitReason.readyAt
      if (typeof record.waitReason.reminderSentAt === 'number') view.reminder_sent_at = record.waitReason.reminderSentAt
    }
    if (record.frozen !== null && record.frozen !== undefined) {
      view.frozen_reason = record.frozen.reason
      view.frozen_code = record.frozen.code ?? undefined
      if (record.frozen.detail !== null && record.frozen.detail !== undefined) view.frozen_detail = record.frozen.detail
      view.frozen_since = record.frozen.since
    }
    if (record.task.teamTaskId !== null) view.task_id = record.task.teamTaskId
    if (record.task.revision !== null && record.task.revision !== undefined) view.task_revision = record.task.revision
    if (record.result.version > 0) view.result_version = record.result.version
    if (record.result.notification !== 'none') view.notification = record.result.notification
    if (record.delivery.state !== 'none') view.delivery_state = record.delivery.state
    if (record.request.foregroundConverted !== null && record.request.foregroundConverted !== undefined) {
      view.converted_to_background = true
      view.conversion_reason = record.request.foregroundConverted.reason
    }
    if (record.status === STATUS.WAITING_LEAD && record.handoff !== null && record.handoff !== undefined) {
      view.question = record.handoff.question
      view.handoff_execution_id = record.handoff.executionId
    }
    if (record.status === STATUS.STOPPING && record.stop !== null && record.stop !== undefined) {
      view.stop_execution_id = record.stop.executionId
    }
    if (record.acceptance !== null && record.acceptance !== undefined) {
      view.accepted_version = record.acceptance.resultVersion
    }
    if (record.closure !== null && record.closure !== undefined) {
      view.closed_version = record.closure.resultVersion
    }
    if ((record.resumeQueue ?? []).length > 0) view.queued_resumes = record.resumeQueue.length
    if (taskReturnsView(record).length > 0) view.task_returns = taskReturnsView(record)
    if (openTasksView(record).length > 0) view.open_tasks = openTasksView(record)
    if (taskBlocksView(record).length > 0) view.task_blocks = taskBlocksView(record)
    if (record.taskClaim !== undefined && record.taskClaim !== null) view.task_claim = taskClaimView(record)
    if (record.recovery !== undefined && record.recovery !== null) view.recovery = recoveryView(record.recovery)
    Object.assign(view, presetFieldsOf(record))
    const forkProtection = forkProtectionWarningFor(record)
    if (forkProtection !== undefined) view.fork_protection_warning = forkProtection
    const retention = retentionView(record, leadSteps)
    if (retention !== undefined) view.retention = retention
    const watchdog = watchdogView(record.watchdog)
    if (watchdog !== undefined) view.watchdog = watchdog
    if (record.stop !== null && record.stop !== undefined) {
      if (record.stop.requestedBy === 'watchdog') view.stop_requested_by = 'watchdog'
      if (record.watchdog?.escalation !== null && record.watchdog?.escalation !== undefined) {
        view.stop_escalated_at = record.watchdog.escalation.at
      }
    }
    return view
  }

  function resultView(record, leadSteps) {
    const retention = retentionView(record, leadSteps)
    const forkProtection = forkProtectionWarningFor(record)
    const base = {
      action: 'result',
      delegation_id: record.delegationId,
      status: record.status,
      ...presetFieldsOf(record),
      ...(forkProtection === undefined ? {} : { fork_protection_warning: forkProtection }),
      ...(record.recovery !== undefined && record.recovery !== null ? { recovery: recoveryView(record.recovery) } : {}),
      ...(retention === undefined ? {} : { retention }),
      ...(watchdogView(record.watchdog) === undefined ? {} : { watchdog: watchdogView(record.watchdog) }),
    }
    const actor = nextActorOf(record.status)
    if (record.status === STATUS.NEEDS_VERIFICATION) {
      return {
        ...base,
        state: 'unknown',
        next_actor: actor,
        message: `Delegation ${record.delegationId} needs verification: its outcome is unknown. Verify with the host before retrying; nothing is retried automatically.`,
      }
    }
    if (!TERMINAL_STATUSES.includes(record.status)) {
      const view = {
        ...base,
        state: 'unfinished',
        next_actor: actor,
        message: `Delegation ${record.delegationId} is ${record.status}; it is not finished and no final result exists yet.`,
      }
      if (record.status === STATUS.WAITING_LEAD && record.handoff !== null && record.handoff !== undefined) {
        view.question = record.handoff.question
        view.message = `Delegation ${record.delegationId} handed control back and waits for a Lead decision. Handoff is not a result. Question: ${record.handoff.question}`
      }
      if (record.status === STATUS.STOPPING) {
        view.message = `Delegation ${record.delegationId} is stopping; the stop request is not end evidence and no final result exists yet.`
      }
      if (record.status === STATUS.WAITING_CAPACITY || record.status === STATUS.WAITING_DEPENDENCY) {
        view.wait_reason = record.waitReason?.kind
        view.message = `Delegation ${record.delegationId} is ${record.status}; it is waiting and no final result exists yet.`
      }
      if (record.status === STATUS.FROZEN) {
        view.frozen_reason = record.frozen?.reason
        view.message = `Delegation ${record.delegationId} is frozen${record.frozen?.detail ? ` (${record.frozen.detail})` : ''}; the Lead must confirm with resume after the condition recovers. No final result exists.`
      }
      if (record.result.version > 0) view.result_version = record.result.version
      if (record.acceptance !== null && record.acceptance !== undefined) {
        view.accepted = true
        view.accepted_version = record.acceptance.resultVersion
        view.accepted_at = record.acceptance.acceptedAt
      }
      if (record.closure !== null && record.closure !== undefined) {
        view.closed = true
        view.closed_version = record.closure.resultVersion
        view.closed_at = record.closure.closedAt
      }
      if (taskReturnsView(record).length > 0) view.task_returns = taskReturnsView(record)
      if (openTasksView(record).length > 0) view.open_tasks = openTasksView(record)
      if (taskBlocksView(record).length > 0) view.task_blocks = taskBlocksView(record)
      if (record.taskClaim !== undefined && record.taskClaim !== null) view.task_claim = taskClaimView(record)
      return view
    }
    if (record.result.version > 0) {
      const view = {
        ...base,
        ...identityFields(record),
        state: 'final',
        outcome: record.result.outcome,
        result_version: record.result.version,
        next_actor: actor,
      }
      if (record.result.stopReason !== null) view.stop_reason = record.result.stopReason
      if (record.result.summary !== null) view.summary = record.result.summary
      if (record.result.diagnostic !== null) view.diagnostic = record.result.diagnostic
      if (record.acceptance !== null && record.acceptance !== undefined) {
        view.accepted = true
        view.accepted_version = record.acceptance.resultVersion
        view.accepted_at = record.acceptance.acceptedAt
      }
      if (record.closure !== null && record.closure !== undefined) {
        view.closed = true
        view.closed_version = record.closure.resultVersion
        view.closed_at = record.closure.closedAt
      }
      if (record.result.failureKind !== undefined && record.result.failureKind !== null) view.failure_kind = record.result.failureKind
      view.task_returns = taskReturnsView(record)
      if (openTasksView(record).length > 0) view.open_tasks = openTasksView(record)
      if (taskBlocksView(record).length > 0) view.task_blocks = taskBlocksView(record)
      if (record.taskClaim !== undefined && record.taskClaim !== null) view.task_claim = taskClaimView(record)
      view.message = record.result.outcome === 'success'
        ? `Delegation ${record.delegationId} finished with a final result (version ${record.result.version}).`
        : `Delegation ${record.delegationId} failed with a final result (version ${record.result.version}).`
      return view
    }
    if (record.status === STATUS.FAILED) {
      return {
        ...base,
        ...identityFields(record),
        state: 'final',
        outcome: 'failure',
        result_version: 0,
        next_actor: actor,
        message: `Delegation ${record.delegationId} failed without a recorded result.`,
      }
    }
    return {
      ...base,
      state: 'unavailable',
      next_actor: actor,
      ...(record.cancelled !== undefined && record.cancelled !== null ? { cancelled: true } : {}),
      message: record.cancelled !== undefined && record.cancelled !== null
        ? `Delegation ${record.delegationId} was cancelled before dispatch; no work ran and no result exists.`
        : `No result is recorded for delegation ${record.delegationId}.`,
    }
  }

  function queueMessageFor(record, queueReason) {
    if (record.status === STATUS.WAITING_DEPENDENCY || queueReason === 'waiting-dependency') {
      return `Delegation ${record.delegationId} is waiting for the bound team task${record.task.teamTaskId ? ` ${record.task.teamTaskId}` : ''} dependencies. It uses no subagent slot, does not reserve the task owner, and no member or child session exists yet. It enters the ready queue only after the upstream task completes; next: ${nextActorOf(record.status)}.`
    }
    if (record.status === STATUS.FROZEN || queueReason === 'frozen') {
      const missing = record.frozen?.reason ?? 'a changed condition'
      return `Delegation ${record.delegationId} is frozen because ${missing}. It was not started and not converted into plain work. Next: ${nextActorOf(record.status)} must recover the condition and confirm with AgentControl resume; it then gets a new ready time.`
    }
    if (record.childSessionId !== null && record.childSessionId !== undefined) {
      return `Delegation ${record.delegationId} is queued for a free subagent slot in this tree. The existing child session ${record.childSessionId} is kept; its queued message is pending delivery (not received) until the host inbox accepts it. No new execution started and no result version changed. Next: lite.`
    }
    return `Delegation ${record.delegationId} is queued for a free subagent slot in this tree (FIFO by ready time). No member or child session exists yet, and the request is still stored. Next: lite.`
  }

  function queuedReceipt(record, { converted = false, queueReason } = {}) {
    const reason = queueReason ?? (record.status === STATUS.WAITING_DEPENDENCY ? 'waiting-dependency' : record.status === STATUS.FROZEN ? 'frozen' : 'waiting-capacity')
    const receipt = {
      delegation_id: record.delegationId,
      status: record.status,
      role: record.role.name,
      lifetime: record.lifetime,
      background: true,
      next_actor: nextActorOf(record.status),
      wait_reason: record.waitReason?.kind ?? record.status,
      queue_reason: reason,
      ...taskFieldsOf(record),
      message: queueMessageFor(record, reason),
    }
    if (converted) {
      receipt.converted_to_background = true
      receipt.message = `Delegation ${record.delegationId} was converted to background: ${reason === 'waiting-dependency' ? 'its team task dependencies are not complete yet' : reason === 'waiting-capacity' ? 'no subagent slot is available in this tree' : `it is ${record.status}`}. Queue reason: ${reason}; next: ${nextActorOf(record.status)}. It stays queued and its eventual result is delivered once as a background notification.`
    }
    if (pointerOf(record) !== null) receipt.ready_at = pointerOf(record)
    Object.assign(receipt, presetFieldsOf(record))
    const forkProtection = forkProtectionWarningFor(record)
    if (forkProtection !== undefined) receipt.fork_protection_warning = forkProtection
    const warning = forkWarningFor(record)
    if (warning !== undefined) receipt.warning = warning
    if (record.frozen !== null && record.frozen !== undefined) {
      receipt.frozen_reason = record.frozen.reason
      if (record.frozen.detail !== null && record.frozen.detail !== undefined) receipt.frozen_detail = record.frozen.detail
    }
    if (record.childSessionId !== null) receipt.child_session_id = record.childSessionId
    if (record.execution.id !== null && record.execution.id !== undefined) receipt.execution_id = record.execution.id
    return receipt
  }

  function pointerOf(record) {
    return typeof record.waitReason?.readyAt === 'number' ? record.waitReason.readyAt : null
  }

  function receiptFromRecord(record) {
    const receipt = {
      delegation_id: record.delegationId,
      status: record.status,
      role: record.role.name,
      lifetime: record.lifetime,
      background: true,
      next_actor: nextActorOf(record.status),
      ...taskFieldsOf(record),
      message: `Delegation ${record.delegationId} is ${record.status}; next: ${nextActorOf(record.status)}.`,
    }
    if (record.member.name !== null) receipt.member_name = record.member.name
    if (record.childSessionId !== null) receipt.child_session_id = record.childSessionId
    if (record.execution.id !== null) receipt.execution_id = record.execution.id
    if (record.waitReason !== null) {
      receipt.wait_reason = record.waitReason.kind
      if (typeof record.waitReason.readyAt === 'number') receipt.ready_at = record.waitReason.readyAt
    }
    if (record.status === STATUS.RUNNING) {
      receipt.message = `Delegation ${record.delegationId} started in the background with role ${record.role.name}. Member ${record.member.name} (child session ${record.childSessionId}, execution ${record.execution.id}); the final result is delivered to the Lead once.`
    } else if (record.status === STATUS.WAITING_CAPACITY) {
      receipt.queue_reason = 'waiting-capacity'
      if (record.childSessionId !== null) receipt.child_session_id = record.childSessionId
      receipt.message = queueMessageFor(record, 'waiting-capacity')
    } else if (record.status === STATUS.WAITING_DEPENDENCY) {
      receipt.queue_reason = 'waiting-dependency'
      receipt.message = queueMessageFor(record, 'waiting-dependency')
    } else if (record.status === STATUS.FROZEN) {
      receipt.queue_reason = 'frozen'
      receipt.frozen_reason = record.frozen?.reason ?? undefined
      if (record.frozen?.detail !== null && record.frozen?.detail !== undefined) receipt.frozen_detail = record.frozen.detail
      receipt.message = queueMessageFor(record, 'frozen')
    }
    Object.assign(receipt, presetFieldsOf(record))
    const forkProtection = forkProtectionWarningFor(record)
    if (forkProtection !== undefined) receipt.fork_protection_warning = forkProtection
    const warning = forkWarningFor(record)
    if (warning !== undefined) receipt.warning = warning
    return receipt
  }

  function failureReceiptFromRecord(record, { background = true } = {}) {
    const receipt = {
      delegation_id: record.delegationId,
      status: STATUS.FAILED,
      role: record.role.name,
      lifetime: record.lifetime,
      background,
      next_actor: nextActorOf(STATUS.FAILED),
      ...taskFieldsOf(record),
      message: `Delegation ${record.delegationId} failed. ${record.result.diagnostic ?? ''}`.trim(),
    }
    if (record.result.stopReason !== null) receipt.error_code = record.result.stopReason
    if (record.result.diagnostic !== null) receipt.error = record.result.diagnostic
    if (record.result.failureKind !== undefined && record.result.failureKind !== null) receipt.failure_kind = record.result.failureKind
    if (record.member.name !== null) receipt.member_name = record.member.name
    if (record.childSessionId !== null) receipt.child_session_id = record.childSessionId
    if (taskReturnsView(record).length > 0) receipt.task_returns = taskReturnsView(record)
    if (openTasksView(record).length > 0) receipt.open_tasks = openTasksView(record)
    if (taskBlocksView(record).length > 0) receipt.task_blocks = taskBlocksView(record)
    if (record.taskClaim !== undefined && record.taskClaim !== null) receipt.task_claim = taskClaimView(record)
    return receipt
  }

  function verificationReceipt(record, detail, foreground = false) {
    const safeDetail = sanitizeText(detail, 240)
    return {
      delegation_id: record.delegationId,
      status: STATUS.NEEDS_VERIFICATION,
      role: record.role.name,
      lifetime: record.lifetime,
      background: !foreground,
      next_actor: 'lead',
      error_code: 'STORAGE_OUTCOME_UNKNOWN',
      message: `A storage write for delegation ${record.delegationId} had an unknown outcome, so nothing was started. Verify with the host before retrying; do not resubmit blindly (${safeDetail}).`,
    }
  }

  /**
   * A foreground wait interrupted by the caller (tool abort) only requests a
   * stop of the matching execution: it never stops the background or any
   * other member. Ownership and capacity stay with the execution until end
   * evidence; the real outcome is then delivered once as a background notice.
   */
  async function handleForegroundAbort({ caller, treeId, delegationId, executionId }) {
    const key = delegationKey(treeId, delegationId)
    return withTreeLock(treeId, async () => {
      let record
      try {
        record = await store.read(TABLES.delegations, key)
      } catch (error) {
        log('warn', `subagent-lite: could not read ${delegationId} after a foreground wait was interrupted`, error)
        return { delegation_id: delegationId, status: 'unknown', background: true, next_actor: 'lead', message: 'The foreground wait was interrupted and the delegation state could not be read; verify with AgentControl status. Nothing else was stopped.' }
      }
      if (record === undefined || record === null) {
        return { delegation_id: delegationId, status: 'unknown', background: true, next_actor: 'lead', message: 'The foreground wait was interrupted but the delegation record was not found; nothing else was stopped.' }
      }
      if (record.execution.id !== executionId) {
        // The execution already moved on; never stop a newer execution.
        return foregroundAbortedReceipt(record)
      }
      if (record.status === STATUS.RUNNING || record.status === STATUS.STOPPING) {
        const outcome = await stopExecutionLocked({ record, key, caller, executionId, by: 'lead' })
        if (outcome.state === 'stopping' || outcome.state === 'already-stopping') {
          return foregroundStopReceipt(outcome.record ?? record, outcome.state === 'already-stopping')
        }
        if (outcome.state === 'interrupt-failed' || outcome.state === 'storage-failed') {
          log('warn', `subagent-lite: could not stop execution ${executionId} after a foreground wait was interrupted`, outcome.error)
          return foregroundAbortedReceipt(outcome.record ?? record, outcome.state === 'interrupt-failed')
        }
        return foregroundAbortedReceipt(outcome.record ?? record)
      }
      return foregroundAbortedReceipt(record)
    })
  }

  function foregroundStopReceipt(record, already) {
    const receipt = {
      delegation_id: record.delegationId,
      status: record.status,
      role: record.role.name,
      lifetime: record.lifetime,
      background: true,
      next_actor: nextActorOf(record.status),
      execution_id: record.execution.id,
      wait_reason: 'stop-pending',
      message: already
        ? `The foreground wait for delegation ${record.delegationId} was interrupted; stop was already requested for execution ${record.execution.id}. It remains stopping, keeps capacity and ownership, and its real outcome will be delivered once as a background notification.`
        : `The foreground wait for delegation ${record.delegationId} was interrupted; stop was requested for execution ${record.execution.id}. It remains stopping and keeps capacity and task ownership until the host confirms the end; its real outcome will be delivered once as a background notification.`,
    }
    if (record.member.name !== null) receipt.member_name = record.member.name
    if (record.childSessionId !== null) receipt.child_session_id = record.childSessionId
    return receipt
  }

  function foregroundAbortedReceipt(record, stopRejected = false) {
    const hasResult = record.result !== null && record.result !== undefined && record.result.version > 0
    const receipt = {
      delegation_id: record.delegationId,
      status: record.status,
      role: record.role.name,
      lifetime: record.lifetime,
      background: true,
      next_actor: nextActorOf(record.status),
      message: stopRejected
        ? `The foreground wait for delegation ${record.delegationId} was interrupted but the host rejected the stop request; the execution continues and its result will be delivered once as a background notification.`
        : hasResult
          ? `The foreground wait for delegation ${record.delegationId} was interrupted; the delegation is already ${record.status} and its outcome is delivered once as a background notification.`
          : `The foreground wait for delegation ${record.delegationId} was interrupted; the delegation is ${record.status} and its result will be delivered once as a background notification.`,
    }
    if (record.member.name !== null) receipt.member_name = record.member.name
    if (record.childSessionId !== null) receipt.child_session_id = record.childSessionId
    if (record.execution.id !== null) receipt.execution_id = record.execution.id
    if (record.waitReason !== null) receipt.wait_reason = record.waitReason.kind
    return receipt
  }

  /** The single terminal delivery of a foreground wait (a result or a handoff). */
  function foregroundReceipt(record) {
    const receipt = {
      delegation_id: record.delegationId,
      status: record.status,
      role: record.role.name,
      lifetime: record.lifetime,
      background: false,
      next_actor: nextActorOf(record.status),
      message: `Delegation ${record.delegationId} is ${record.status}.`,
    }
    if (record.member.name !== null) receipt.member_name = record.member.name
    if (record.childSessionId !== null) receipt.child_session_id = record.childSessionId
    if (record.execution.id !== null) receipt.execution_id = record.execution.id
    if (record.waitReason !== null) receipt.wait_reason = record.waitReason.kind
    const handoff = record.handoff
    if (record.status === STATUS.WAITING_LEAD && handoff !== null && handoff !== undefined && handoff.answeredAt === null) {
      receipt.outcome = 'handoff'
      receipt.question = handoff.question
      receipt.message = `Delegation ${record.delegationId} handed control back and is waiting for a Lead decision. Handoff is not success or acceptance; the child session and delegation stay with this work. Question: ${handoff.question}`
      return receipt
    }
    if (record.result.version > 0) {
      receipt.outcome = record.result.outcome ?? undefined
      receipt.result_version = record.result.version
      if (record.result.stopReason !== null) receipt.stop_reason = record.result.stopReason
      if (record.result.summary !== null) receipt.summary = record.result.summary
      if (record.result.diagnostic !== null) receipt.diagnostic = record.result.diagnostic
      if (taskReturnsView(record).length > 0) receipt.task_returns = taskReturnsView(record)
      if (openTasksView(record).length > 0) receipt.open_tasks = openTasksView(record)
      if (taskBlocksView(record).length > 0) receipt.task_blocks = taskBlocksView(record)
      if (record.taskClaim !== undefined && record.taskClaim !== null) receipt.task_claim = taskClaimView(record)
      receipt.message = record.result.outcome === 'success'
        ? `Delegation ${record.delegationId} finished and returned a final result (version ${record.result.version}). The tool return is the one terminal delivery; nothing else is notified. Acceptance is still required.`
        : `Delegation ${record.delegationId} failed with a final result (version ${record.result.version}). The tool return is the one terminal delivery; nothing is retried automatically.`
      if ((receipt.open_tasks ?? []).length > 0) {
        receipt.message += ` Still in progress and owned by the member (not auto-completed and not returned): ${receipt.open_tasks.map(task => task.taskId).join(', ')}.`
      }
      return receipt
    }
    return receipt
  }

  function handoffReceipt(record) {
    const receipt = {
      action: 'handoff',
      state: 'waiting-lead',
      delegation_id: record.delegationId,
      status: record.status,
      execution_id: record.execution.id,
      question: record.handoff.question,
      next_actor: 'lead',
      lifetime: record.lifetime,
      message: `Delegation ${record.delegationId} handed control back to the Lead and waits for a decision. This ends the current execution; the delegation, child session and task ownership stay with this work. It is not success or acceptance.`,
    }
    if (record.member.name !== null && record.member.name !== undefined) receipt.member_name = record.member.name
    if (record.childSessionId !== null && record.childSessionId !== undefined) receipt.child_session_id = record.childSessionId
    return receipt
  }

  async function waitingStates(treeId) {
    const records = await readDelegations(treeId)
    return records
      .filter(record => record.status === STATUS.WAITING_CAPACITY || record.status === STATUS.WAITING_DEPENDENCY || record.status === STATUS.FROZEN)
      .map(record => ({
        tree_id: record.treeId,
        delegation_id: record.delegationId,
        status: record.status,
        wait_reason: record.waitReason?.kind ?? record.status,
        since: record.waitReason?.since ?? null,
        ready_at: record.waitReason?.readyAt ?? null,
        reminder_sent_at: record.waitReason?.reminderSentAt ?? null,
        frozen_reason: record.frozen?.reason ?? null,
        frozen_detail: record.frozen?.detail ?? null,
        child_session_id: record.childSessionId,
      }))
  }

  /** T03 seam kept for compatibility: make sure pending resumes are queued and pumped. */
  async function drainResumes(treeId) {
    await withTreeLock(treeId, async () => {
      await pumpLocked(treeId, {})
    })
  }

  // ---- T08: host user (UI) seams -------------------------------------------
  // The UI route resolves a live tree caller and passes it here; these two
  // actions are the ONLY Lead-scoped model actions a user may trigger. They
  // reuse the exact Lead rules (cancel never converts into stop; stop targets
  // one execution id) and record `callerScope: 'user'`.

  async function userCancelQueued({ caller, delegationId }) {
    if (caller === undefined || caller === null || caller.id !== caller.rootId) {
      throw new LiteError('TREE_INACCESSIBLE', 'The selected Lead tree is not accessible from this user action; nothing was changed.')
    }
    return cancel({ delegationId }, caller, 'user')
  }

  async function userStopExecution({ caller, delegationId, executionId }) {
    if (caller === undefined || caller === null || caller.id !== caller.rootId) {
      throw new LiteError('TREE_INACCESSIBLE', 'The selected Lead tree is not accessible from this user action; nothing was changed.')
    }
    return stop({ delegationId, executionId }, caller, 'user')
  }

  /**
   * One bounded read of every Lite record for the global panel overview
   * (T08). The host adapter filters it to accessible trees before anything
   * is returned to a caller.
   */
  async function uiRecords() {
    let delegations = []
    let trees = []
    try {
      delegations = await store.list(TABLES.delegations)
    } catch (error) {
      log('warn', 'subagent-lite: could not list delegations for the panel', error)
    }
    try {
      trees = await store.list(TABLES.trees)
    } catch (error) {
      log('warn', 'subagent-lite: could not list trees for the panel', error)
    }
    return { delegations, trees }
  }

  /** Bounded per-tree view for the global panel (T08). */
  async function uiTreeView(treeId, { queue, leadSteps, records } = {}) {
    const all = records ?? await readDelegations(treeId)
    const steps = leadSteps ?? await readLeadStepCounter(treeId)
    let queueEntries = queue
    if (queueEntries === undefined) {
      let tree
      try {
        tree = await readTree(treeId)
      } catch {
        tree = undefined
      }
      queueEntries = Array.isArray(tree?.queue) ? tree.queue : []
    }
    return { records: all, leadSteps: steps, queue: queueEntries }
  }

  /**
   * Trust records for one project (Lite-owned rows only). Used by the settings
   * page to show the approved definition the current one is compared with.
   */
  async function trustRecords(projectRoot) {
    let rows
    try {
      rows = await store.list(TABLES.trust)
    } catch (error) {
      throw new LiteError('STORAGE_READ_FAILED', `Could not read role trust records (${describeError(error)}).`, { cause: error })
    }
    return rows.filter(row => projectRoot === undefined || row.projectId === projectRoot)
  }

  /**
   * Cleanup eligibility and execution (T08). Only Lite-owned rows are removed:
   * never native sessions, boards, role files, native history or Lite settings.
   *
   * The caller (the UI route) passes the scope it derived from accessible
   * native facts: `treeIds` limits delegation/tree/counter rows to those Lead
   * trees and `projectRoot` limits trust rows to that project. When no scope
   * is passed (direct host API) the operation covers all Lite rows; the UI
   * always passes a project-scoped `treeIds`/`projectRoot`, so inaccessible
   * trees are never counted, listed or removed.
   */
  async function cleanupPlan({ projectRoot, treeIds, trustProjectIds } = {}) {
    const scopedTrees = Array.isArray(treeIds) ? new Set(treeIds) : null
    const scopedTrust = Array.isArray(trustProjectIds) ? new Set(trustProjectIds) : null
    let records
    let storageOk = true
    try {
      records = await store.list(TABLES.delegations)
      if (scopedTrees !== null) records = records.filter(record => scopedTrees.has(record.treeId))
    } catch (error) {
      storageOk = false
      records = []
      log('warn', 'subagent-lite: could not list delegations for cleanup', error)
    }
    let trust = []
    try {
      trust = (await store.list(TABLES.trust)).filter((row) => {
        if (projectRoot !== undefined) return row.projectId === projectRoot
        if (scopedTrust !== null) return scopedTrust.has(row.projectId)
        return true
      })
    } catch (error) {
      storageOk = false
      log('warn', 'subagent-lite: could not list trust records for cleanup', error)
    }
    return cleanupEligibility({ records, trust, storageOk })
  }

  async function runCleanup({ kind, confirmed, projectRoot, treeIds, trustProjectIds } = {}) {
    if (confirmed !== true) {
      throw new LiteError('CONFIRMATION_REQUIRED', 'Cleanup requires its own explicit confirmation (confirmed: true); nothing was removed.')
    }
    if (kind !== 'ended' && kind !== 'trust' && kind !== 'all') {
      throw new LiteError('INVALID_CLEANUP', `Unknown cleanup kind ${JSON.stringify(kind)}; expected one of: ended, trust, all. Nothing was removed.`)
    }
    if (kind === 'trust' && (typeof projectRoot !== 'string' || projectRoot === '')) {
      throw new LiteError('PROJECT_ROOT_UNAVAILABLE', 'Resetting trust needs the project whose Lite trust rows are removed.')
    }
    if ((kind === 'all' || kind === 'ended') && treeIds !== undefined && !Array.isArray(treeIds)) {
      throw new LiteError('INVALID_CLEANUP', 'treeIds must be the list of Lead trees this cleanup is allowed to touch.')
    }
    const scopedTrees = Array.isArray(treeIds) ? new Set(treeIds) : null
    const scopedTrust = Array.isArray(trustProjectIds) ? new Set(trustProjectIds) : null
    if (kind === 'all' || kind === 'ended') {
      const plan = await cleanupPlan({ projectRoot, treeIds, trustProjectIds })
      if (kind === 'all' && !plan.eligible) {
        const reasons = plan.blocked.map(item => item.reason).join(', ')
        throw new LiteError('CLEANUP_BLOCKED', `Cleanup is blocked (${reasons}): resolve unfinished work, unknown delivery and security-linked records first. Nothing was removed.`)
      }
    }
    let records = []
    try {
      records = await store.list(TABLES.delegations)
      if (scopedTrees !== null) records = records.filter(record => scopedTrees.has(record.treeId))
    } catch (error) {
      throw new LiteError('CLEANUP_BLOCKED', `Cleanup is blocked (storage-unavailable): Lite records could not be read (${describeError(error)}). Nothing was removed.`, { cause: error })
    }
    const removed = { delegations: 0, trees: 0, counters: 0, trust: 0, settings: 0 }
    if (kind === 'ended') {
      const targets = endedCleanupTargets(records)
      for (const target of targets) {
        try {
          await store.remove(TABLES.delegations, delegationKey(target.treeId, target.delegationId))
        } catch (error) {
          throw new LiteError('CLEANUP_FAILED', `Could not remove Lite record ${target.delegationId} (${describeError(error)}); the rest of the cleanup was not run.`, { cause: error })
        }
        removed.delegations += 1
        clearReminders(target.treeId, target.delegationId)
      }
      // Prune any stale queue entry that references a removed record.
      try {
        const trees = (await store.list(TABLES.trees)).filter(tree => scopedTrees === null || scopedTrees.has(tree.treeId))
        for (const tree of trees) {
          const kept = (tree.queue ?? []).filter(entry => !targets.some(target => target.treeId === tree.treeId && target.delegationId === entry.delegationId))
          if (kept.length === (tree.queue ?? []).length) continue
          await store.write(TABLES.trees, tree.treeId, { ...tree, queue: kept, updatedAt: now() })
          removed.trees += 1
        }
      } catch (error) {
        log('warn', 'subagent-lite: could not prune tree queues after ended-record cleanup', error)
      }
      return { action: 'cleanup', kind, removed, kept: records.length - removed.delegations, native_preserved: true }
    }
    if (kind === 'trust') {
      let rows
      try {
        rows = (await store.list(TABLES.trust)).filter(row => row.projectId === projectRoot)
      } catch (error) {
        throw new LiteError('CLEANUP_FAILED', `Could not read the Lite trust rows for this project (${describeError(error)}); nothing was removed.`, { cause: error })
      }
      for (const row of rows) {
        try {
          await store.remove(TABLES.trust, trustKey(row.projectId, row.roleName))
        } catch (error) {
          throw new LiteError('CLEANUP_FAILED', `Could not remove the Lite trust row for ${row.roleName} (${describeError(error)}); the rest of the cleanup was not run.`, { cause: error })
        }
        removed.trust += 1
      }
      return { action: 'cleanup', kind, removed, kept: 0, native_preserved: true }
    }
    // kind === 'all' inside the caller's scope: the plan above proved that the
    // scoped rows contain no unresolved work, unknown delivery or security
    // association. Shared Lite settings are configuration, not records, and
    // are kept (they have their own validated form).
    const tables = [
      [TABLES.delegations, removed, 'delegations'],
      [TABLES.trees, removed, 'trees'],
      [TABLES.counters, removed, 'counters'],
      [TABLES.trust, removed, 'trust'],
    ]
    for (const [table, counts, name] of tables) {
      let rows
      try {
        rows = await store.list(table)
      } catch (error) {
        throw new LiteError('CLEANUP_FAILED', `Could not list the Lite ${name} table (${describeError(error)}); cleanup stopped and earlier removals stay.`, { cause: error })
      }
      if (name === 'trust') {
        if (projectRoot !== undefined) rows = rows.filter(row => row.projectId === projectRoot)
        else if (scopedTrust !== null) rows = rows.filter(row => scopedTrust.has(row.projectId))
      } else if (scopedTrees !== null) {
        rows = rows.filter(row => scopedTrees.has(row.treeId))
      }
      for (const row of rows) {
        const key = name === 'delegations' ? delegationKey(row.treeId, row.delegationId)
          : name === 'trust' ? trustKey(row.projectId, row.roleName)
            : row.treeId
        try {
          await store.remove(table, key)
        } catch (error) {
          throw new LiteError('CLEANUP_FAILED', `Could not remove a Lite ${name} row (${describeError(error)}); cleanup stopped and earlier removals stay.`, { cause: error })
        }
        counts[name] += 1
      }
    }
    // Clear in-memory bookkeeping tied to the removed records. Lite state only:
    // native sessions, boards, role files and native history stay untouched.
    for (const record of records) clearReminders(record.treeId, record.delegationId)
    for (const treeId of new Set(records.map(record => record.treeId))) {
      leadStepChains.delete(treeId)
    }
    notified.clear()
    capabilityLossNotified.clear()
    handoffNotified.clear()
    reconciledTokens.clear()
    blockedWorkReports.clear()
    progressStates.clear()
    endSnapshots.clear()
    callersByTree.clear()
    return { action: 'cleanup', kind, removed, kept: 0, native_preserved: true }
  }

  return {
    createDelegation,
    control,
    reconcileOnStartup: reconcileStartup,
    setCapabilities,
    getCapabilities,
    getRecoveryStatus() {
      return { ...recoveryStatusView(), ...(startupReconciled ? {} : { retry: 'AgentControl status retries reconciliation' }) }
    },
    planContinuation,
    noteNativeStart,
    noteNativeEnd,
    noteSessionEvent,
    noteToolResultProgress,
    noteAgentPaused,
    noteAgentResumed,
    noteTaskAuthorizationLost,
    triggerTerminalFailure,
    drainResumes,
    pump,
    pumpAll,
    getSettings,
    updateSettings,
    waitingStates,
    dispose,
    shutdown,
    managedChildRecords,
    get shutdownState() {
      return shutdownState
    },
    isAccepting() {
      return accepting
    },
    userCancelQueued,
    userStopExecution,
    uiTreeView,
    uiRecords,
    trustRecords,
    cleanupPlan,
    runCleanup,
    /** Test/UI seam: the raw settings record (defaults when nothing is stored). */
    async readSettings() {
      return { ...(await readSettings()) }
    },
    /** The host-side user trust action (never reachable from a model tool). */
    async approveRoleTrust({ roleName, fingerprint, projectRoot, approvedBy }) {
      if (approvedBy !== 'user') {
        throw new LiteError('USER_ONLY', 'Only a host-side user action may approve role trust; the model cannot approve trust.')
      }
      if (typeof projectRoot !== 'string' || projectRoot === '') {
        throw new LiteError('PROJECT_ROOT_UNAVAILABLE', 'Role trust needs a project; no project root was supplied by the host user action.')
      }
      let facts
      try {
        facts = await host.roleFacts(undefined, projectRoot)
      } catch (error) {
        throw new LiteError('ROLE_LOOKUP_FAILED', `Could not read the host role authorization: ${describeError(error)}`, { cause: error })
      }
      try {
        return await roles.approve({
          projectRoot,
          roleName,
          fingerprint,
          approvedBy: 'user',
          knownTools: facts.knownTools,
          knownSkills: facts.knownSkills,
        })
      } catch (error) {
        if (error instanceof LiteError) throw error
        throw new LiteError(error.code ?? 'TRUST_FAILED', describeError(error), { cause: error })
      }
    },
    async revokeRoleTrust({ roleName, projectRoot }) {
      if (typeof projectRoot !== 'string' || projectRoot === '') {
        throw new LiteError('PROJECT_ROOT_UNAVAILABLE', 'Role trust needs a project; no project root was supplied by the host user action.')
      }
      const facts = await host.roleFacts(undefined, projectRoot)
      try {
        return await roles.revoke({
          projectRoot,
          roleName,
          knownTools: facts.knownTools,
          knownSkills: facts.knownSkills,
        })
      } catch (error) {
        if (error instanceof LiteError) throw error
        throw new LiteError(error.code ?? 'TRUST_FAILED', describeError(error), { cause: error })
      }
    },
  }
}
