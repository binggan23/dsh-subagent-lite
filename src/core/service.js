/**
 * The managed delegation service: the public boundary the Agent and
 * AgentControl tool handlers call. Owns acceptance, persistence-before-dispatch,
 * background result settlement, notification, and the bounded views. All host
 * access goes through injected ports (`clock`, `store`, `host`, `roles`).
 */
import { describeError, errorCodeOf, LiteError } from './errors.js'
import {
  applyTransition,
  createDelegationRecord,
  createTreeRecord,
  delegationKey,
  delegationNumber,
  executionIdFor,
  nextActorOf,
  nextDelegationNumber,
  nextStepOf,
  STATUS,
  TABLES,
  TERMINAL_STATUSES,
} from './model.js'
import { buildContinuationPrompt, buildPromptText } from './prompt.js'
import { roleView } from './roles.js'
import { intersectPermission } from './authority.js'
import { IMPLEMENTED_CONTROL_ACTIONS, validateAgentArgs } from './validation.js'
import { boundText, LIMITS, sanitizeText, textFromContentBlocks } from '../shared/text.js'

/**
 * Create the Lite service over injected ports.
 * @param {object} ports - `clock`, `store`, `host`, `roles`, optional `log`.
 * @returns the managed delegation API.
 */
export function createLiteService({ clock, store, host, roles, log = () => {} }) {
  const chains = new Map()
  const notified = new Set()
  /** Foreground waiters keyed by tree/delegation/execution. */
  const waiters = new Map()
  /** Native `subagent/start` facts keyed by child session id, consumed at start. */
  const nativeStarts = new Map()
  /** Executions with a live activation watcher (their result is the end evidence). */
  const watched = new Set()
  /** Native `subagent/end` facts for watched executions, merged into settlement. */
  const nativeEnds = new Map()
  const handoffNotified = new Set()
  /** Latest Lead caller per tree, used for end-evidence notifications. */
  const callersByTree = new Map()
  const now = () => clock.now()

  function tokenOf(treeId, delegationId, executionId) {
    return `${treeId}|${delegationId}|${executionId ?? ''}`
  }

  function createWaiter(token) {
    let resolve
    const promise = new Promise((done) => { resolve = done })
    const waiter = { promise, resolved: false, resolve: (record) => {
      if (waiter.resolved) return
      waiter.resolved = true
      waiters.delete(token)
      resolve(record)
    } }
    waiters.set(token, waiter)
    return waiter
  }

  function resolveWaiter(token, record) {
    const waiter = waiters.get(token)
    if (waiter !== undefined) waiter.resolve(record)
  }

  function dropWaiter(token) {
    waiters.delete(token)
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

  // ---- Agent: accept and dispatch ---------------------------------------

  async function createDelegation(rawArgs, caller, signal) {
    assertLead(caller, 'create delegations')
      const args = validateAgentArgs(rawArgs)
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

    if (!args.runInBackground) {
      // Foreground must start immediately. Dependencies and capacity queues are
      // T04/T05; until then the boundary is explicit and structured (no record,
      // no child, no hang) instead of silently converting to background.
      if (args.task.teamTaskId !== null) {
        throw new LiteError('DEPENDENCY_UNAVAILABLE', 'A foreground delegation cannot wait for team-task dependencies in this build (task dependencies are not evaluated yet). Nothing was started; submit it in the background (the default) or omit task_id for an immediate foreground run.')
      }
      const capacity = host.capacity?.(caller)
      if (capacity !== undefined && capacity !== null && capacity.running >= capacity.limit) {
        throw new LiteError('CAPACITY_UNAVAILABLE', `Foreground delegation cannot start immediately: the tree is using ${capacity.running} of ${capacity.limit} subagent slot(s). Nothing was started. Submit it in the background (the default) or wait for a slot to free.`)
      }
    }

    const treeId = caller.rootId
    callersByTree.set(treeId, caller)
    const dispatched = await withTreeLock(treeId, async () => {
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
      const number = nextDelegationNumber(existing, tree)
      const delegationId = `d-${number}`
      const key = delegationKey(treeId, delegationId)
      const at = now()

      // Phase 1: persist an explicit unknown-acceptance marker. If this write
      // is interrupted, an existing record already says "needs-verification"
      // instead of looking accepted or not existing at all.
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
        task: { text: args.task.text, teamTaskId: args.task.teamTaskId, revision: null },
        at,
      })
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
        if (store.isUnknownOutcome(error)) return verificationReceipt(record, 'the acceptance write outcome is unknown', args.runInBackground === false)
        throw new LiteError('STORAGE_WRITE_FAILED', `Could not write the delegation to Lite storage before starting it (${describeError(error)}). Nothing was started; fix storage and try again.`, { cause: error })
      }

      // Phase 2: commit acceptance. Only after this write succeeds may the
      // host be asked to create anything.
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
        return verificationReceipt(record, `the acceptance commit was not confirmed: ${describeError(error)}`, args.runInBackground === false)
      }

      // Tree counter is a hint that prevents id reuse after cleanup; ids stay
      // derivable from stored records, so a failed hint does not block dispatch.
      try {
        const nextTree = tree === undefined || tree === null ? createTreeRecord(treeId, now()) : structuredClone(tree)
        nextTree.nextDelegationNumber = Math.max(nextTree.nextDelegationNumber ?? 0, number)
        nextTree.updatedAt = now()
        await store.write(TABLES.trees, treeId, nextTree)
      } catch (error) {
        log('warn', `subagent-lite: could not update the tree counter for ${treeId}`, error)
      }

      const executionId = executionIdFor(delegationId, 1)
      const preStart = { ...accepted, execution: { ...accepted.execution, id: executionId, attempt: 1 } }
      const foreground = accepted.request.runInBackground === false
      const waiterToken = tokenOf(treeId, delegationId, executionId)
      if (foreground) createWaiter(waiterToken)
      const rejectStart = async (details) => {
        if (foreground) dropWaiter(waiterToken)
        const receipt = await recordRejection(details)
        return foreground ? { ...receipt, background: false } : receipt
      }

      // Re-read the latest role and host authorization at the actual start
      // boundary, before the start attempt is recorded and before the host
      // creates anything. A deleted, invalidated or untrusted role rejects.
      let latest
      let startFacts
      try {
        startFacts = await host.roleFacts(caller, projectRoot, signal)
        const reread = await roles.get(args.role, { caller, projectRoot, signal, knownTools: startFacts.knownTools, knownSkills: startFacts.knownSkills })
        latest = reread.role
      } catch (error) {
        return await rejectStart({ key, delegationId, starting: preStart, code: 'ROLE_LOOKUP_FAILED', message: `The role could not be re-read at start: ${describeError(error)}` })
      }
      if (latest === undefined || latest.available === false) {
        return await rejectStart({ key, delegationId, starting: preStart, code: 'ROLE_UNAVAILABLE', message: `Role ${JSON.stringify(args.role)} is no longer available at start (deleted, invalid, or trust withdrawn). Nothing was started; the system does not fall back to a wider role.` })
      }
      // Effective permission is the intersection of what was accepted and the
      // latest definition; a change between acceptance and start never widens
      // the grant, and the latest body/model still has to pass host checks.
      const grant = {
        tools: intersectPermission(role.scope.tools, latest.scope.tools),
        skills: intersectPermission(role.scope.skills, latest.scope.skills),
        maxSteps: minimumStepBudget(role.max_steps, latest.max_steps),
        preloadSkills: latest.preload_skills.filter(name => role.preload_skills.includes(name)),
      }
      const preload = []
      for (const name of grant.preloadSkills) {
        let skill
        try {
          skill = await host.readSkill(name, caller, signal, projectRoot)
        } catch (error) {
          return await rejectStart({ key, delegationId, starting: preStart, code: 'ROLE_SKILL_UNAVAILABLE', message: `Preload skill ${JSON.stringify(name)} could not be read at start: ${describeError(error)}` })
        }
        if (skill === undefined) {
          return await rejectStart({ key, delegationId, starting: preStart, code: 'ROLE_SKILL_UNAVAILABLE', message: `Preload skill ${JSON.stringify(name)} is not available at start. Nothing was started.` })
        }
        preload.push({ name, content: skill.content })
      }
      try {
        modelPlan = await host.resolveModel({ caller, role: latest, model: args.model, thinking: args.thinking, signal })
      } catch (error) {
        return await rejectStart({ key, delegationId, starting: preStart, code: errorCodeOf(error) ?? 'MODEL_UNAVAILABLE', message: `The model selection is no longer valid at start: ${describeError(error)}` })
      }
      const modelCapability = host.checkStart({ provider, inheritContext: args.inheritContext, needsAgentOptions: modelPlan.agentOptions !== undefined })
      if (modelCapability !== null && modelCapability.ok === false) {
        return await rejectStart({ key, delegationId, starting: preStart, code: modelCapability.code ?? 'CAPABILITY_UNAVAILABLE', message: modelCapability.message ?? 'This host cannot apply the requested model or thinking override.' })
      }

      // Phase 3: record the start attempt before the external creation. A
      // restored record in `starting` can always be reconciled with the host.
      const startingAt = now()
      const starting = applyTransition(accepted, {
        to: STATUS.STARTING,
        at: startingAt,
        reason: 'dispatch-starting',
        callerScope: 'lite',
        evidence: { kind: 'start-attempt', ref: executionId },
      }).record
      starting.execution = { ...starting.execution, id: executionId, attempt: 1 }
      starting.role = {
        name: latest.name,
        source: latest.source,
        description: latest.description ?? null,
        trust: { state: latest.trust?.state ?? latest.trust ?? 'builtin', ref: latest.trust?.ref ?? null },
        projectRoot,
        ...(latest.scope === undefined || latest.scope === null ? {} : { scope: latest.scope }),
        ...(latest.fingerprint === undefined || latest.fingerprint === null ? {} : { fingerprint: latest.fingerprint }),
        ...(latest.bodyDigest === undefined || latest.bodyDigest === null ? {} : { bodyDigest: latest.bodyDigest }),
      }
      try {
        await store.write(TABLES.delegations, key, starting)
      } catch (error) {
        if (foreground) dropWaiter(waiterToken)
        return verificationReceipt(accepted, `the start attempt could not be recorded: ${describeError(error)}`, foreground)
      }

      let activation
      try {
        activation = await host.startActivation(caller, {
          provider,
          label: `subagent-lite ${delegationId}`,
          name: args.name ?? undefined,
          prompt: [{ type: 'text', text: buildPromptText(latest, args.task) }],
          inheritContext: args.inheritContext,
          delivery: 'caller',
          signal,
          role: latest,
          grant,
          acceptedScope: role.scope,
          acceptedFingerprint: role.fingerprint,
          projectId: projectRoot,
          agentOptions: modelPlan.agentOptions,
          preload,
          knownSkills: startFacts.knownSkills,
        })
      } catch (error) {
        if (foreground) dropWaiter(waiterToken)
        const receipt = await recordStartFailure({ key, delegationId, starting, error })
        return foreground ? { ...receipt, background: false } : receipt
      }

      const runningAt = now()
      let running = applyTransition(starting, {
        to: STATUS.RUNNING,
        at: runningAt,
        reason: 'activation-accepted',
        callerScope: 'lite',
        evidence: { kind: 'activation-accepted', ref: activation.childId },
      }).record
      running.member = { name: activation.name }
      running.childSessionId = activation.childId
      const nativeStart = claimNativeStart(activation.childId)
      running.execution = { ...running.execution, nativeRunId: nativeStart?.runId ?? null, startedAt: runningAt }
      running.delivery = {
        state: 'received',
        messageId: activation.messageId ?? null,
        updatedAt: runningAt,
      }
      // The prompt text is no longer needed once the host accepted it.
      running.task.text = null
      try {
        await store.write(TABLES.delegations, key, running)
      } catch (error) {
        // The child is real and the activation result is still watched; keep
        // the in-memory record as the settlement fallback.
        log('warn', `subagent-lite: the subagent started but its running state could not be recorded for ${delegationId}`, error)
      }
      watchActivation({ treeId, key, delegationId, executionId, fallback: running, activation, caller })
      if (!foreground) return receiptFromRecord(running)
      return { foregroundWaiter: waiters.get(waiterToken) }
    })
    if (dispatched !== undefined && dispatched !== null && dispatched.foregroundWaiter !== undefined) {
      const settled = await dispatched.foregroundWaiter.promise
      return foregroundReceipt(settled)
    }
    return dispatched
  }

  function minimumStepBudget(a, b) {
    const values = [a, b].filter(value => Number.isInteger(value))
    return values.length === 0 ? null : Math.min(...values)
  }

  async function recordRejection({ key, delegationId, starting, code, message }) {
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
    failed.task.text = null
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
      background: true,
      next_actor: nextActorOf(STATUS.FAILED),
      error_code: code,
      error: diagnostic,
      message: `Delegation ${delegationId} was not started (${code}). ${diagnostic}`,
    }
  }

  async function recordStartFailure({ key, delegationId, starting, error }) {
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
    failed.execution = { ...failed.execution, endedAt: failedAt }
    failed.delivery = { state: 'failed', messageId: null, updatedAt: failedAt }
    failed.result = {
      ...failed.result,
      version: failed.result.version + 1,
      outcome: 'failure',
      stopReason: 'error',
      summary: null,
      diagnostic,
      returnedAt: failedAt,
      notification: 'none',
      notifiedAt: null,
      evidenceId: transitioned.evidenceId,
    }
    failed.task.text = null
    try {
      await store.write(TABLES.delegations, key, failed)
    } catch (writeError) {
      log('warn', `subagent-lite: could not record the start failure for ${delegationId}`, writeError)
    }
    const code = errorCodeOf(error) ?? 'START_FAILED'
    return {
      delegation_id: delegationId,
      status: STATUS.FAILED,
      role: failed.role.name,
      lifetime: failed.lifetime,
      background: true,
      next_actor: nextActorOf(STATUS.FAILED),
      error_code: code,
      error: diagnostic,
      message: `Delegation ${delegationId} failed to start (${code}); nothing is running. ${diagnostic} Fix the host cause and submit a new delegation.`,
    }
  }

  // ---- Background result settlement --------------------------------------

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
      withTreeLock(treeId, () => settleExecution({ treeId, key, delegationId, executionId, fallback, caller, outcome }))
        .then((record) => {
          watched.delete(token)
          if (record !== null && record !== undefined) resolveWaiter(token, record)
          scheduleResumeDrain(treeId, key, delegationId)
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
    // A record whose current execution is already a different (newer) one is
    // authoritative over this execution's fallback. Only a stale `starting`
    // record for the *same* execution is older than the in-memory running
    // record (the running write may have failed after creation).
    if (stored.execution.id !== null && stored.execution.id !== undefined
      && fallback !== undefined && fallback !== null
      && stored.execution.id !== fallback.execution.id) {
      return stored
    }
    if (stored.result.version > 0) {
      // A newer execution in progress is always the newer record, even when
      // its result version is still the previous one.
      return stored
    }
    if (stored.status === STATUS.RUNNING
      || stored.status === STATUS.STOPPING
      || stored.status === STATUS.WAITING_LEAD
      || stored.status === STATUS.PENDING_ACCEPTANCE || stored.status === STATUS.FAILED
      || stored.status === STATUS.ACCEPTED_RESULT || stored.status === STATUS.CLOSED
      || stored.status === STATUS.IN_RETENTION
      || stored.status === STATUS.NEEDS_VERIFICATION) {
      return stored
    }
    // `starting`/`accepted` in storage is older than the running record held
    // by this process (the running write may have failed after creation).
    return fallback
  }

  async function settleExecution({ treeId, key, delegationId, executionId, fallback, caller, outcome }) {
    let stored
    try {
      stored = await store.read(TABLES.delegations, key)
    } catch (error) {
      log('warn', `subagent-lite: could not re-read ${delegationId} before recording its result`, error)
    }
    const base = pickBase(stored, fallback)
    // A signal from an older execution must never change a newer execution.
    if (executionId !== undefined && executionId !== null && base.execution.id !== executionId) return null
    const handoffForThisExecution = base.handoff !== null
      && base.handoff !== undefined
      && base.handoff.executionId === base.execution.id
    if (base.status === STATUS.WAITING_LEAD && handoffForThisExecution) {
      return finishHandoffExecution({ key, base, outcome })
    }
    // A final result is delivered at most once; a duplicate settlement of the
    // same activation must not notify again.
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
    const endInfo = nativeEnds.get(tokenOf(base.treeId, base.delegationId, base.execution.id))
    nativeEnds.delete(tokenOf(base.treeId, base.delegationId, base.execution.id))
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
      // Prefer the end evidence's last assistant text when the activation
      // result carries none (e.g. a cold resume settled by native events).
      if (summary === '') summary = sanitizeText(textFromContentBlocks(endInfo.lastAssistantMessage), LIMITS.RESULT_SUMMARY_MAX)
    }

    const token = `${base.treeId}/${base.delegationId}/${base.execution.id}/${base.result.version + 1}`
    const settledAt = now()
    const foreground = waiters.has(tokenOf(base.treeId, base.delegationId, base.execution.id))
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
    next.stop = null
    next.result = {
      ...next.result,
      version: next.result.version + 1,
      outcome: succeeded ? 'success' : 'failure',
      stopReason,
      summary: summary === '' ? null : summary,
      diagnostic: diagnostic === '' ? null : diagnostic,
      returnedAt: settledAt,
      notification: foreground ? 'received' : 'pending-delivery',
      notifiedAt: foreground ? settledAt : null,
      evidenceId: transitioned.evidenceId,
    }
    next.retention = { ...next.retention, resultReturnedAt: settledAt }
    next.task.text = null
    try {
      await store.write(TABLES.delegations, key, next)
    } catch (error) {
      // Never notify from an unpersisted result: the Lead could act on a fact
      // the next restart cannot see. Mark the write outcome as unknown.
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

    if (foreground) return next
    if (notified.has(token)) return next
    notified.add(token)
    const text = buildNotification(next)
    try {
      await host.notifyLead(caller, text)
    } catch (error) {
      log('warn', `subagent-lite: could not deliver the result notification for ${delegationId}`, error)
      const failed = {
        ...next,
        result: { ...next.result, notification: 'failed', notifiedAt: now() },
        updatedAt: now(),
      }
      try {
        await store.write(TABLES.delegations, key, failed)
      } catch {
        // The delivery outcome stays whatever was persisted; no automatic retry.
      }
      return next
    }
    const delivered = {
      ...next,
      result: { ...next.result, notification: 'received', notifiedAt: now() },
      updatedAt: now(),
    }
    try {
      await store.write(TABLES.delegations, key, delivered)
    } catch (error) {
      // The Lead already has the notice; never deliver it twice because the
      // acknowledgement write failed.
      log('warn', `subagent-lite: result notification for ${delegationId} was delivered but not acknowledged in storage`, error)
    }
    return delivered
  }

  /**
   * The host confirmed that an execution ended after the subagent handed
   * control back. The handoff is not a result: keep `waiting-lead`, record the
   * ended execution in history, do not version a result or notify again.
   */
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
    next.evidence = [
      ...next.evidence,
      {
        id: `e-${next.evidence.length + 1}`,
        kind: 'execution-ended',
        at: endedAt,
        reason: 'handoff-execution-ended',
        callerScope: 'lite',
        ref: stopReason,
      },
    ]
    try {
      await store.write(TABLES.delegations, key, next)
    } catch (error) {
      log('warn', `subagent-lite: could not record the handoff execution end for ${base.delegationId}`, error)
    }
    return next
  }

  function buildNotification(record) {
    const success = record.result.outcome === 'success'
    const lines = []
    lines.push(`[subagent-lite] Delegation ${record.delegationId} ${success ? 'finished' : 'failed'} (${record.result.stopReason}).`)
    lines.push(`Role: ${record.role.name}; lifetime: ${record.lifetime}; member: ${record.member.name ?? 'unknown'}; child session: ${record.childSessionId ?? 'unknown'}; execution: ${record.execution.id ?? 'unknown'}.`)
    if (record.result.summary !== null) lines.push('Result:', record.result.summary)
    if (record.result.diagnostic !== null) lines.push('Diagnostic:', record.result.diagnostic)
    lines.push(success
      ? `Review the result with AgentControl {"action":"result","delegation_id":"${record.delegationId}"}; acceptance is still required.`
      : `Investigate with AgentControl {"action":"result","delegation_id":"${record.delegationId}"}; nothing is retried automatically.`)
    return boundText(lines.join('\n'), LIMITS.NOTIFICATION_MAX)
  }

  // ---- AgentControl -------------------------------------------------------

  async function control(input, caller, exec) {
    if (!IMPLEMENTED_CONTROL_ACTIONS.includes(input.action)) {
      throw new LiteError('ACTION_NOT_SUPPORTED', `AgentControl action ${JSON.stringify(input.action)} is not available in this build; a later ticket implements it. Nothing was changed.`)
    }
    if (input.action === 'roles') return listRoles(caller)
    if (input.action === 'status') return delegationStatus(caller, input.delegationId)
    if (input.action === 'result') return delegationResult(caller, input.delegationId)
    if (input.action === 'handoff') return handoff(input, caller, exec)
    if (input.action === 'resume') return resume(input, caller)
    if (input.action === 'cancel') return cancel(input, caller)
    if (input.action === 'stop') return stop(input, caller)
    if (input.action === 'accept') return accept(input, caller)
    return closeDelegation(input, caller)
  }

  // ---- T03 lifecycle actions ---------------------------------------------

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

  /**
   * A subagent may hand back only its own current work: the child session of
   * its live agent must be the delegation's child session, and the delegation
   * must have a live execution. It records the pending question, ends the
   * execution (host fact), moves to `waiting-lead` and releases the slot only
   * after the host confirms the end.
   */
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
      next.waitReason = { kind: 'lead-decision' }
      next.updatedAt = at
      try {
        await store.write(TABLES.delegations, key, next)
      } catch (error) {
        throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the handoff before ending the execution (${describeError(error)}). The execution was not ended; try again.`, { cause: error })
      }
      // End this turn through the host fact (`concludesTurn`). The host
      // releases the slot only when the activation actually settles; capacity
      // is never released from the tool receipt.
      exec.concludeTurn()
      // A live foreground wait receives the question as its tool return; every
      // other execution (background, or a resumed one with no waiting Agent
      // call) notifies the Lead exactly once.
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
        // A foreground Agent call is waiting on this execution: it receives the
        // handoff receipt/question as its single terminal delivery.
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
   * Lead-only explicit continuation of the same delegation and child session.
   * Revalidates role/trust/model through the T02 seam, records a NEW execution
   * id, serializes per delegation, and keeps the delegation id.
   */
  async function resume(input, caller) {
    assertLead(caller, 'resume delegations')
    const treeId = caller.rootId
    callersByTree.set(treeId, caller)
    return withTreeLock(treeId, async () => {
      const record = await loadRecord(treeId, input.delegationId, 'resume')
      assertResumable(record)
      const key = delegationKey(treeId, record.delegationId)
      const message = typeof input.message === 'string'
        ? input.message.trim()
        : (typeof input.question === 'string' ? input.question.trim() : '')
      if (isExecutionActive(record)) {
        // A busy member never runs two executions at once: serialize the
        // request behind the current execution (drained on its end evidence).
        return enqueueResume(record, key, message, 'execution-active')
      }
      if ((record.resumeQueue ?? []).length > 0) {
        // A queued resume already exists (e.g. waiting for capacity): append
        // this request and let the drain start them in order.
        const receipt = await enqueueResume(record, key, message, 'queue')
        scheduleResumeDrain(treeId, key, record.delegationId)
        return receipt
      }
      const plan = await planContinuation({ caller, record, signal: undefined })
      const capability = host.capacity?.(caller)
      if (capability !== undefined && capability !== null && capability.running >= capability.limit) {
        // T04 owns the per-tree FIFO; this build keeps an explicit, structured
        // seam instead of failing blindly or running over capacity.
        return enqueueResume(record, key, message, 'capacity', plan.role.name)
      }
      const attempt = (record.execution.attempt ?? 0) + 1
      const executionId = executionIdFor(record.delegationId, attempt)
      const outcome = await startResume({ record, key, message, plan, executionId, attempt, caller })
      return outcome.receipt
    })
  }

  function assertResumable(record) {
    if (record.childSessionId === null) {
      throw new LiteError('NOT_RESUMABLE', `Delegation ${record.delegationId} has no child session yet; it has not started. Nothing was resumed.`)
    }
    if (record.status === STATUS.CLOSED) {
      throw new LiteError('DELEGATION_CLOSED', `Delegation ${record.delegationId} is closed; it cannot be resumed. Nothing was resumed.`)
    }
    if (record.status === STATUS.NEEDS_VERIFICATION) {
      throw new LiteError('NEEDS_VERIFICATION', `Delegation ${record.delegationId} needs verification; its outcome is unknown. Verify with the host before resuming.`)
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

  async function enqueueResume(record, key, message, why, roleName) {
    const at = now()
    const next = structuredClone(record)
    if (why === 'capacity') {
      if (next.resumeBaseStatus === null || next.resumeBaseStatus === undefined) next.resumeBaseStatus = record.status
      if (record.status !== STATUS.WAITING_CAPACITY) {
        const transitioned = applyTransition(record, {
          to: STATUS.WAITING_CAPACITY,
          at,
          reason: 'resume-capacity-wait',
          callerScope: 'lead',
          evidence: { kind: 'resume-queued', ref: `q-${(record.resumeQueue?.length ?? 0) + 1}` },
        })
        Object.assign(next, transitioned.record)
      }
      next.waitReason = { kind: 'capacity' }
    }
    next.resumeQueue = [...(next.resumeQueue ?? []), { requestId: `q-${(next.resumeQueue?.length ?? 0) + 1}`, message, at }]
    next.updatedAt = at
    try {
      await store.write(TABLES.delegations, key, next)
    } catch (error) {
      throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the queued resume (${describeError(error)}); nothing was started.`, { cause: error })
    }
    const receipt = {
      action: 'resume',
      state: 'queued',
      delegation_id: record.delegationId,
      status: next.status,
      execution_id: record.execution.id,
      child_session_id: record.childSessionId,
      wait_reason: why === 'capacity' || why === 'queue' ? 'capacity' : 'execution-active',
      background: true,
      next_actor: nextActorOf(next.status),
      lifetime: record.lifetime,
      message: why === 'capacity' || why === 'queue'
        ? `Delegation ${record.delegationId} cannot start another execution now: the tree is at capacity. Its resume request is queued; no new execution started and no result version changed.`
        : `Delegation ${record.delegationId} is ${record.status}; the resume request is queued behind the current execution and starts only after its end evidence. No new execution started yet.`,
    }
    if (typeof roleName === 'string' && roleName !== '') receipt.role = roleName
    return receipt
  }

  async function startResume({ record, key, message, plan, executionId, attempt, caller }) {
    const at = now()
    const base = { ...record, resumeQueue: record.resumeQueue ?? [] }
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
      history: starting.execution.history ?? [],
    }
    if (starting.handoff !== null && starting.handoff !== undefined) {
      starting.handoff = { ...starting.handoff, answeredAt: at }
    }
    starting.waitReason = null
    starting.resumeBaseStatus = null
    starting.role = {
      ...starting.role,
      name: plan.role.name,
      source: plan.role.source,
      description: plan.role.description ?? null,
      ...(plan.role.fingerprint === undefined || plan.role.fingerprint === null ? {} : { fingerprint: plan.role.fingerprint }),
      ...(plan.role.bodyDigest === undefined || plan.role.bodyDigest === null ? {} : { bodyDigest: plan.role.bodyDigest }),
      ...(plan.role.scope === undefined || plan.role.scope === null ? {} : { scope: plan.role.scope }),
    }
    try {
      await store.write(TABLES.delegations, key, starting)
    } catch (error) {
      throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the resume attempt for ${record.delegationId} (${describeError(error)}); nothing was started.`, { cause: error })
    }
    let activation
    try {
      activation = await host.startActivation(caller, {
        provider: plan.provider,
        label: `subagent-lite ${record.delegationId} resume`,
        childId: record.childSessionId,
        prompt: [{ type: 'text', text: buildContinuationPrompt(plan.role, { delegationId: record.delegationId, executionId, question: record.handoff?.question ?? null }, message) }],
        inheritContext: plan.provider === 'fork',
        delivery: 'caller',
        signal: undefined,
        role: plan.role,
        grant: plan.grant,
        projectId: plan.projectRoot,
        agentOptions: plan.modelPlan.agentOptions,
        preload: plan.preload,
        knownSkills: plan.knownSkills,
        continuation: true,
      })
    } catch (error) {
      if (errorCodeOf(error) === 'ACTIVATION_LIMIT_REACHED') {
        // The capacity race is a queue, not a failure: restore the previous
        // status and keep the resume request for T04's drain.
        const requeued = structuredClone(record)
        requeued.status = STATUS.WAITING_CAPACITY
        requeued.waitReason = { kind: 'capacity' }
        requeued.resumeBaseStatus = record.resumeBaseStatus ?? record.status
        requeued.resumeQueue = [
          ...(record.resumeQueue ?? []),
          { requestId: `q-${(record.resumeQueue?.length ?? 0) + 1}`, message, at: now() },
        ]
        requeued.updatedAt = now()
        try {
          await store.write(TABLES.delegations, key, requeued)
        } catch {
          // Keep the starting record; T06 reconciles.
        }
        return { receipt: queuedCapacityReceipt(requeued) }
      }
      return { receipt: await recordResumeFailure(record, key, starting, error) }
    }
    const runningAt = now()
    const nativeStart = claimNativeStart(activation.childId)
    const running = applyTransition(starting, {
      to: STATUS.RUNNING,
      at: runningAt,
      reason: 'resume-accepted',
      callerScope: 'lite',
      evidence: { kind: 'resume-accepted', ref: activation.childId },
    }).record
    running.member = { name: activation.name }
    running.childSessionId = activation.childId
    running.execution = { ...running.execution, nativeRunId: nativeStart?.runId ?? activation.runId ?? null, startedAt: runningAt }
    running.delivery = { state: 'received', messageId: activation.messageId ?? null, updatedAt: runningAt }
    running.task.text = null
    try {
      await store.write(TABLES.delegations, key, running)
    } catch (error) {
      log('warn', `subagent-lite: the resumed execution started but its running state could not be recorded for ${record.delegationId}`, error)
    }
    watchActivation({ treeId: record.treeId, key, delegationId: record.delegationId, executionId, fallback: running, activation, caller })
    return {
      receipt: {
        action: 'resume',
        state: 'running',
        delegation_id: record.delegationId,
        status: STATUS.RUNNING,
        role: running.role.name,
        lifetime: running.lifetime,
        member_name: running.member.name,
        child_session_id: running.childSessionId,
        execution_id: executionId,
        background: true,
        next_actor: 'subagent',
        message: `Delegation ${record.delegationId} resumed in the same child session ${running.childSessionId} as new execution ${executionId}. The result is delivered once when this execution ends.`,
      },
    }
  }

  function queuedCapacityReceipt(record) {
    return {
      action: 'resume',
      state: 'queued',
      delegation_id: record.delegationId,
      status: record.status,
      execution_id: record.execution.id,
      child_session_id: record.childSessionId,
      wait_reason: 'capacity',
      background: true,
      next_actor: 'lite',
      lifetime: record.lifetime,
      message: `Delegation ${record.delegationId} cannot start another execution now: the tree is at capacity. Its resume request is queued; no new execution started and no result version changed.`,
    }
  }

  async function recordResumeFailure(record, key, starting, error) {
    const failedAt = now()
    const failed = applyTransition(starting, {
      to: STATUS.FAILED,
      at: failedAt,
      reason: 'resume-failed',
      callerScope: 'lead',
      evidence: { kind: 'resume-failed', ref: errorCodeOf(error) },
    }).record
    failed.execution = { ...failed.execution, endedAt: failedAt }
    const diagnostic = sanitizeText(describeError(error), LIMITS.RESULT_DIAGNOSTIC_MAX)
    failed.result = {
      ...failed.result,
      version: failed.result.version + 1,
      outcome: 'failure',
      stopReason: 'resume-failed',
      summary: null,
      diagnostic,
      returnedAt: failedAt,
      notification: 'none',
      notifiedAt: null,
      evidenceId: failed.evidence.at(-1)?.id ?? null,
    }
    try {
      await store.write(TABLES.delegations, key, failed)
    } catch {
      // Storage unavailable; the start was not confirmed.
    }
    return {
      action: 'resume',
      state: 'failed',
      delegation_id: record.delegationId,
      status: STATUS.FAILED,
      outcome: 'failure',
      result_version: failed.result.version,
      stop_reason: 'resume-failed',
      diagnostic,
      background: false,
      next_actor: 'lead',
      role: record.role.name,
      lifetime: record.lifetime,
      message: `Delegation ${record.delegationId} could not be resumed (${errorCodeOf(error) ?? 'RESUME_FAILED'}): ${diagnostic}`,
    }
  }

  /**
   * Drain one per-delegation serialized resume request. Called after every
   * execution end (activation settlement or native end evidence). T04's ready
   * queue may call it too; the persisted `resumeQueue` is the seam.
   */
  async function drainResumes(treeId, key, delegationId) {
    const caller = callersByTree.get(treeId)
    if (caller === undefined) return
    await withTreeLock(treeId, async () => {
      let record
      try {
        record = await store.read(TABLES.delegations, key)
      } catch {
        return
      }
      if (record === undefined || record === null) return
      const queue = record.resumeQueue ?? []
      if (queue.length === 0) return
      if (isExecutionActive(record)) return
      if (record.status === STATUS.NEEDS_VERIFICATION || record.status === STATUS.CLOSED) return
      if ([STATUS.PENDING_VALIDATION, STATUS.ACCEPTED, STATUS.WAITING_DEPENDENCY, STATUS.FROZEN, STATUS.RECLAIMED].includes(record.status)) return
      const capability = host.capacity?.(caller)
      if (capability !== undefined && capability !== null && capability.running >= capability.limit) {
        if (record.status !== STATUS.WAITING_CAPACITY) {
          const next = applyTransition(record, {
            to: STATUS.WAITING_CAPACITY,
            at: now(),
            reason: 'resume-capacity-wait',
            callerScope: 'lite',
            evidence: { kind: 'resume-queued', ref: queue[0].requestId },
          }).record
          next.waitReason = { kind: 'capacity' }
          next.resumeBaseStatus = record.resumeBaseStatus ?? record.status
          try {
            await store.write(TABLES.delegations, key, next)
          } catch (error) {
            log('warn', `subagent-lite: could not mark ${delegationId} waiting for capacity`, error)
          }
        }
        return
      }
      const entry = queue[0]
      const rest = queue.slice(1)
      let plan
      try {
        plan = await planContinuation({ caller, record, signal: undefined })
      } catch (error) {
        // Role/trust/model revalidation failed for the queued continuation:
        // reject it without starting anything or changing the record's result.
        const rejected = structuredClone(record)
        rejected.resumeQueue = rest
        rejected.resumeBaseStatus = null
        if (rejected.status === STATUS.WAITING_CAPACITY) {
          rejected.status = record.resumeBaseStatus ?? STATUS.WAITING_LEAD
          rejected.waitReason = null
        }
        rejected.evidence = [
          ...rejected.evidence,
          {
            id: `e-${rejected.evidence.length + 1}`,
            kind: 'resume-rejected',
            at: now(),
            reason: 'resume-revalidation-failed',
            callerScope: 'lite',
            ref: errorCodeOf(error),
          },
        ]
        rejected.updatedAt = now()
        try {
          await store.write(TABLES.delegations, key, rejected)
        } catch {
          // Keep the queue entry; the next end evidence retries revalidation.
        }
        return
      }
      const attempt = (record.execution.attempt ?? 0) + 1
      const executionId = executionIdFor(record.delegationId, attempt)
      const base = structuredClone(record)
      base.resumeQueue = rest
      await startResume({ record: base, key, message: entry.message, plan, executionId, attempt, caller })
    })
  }

  function scheduleResumeDrain(treeId, key, delegationId) {
    Promise.resolve().then(() => drainResumes(treeId, key, delegationId)).catch(error => {
      log('error', `subagent-lite: resume queue drain for ${delegationId} failed`, error)
    })
  }

  // ---- cancel / stop / accept / close ------------------------------------

  async function cancel(input, caller) {
    assertLead(caller, 'cancel delegations')
    const treeId = caller.rootId
    // Lock-free status read: a start that is in progress holds the tree lock,
    // and a cancel racing it must report the true current state immediately
    // (never block, never turn into a stop, never write).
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
    if (observed.status === STATUS.STARTING || observed.status === STATUS.RUNNING || observed.status === STATUS.STOPPING || observed.status === STATUS.WAITING_LEAD) {
      return observedNotCancelled(`Delegation ${observed.delegationId} is already ${observed.status}: the start already happened, so cancel is not converted into a stop and nothing changed. Use stop with execution_id ${observed.execution.id ?? 'unknown'} to target the active execution.`)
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
    if (![STATUS.PENDING_VALIDATION, STATUS.ACCEPTED, STATUS.WAITING_DEPENDENCY, STATUS.WAITING_CAPACITY, STATUS.FROZEN].includes(observed.status)) {
      return observedNotCancelled(`Delegation ${observed.delegationId} is ${observed.status}; only a request that has not been dispatched can be cancelled. Nothing changed.`)
    }
    return withTreeLock(treeId, async () => {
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
        if (queue.length === 0) {
          return notCancelled(`Delegation ${record.delegationId} already has a child session; only a request that has not been dispatched can be cancelled. Use stop for its execution. Nothing changed.`)
        }
        const next = structuredClone(record)
        const baseStatus = next.resumeBaseStatus ?? STATUS.PENDING_ACCEPTANCE
        next.resumeQueue = []
        next.resumeBaseStatus = null
        if (next.status === STATUS.WAITING_CAPACITY) next.status = baseStatus
        next.waitReason = null
        next.updatedAt = now()
        await removeFromTreeQueue(treeId, record.delegationId)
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
          message: `The queued resume request for delegation ${record.delegationId} was withdrawn. Its existing child session and previous result are unchanged.`,
        }
      }
      // Not dispatched and no child session: revoke the record entirely so no
      // queued record remains.
      const at = now()
      const cancelled = applyTransition(record, {
        to: STATUS.CLOSED,
        at,
        reason: 'cancelled-before-dispatch',
        callerScope: 'lead',
        evidence: { kind: 'cancelled', ref: null },
      }).record
      cancelled.cancelled = { at, by: 'lead' }
      cancelled.waitReason = null
      cancelled.resumeQueue = []
      cancelled.resumeBaseStatus = null
      try {
        await store.write(TABLES.delegations, key, cancelled)
      } catch (error) {
        throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the cancellation of ${record.delegationId} (${describeError(error)}).`, { cause: error })
      }
      await removeFromTreeQueue(treeId, record.delegationId)
      return {
        action: 'cancel',
        state: 'cancelled',
        cancellation: 'before-dispatch',
        delegation_id: record.delegationId,
        status: STATUS.CLOSED,
        next_actor: 'none',
        role: record.role.name,
        lifetime: record.lifetime,
        message: `Delegation ${record.delegationId} was cancelled before dispatch. No child session was created and no queued record remains.`,
      }
    })
  }

  async function removeFromTreeQueue(treeId, delegationId) {
    try {
      const tree = await store.read(TABLES.trees, treeId)
      if (tree === undefined || tree === null || !Array.isArray(tree.queue) || tree.queue.length === 0) return
      const queue = tree.queue.filter(entry =>
        entry?.delegationId !== delegationId
        && entry?.delegation_id !== delegationId
        && entry?.id !== delegationId)
      if (queue.length === tree.queue.length) return
      const next = { ...tree, queue, updatedAt: now() }
      await store.write(TABLES.trees, treeId, next)
    } catch (error) {
      log('warn', `subagent-lite: could not remove ${delegationId} from the tree queue`, error)
    }
  }

  async function stop(input, caller) {
    assertLead(caller, 'stop executions')
    const treeId = caller.rootId
    return withTreeLock(treeId, async () => {
      const record = await loadRecord(treeId, input.delegationId, 'stop')
      if (input.executionId === undefined || input.executionId === null) {
        throw new LiteError('INVALID_ARGUMENT', 'stop requires execution_id: it targets one specific active execution, for example {"action":"stop","delegation_id":"d-1","execution_id":"r-1-1"}. Nothing was changed.')
      }
      if (record.execution.id !== input.executionId) {
        throw new LiteError('STALE_EXECUTION', `Execution ${input.executionId} is not the current execution of delegation ${record.delegationId} (current: ${record.execution.id ?? 'none'}). Nothing was stopped and no newer execution or other member was affected.`)
      }
      const key = delegationKey(treeId, record.delegationId)
      if (record.status === STATUS.STOPPING) {
        return stopReceipt(record, 'stopping', `Stop was already requested for execution ${input.executionId}; it is still stopping and end evidence has not arrived. Capacity and ownership remain with this execution.`)
      }
      if (record.status !== STATUS.RUNNING) {
        throw new LiteError('NOT_RUNNING', `Delegation ${record.delegationId} is ${record.status}; there is no running execution ${input.executionId} to stop. Nothing was changed.`)
      }
      const at = now()
      const stopping = applyTransition(record, {
        to: STATUS.STOPPING,
        at,
        reason: 'stop-requested',
        callerScope: 'lead',
        evidence: { kind: 'stop-requested', ref: input.executionId },
      }).record
      stopping.stop = { executionId: input.executionId, requestedAt: at, requestedBy: 'lead' }
      stopping.waitReason = { kind: 'stop-pending' }
      try {
        await store.write(TABLES.delegations, key, stopping)
      } catch (error) {
        throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the stop request for ${record.delegationId} (${describeError(error)}); the host interrupt was not sent.`, { cause: error })
      }
      try {
        await host.interrupt(caller, record.childSessionId, input.executionId)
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
        throw new LiteError('INTERRUPT_FAILED', `The host rejected the stop request for execution ${input.executionId}: ${describeError(error)}. Nothing was stopped.`, { cause: error })
      }
      return stopReceipt(stopping, 'stopping', `Stop requested for execution ${input.executionId} of delegation ${record.delegationId}. A successful interrupt request is not end evidence: it remains stopping and keeps capacity and ownership until the host confirms the execution ended.`)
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
        && (record.status === STATUS.ACCEPTED_RESULT || record.status === STATUS.IN_RETENTION)) {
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
      const accepted = applyTransition(record, {
        to: STATUS.ACCEPTED_RESULT,
        at,
        reason: 'result-accepted',
        callerScope: 'lead',
        evidence: { kind: 'acceptance', ref: String(input.resultVersion) },
      }).record
      accepted.acceptance = { resultVersion: input.resultVersion, acceptedAt: at, acceptedBy: 'lead' }
      accepted.retention = { ...accepted.retention, baseLeadStep: accepted.retention.baseLeadStep ?? null, acceptedAt: at }
      try {
        await store.write(TABLES.delegations, key, accepted)
      } catch (error) {
        throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the acceptance of delegation ${record.delegationId} (${describeError(error)}); nothing changed.`, { cause: error })
      }
      return acceptReceipt(accepted, 'accepted', `Delegation ${record.delegationId} result version ${input.resultVersion} accepted. Acceptance is recorded; the native teams board was not changed.`)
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
      accepted_version: input_version(record),
      next_actor: nextActorOf(record.status),
      lifetime: record.lifetime,
      member_name: record.member.name,
      child_session_id: record.childSessionId,
      execution_id: record.execution.id,
      message,
    }
  }

  function input_version(record) {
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
      const hadSuccess = (record.execution.history ?? []).some(entry => entry.outcome === 'success')
      if (hadSuccess) {
        throw new LiteError('NOT_CLOSABLE', `Delegation ${record.delegationId} already produced a successful result; its failure cannot be closed as if it had no successful result. Nothing changed.`)
      }
      const at = now()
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
      }
      closed.retention = { ...closed.retention, closedAt: at }
      closed.waitReason = null
      try {
        await store.write(TABLES.delegations, key, closed)
      } catch (error) {
        throw new LiteError('STORAGE_WRITE_FAILED', `Could not record the closure of delegation ${record.delegationId} (${describeError(error)}); nothing changed.`, { cause: error })
      }
      return closeReceipt(closed, 'closed', `Delegation ${record.delegationId} closed for result version ${requestedVersion}. The real failure (${closed.result.stopReason ?? 'unknown'}) and diagnostic are preserved, the native failed session ${closed.childSessionId ?? 'none'} remains openable, and no teams task was completed or returned.`)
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

  /** Record a native `subagent/start` fact; consumed when the execution is recorded. */
  function noteNativeStart(info) {
    rememberNativeStart(info)
  }

  /**
   * Correlate native `subagent/end` evidence. It is end evidence only for the
   * execution's own run (stale run ids are ignored), settles a stopping
   * execution by its real outcome, and closes the open execution of a handoff.
   */
  async function noteNativeEnd(info) {
    if (info === null || typeof info !== 'object' || typeof info.id !== 'string' || typeof info.runId !== 'string') return
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch {
      return
    }
    const candidate = all.find(record => record.childSessionId === info.id)
    if (candidate === undefined) return
    const treeId = candidate.treeId
    const key = delegationKey(treeId, candidate.delegationId)
    await withTreeLock(treeId, async () => {
      let record
      try {
        record = await store.read(TABLES.delegations, key)
      } catch {
        return
      }
      if (record === undefined || record === null) return
      if (record.childSessionId !== info.id) return
      const runId = record.execution.nativeRunId
      if (runId !== null && runId !== undefined && runId !== info.runId) return
      if (record.execution.id === null) return
      const token = tokenOf(treeId, record.delegationId, record.execution.id)
      nativeEnds.set(token, info)
      if (record.status === STATUS.WAITING_LEAD && record.handoff !== null && record.handoff !== undefined && record.handoff.executionId === record.execution.id) {
        await settleExecution({
          treeId,
          key,
          delegationId: record.delegationId,
          executionId: record.execution.id,
          fallback: record,
          caller: callersByTree.get(treeId),
          outcome: { ok: true, result: { stopReason: info.stopReason, output: info.lastAssistantMessage ?? [] } },
        })
        scheduleResumeDrain(treeId, key, record.delegationId)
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
          outcome: { ok: true, result: { stopReason: info.stopReason, output: info.lastAssistantMessage ?? [] } },
        })
        if (settled !== null) resolveWaiter(token, settled)
        scheduleResumeDrain(treeId, key, record.delegationId)
        return
      }
      if ((record.status === STATUS.RUNNING || record.status === STATUS.STARTING) && !watched.has(token)) {
        // No activation watcher owns this execution (for example after a
        // process restart): the native end evidence is the settle path.
        const settled = await settleExecution({
          treeId,
          key,
          delegationId: record.delegationId,
          executionId: record.execution.id,
          fallback: record,
          caller: callersByTree.get(treeId),
          outcome: { ok: true, result: { stopReason: info.stopReason, output: info.lastAssistantMessage ?? [] } },
        })
        if (settled !== null) resolveWaiter(token, settled)
        scheduleResumeDrain(treeId, key, record.delegationId)
      }
      // For a running execution the activation result settles; the recorded end
      // evidence is merged if that settlement arrives without a diagnostic.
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
    // Keep general-purpose inside the bound even when a large catalog of
    // dedicated roles exists; the Lead must always be able to see it.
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

  /**
   * Continuation hook for T03: re-read the latest definition of the role's
   * own source, re-check trust and host authorization, and re-resolve the
   * model plan before a new execution starts. A deleted, invalidated or
   * untrusted definition rejects; the role is never switched to a different
   * source or to general-purpose.
   * @param {{ caller: object, record: object, signal?: AbortSignal }} input
   */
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
    const capability = host.checkStart({ provider, inheritContext: provider === 'fork', needsAgentOptions: modelPlan.agentOptions !== undefined })
    if (capability !== null && capability.ok === false) {
      throw new LiteError(capability.code ?? 'CAPABILITY_UNAVAILABLE', capability.message ?? 'The host cannot continue this execution safely.', { cause: undefined })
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
    if (delegationId !== undefined && delegationId !== null) {
      const record = await store.read(TABLES.delegations, delegationKey(treeId, delegationId))
      if (record === undefined) {
        if (await findOtherTree(treeId, delegationId)) {
          throw new LiteError('CROSS_TREE_DENIED', `Delegation ${delegationId} belongs to another agent tree. Delegations are visible only inside the tree where they were accepted; nothing was read.`)
        }
        throw new LiteError('DELEGATION_NOT_FOUND', `No delegation ${delegationId} exists in this agent tree. Use AgentControl {"action":"status"} to list this tree's delegations.`)
      }
      return {
        action: 'status',
        state: 'ok',
        delegation: statusView(record),
        message: `Delegation ${delegationId} is ${record.status}; next: ${nextActorOf(record.status)}.`,
      }
    }
    let all
    try {
      all = await store.list(TABLES.delegations)
    } catch (error) {
      throw new LiteError('STORAGE_READ_FAILED', `Could not read delegation status (${describeError(error)}).`)
    }
    const inTree = all.filter(record => record.treeId === treeId)
    inTree.sort((a, b) => delegationNumber(b.delegationId) - delegationNumber(a.delegationId))
    const shown = inTree.slice(0, LIMITS.STATUS_LIST_MAX)
    return {
      action: 'status',
      state: 'ok',
      delegations: shown.map(statusView),
      total: inTree.length,
      truncated: inTree.length > shown.length,
      message: inTree.length === 0
        ? 'No delegations exist in this agent tree yet.'
        : `${inTree.length} delegation(s) in this tree${inTree.length > shown.length ? `; showing the newest ${shown.length}` : ''}.`,
    }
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
    return resultView(record)
  }

  // ---- Views --------------------------------------------------------------

  function identityFields(record) {
    const fields = { role: record.role.name, lifetime: record.lifetime }
    if (record.member.name !== null) fields.member_name = record.member.name
    if (record.childSessionId !== null) fields.child_session_id = record.childSessionId
    if (record.execution.id !== null) fields.execution_id = record.execution.id
    return fields
  }

  function statusView(record) {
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
    if (record.waitReason !== null) view.wait_reason = record.waitReason.kind
    if (record.task.teamTaskId !== null) view.task_id = record.task.teamTaskId
    if (record.result.version > 0) view.result_version = record.result.version
    if (record.result.notification !== 'none') view.notification = record.result.notification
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
    return view
  }

  function resultView(record) {
    const base = { action: 'result', delegation_id: record.delegationId, status: record.status }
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
      if (record.result.version > 0) {
        view.task_returns = (record.taskReturns ?? []).map(item => ({ ...item }))
      }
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

  function receiptFromRecord(record) {
    const receipt = {
      delegation_id: record.delegationId,
      status: record.status,
      role: record.role.name,
      lifetime: record.lifetime,
      background: true,
      next_actor: nextActorOf(record.status),
      message: `Delegation ${record.delegationId} is ${record.status}; next: ${nextActorOf(record.status)}.`,
    }
    if (record.member.name !== null) receipt.member_name = record.member.name
    if (record.childSessionId !== null) receipt.child_session_id = record.childSessionId
    if (record.execution.id !== null) receipt.execution_id = record.execution.id
    if (record.waitReason !== null) receipt.wait_reason = record.waitReason.kind
    if (record.status === STATUS.RUNNING) {
      receipt.message = `Delegation ${record.delegationId} started in the background with role ${record.role.name}. Member ${record.member.name} (child session ${record.childSessionId}, execution ${record.execution.id}); the final result is delivered to the Lead once.`
    }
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
      receipt.message = record.result.outcome === 'success'
        ? `Delegation ${record.delegationId} finished and returned a final result (version ${record.result.version}). The tool return is the one terminal delivery; nothing else is notified. Acceptance is still required.`
        : `Delegation ${record.delegationId} failed with a final result (version ${record.result.version}). The tool return is the one terminal delivery; nothing is retried automatically.`
      return receipt
    }
    return receipt
  }

  function handoffReceipt(record) {
    return {
      action: 'handoff',
      state: 'waiting-lead',
      delegation_id: record.delegationId,
      status: record.status,
      execution_id: record.execution.id,
      question: record.handoff.question,
      next_actor: 'lead',
      lifetime: record.lifetime,
      member_name: record.member.name ?? undefined,
      child_session_id: record.childSessionId ?? undefined,
      message: `Delegation ${record.delegationId} handed control back to the Lead and waits for a decision. This ends the current execution; the delegation, child session and task ownership stay with this work. It is not success or acceptance.`,
    }
  }

  return {
    createDelegation,
    control,
    planContinuation,
    noteNativeStart,
    noteNativeEnd,
    drainResumes,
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
