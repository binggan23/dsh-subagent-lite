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
import { buildPromptText } from './prompt.js'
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
  const now = () => clock.now()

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

    const treeId = caller.rootId
    return withTreeLock(treeId, async () => {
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
        if (store.isUnknownOutcome(error)) return verificationReceipt(record, 'the acceptance write outcome is unknown')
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
        return verificationReceipt(record, `the acceptance commit was not confirmed: ${describeError(error)}`)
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
        return await recordRejection({ key, delegationId, starting: preStart, code: 'ROLE_LOOKUP_FAILED', message: `The role could not be re-read at start: ${describeError(error)}` })
      }
      if (latest === undefined || latest.available === false) {
        return await recordRejection({ key, delegationId, starting: preStart, code: 'ROLE_UNAVAILABLE', message: `Role ${JSON.stringify(args.role)} is no longer available at start (deleted, invalid, or trust withdrawn). Nothing was started; the system does not fall back to a wider role.` })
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
          return await recordRejection({ key, delegationId, starting: preStart, code: 'ROLE_SKILL_UNAVAILABLE', message: `Preload skill ${JSON.stringify(name)} could not be read at start: ${describeError(error)}` })
        }
        if (skill === undefined) {
          return await recordRejection({ key, delegationId, starting: preStart, code: 'ROLE_SKILL_UNAVAILABLE', message: `Preload skill ${JSON.stringify(name)} is not available at start. Nothing was started.` })
        }
        preload.push({ name, content: skill.content })
      }
      try {
        modelPlan = await host.resolveModel({ caller, role: latest, model: args.model, thinking: args.thinking, signal })
      } catch (error) {
        return await recordRejection({ key, delegationId, starting: preStart, code: errorCodeOf(error) ?? 'MODEL_UNAVAILABLE', message: `The model selection is no longer valid at start: ${describeError(error)}` })
      }
      const modelCapability = host.checkStart({ provider, inheritContext: args.inheritContext, needsAgentOptions: modelPlan.agentOptions !== undefined })
      if (modelCapability !== null && modelCapability.ok === false) {
        return await recordRejection({ key, delegationId, starting: preStart, code: modelCapability.code ?? 'CAPABILITY_UNAVAILABLE', message: modelCapability.message ?? 'This host cannot apply the requested model or thinking override.' })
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
        return verificationReceipt(accepted, `the start attempt could not be recorded: ${describeError(error)}`)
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
        return recordStartFailure({ key, delegationId, starting, error })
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
      running.execution = { ...running.execution, nativeRunId: null, startedAt: runningAt }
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
      watchActivation({ treeId, key, delegationId, fallback: running, activation, caller })
      return receiptFromRecord(running)
    })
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

  function watchActivation({ treeId, key, delegationId, fallback, activation, caller }) {
    let settled = false
    let resultPromise
    try {
      resultPromise = Promise.resolve(activation.result)
    } catch (error) {
      resultPromise = Promise.reject(error)
    }
    const settle = (outcome) => {
      if (settled) return
      settled = true
      withTreeLock(treeId, () => settleExecution({ key, delegationId, fallback, caller, outcome }))
        .catch(error => log('error', `subagent-lite: settlement of ${delegationId} failed`, error))
    }
    resultPromise.then(
      result => settle({ ok: true, result }),
      error => settle({ ok: false, error }),
    )
  }

  function pickBase(stored, fallback) {
    if (stored === undefined || stored === null) return fallback
    if (stored.result.version > 0) return stored
    if (stored.status === STATUS.RUNNING
      || stored.status === STATUS.PENDING_ACCEPTANCE || stored.status === STATUS.FAILED
      || stored.status === STATUS.NEEDS_VERIFICATION) {
      return stored
    }
    // `starting`/`accepted` in storage is older than the running record held
    // by this process (the running write may have failed after creation).
    return fallback
  }

  async function settleExecution({ key, delegationId, fallback, caller, outcome }) {
    let stored
    try {
      stored = await store.read(TABLES.delegations, key)
    } catch (error) {
      log('warn', `subagent-lite: could not re-read ${delegationId} before recording its result`, error)
    }
    const base = pickBase(stored, fallback)
    // A final result is delivered at most once; a duplicate settlement of the
    // same activation must not notify again.
    if (base.result.version > 0
      && (base.status === STATUS.PENDING_ACCEPTANCE || base.status === STATUS.FAILED
        || base.status === STATUS.ACCEPTED_RESULT || base.status === STATUS.CLOSED
        || base.status === STATUS.IN_RETENTION || base.status === STATUS.RECLAIMED)) {
      return
    }

    let stopReason
    let summary
    let diagnostic
    let succeeded
    if (outcome.ok) {
      const result = outcome.result ?? {}
      stopReason = typeof result.stopReason === 'string' && result.stopReason !== '' ? result.stopReason : 'error'
      summary = sanitizeText(textFromContentBlocks(result.output), LIMITS.RESULT_SUMMARY_MAX)
      diagnostic = sanitizeText(typeof result.diagnostic === 'string' ? result.diagnostic : '', LIMITS.RESULT_DIAGNOSTIC_MAX)
      succeeded = stopReason === 'completed'
    } else {
      stopReason = 'error'
      summary = ''
      diagnostic = sanitizeText(describeError(outcome.error), LIMITS.RESULT_DIAGNOSTIC_MAX)
      succeeded = false
    }

    const token = `${base.treeId}/${base.delegationId}/${base.execution.id}/${base.result.version + 1}`
    const settledAt = now()
    const transitioned = applyTransition(base, {
      to: succeeded ? STATUS.PENDING_ACCEPTANCE : STATUS.FAILED,
      at: settledAt,
      reason: succeeded ? 'execution-completed' : 'execution-failed',
      callerScope: 'lite',
      evidence: { kind: 'result', ref: stopReason },
    })
    const next = transitioned.record
    next.execution = { ...next.execution, endedAt: settledAt }
    next.result = {
      ...next.result,
      version: next.result.version + 1,
      outcome: succeeded ? 'success' : 'failure',
      stopReason,
      summary: summary === '' ? null : summary,
      diagnostic: diagnostic === '' ? null : diagnostic,
      returnedAt: settledAt,
      notification: 'pending-delivery',
      notifiedAt: null,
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
      return
    }

    if (notified.has(token)) return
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
      return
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

  async function control(input, caller) {
    if (!IMPLEMENTED_CONTROL_ACTIONS.includes(input.action)) {
      throw new LiteError('ACTION_NOT_SUPPORTED', `AgentControl action ${JSON.stringify(input.action)} is not available in this build; a later ticket implements it. Nothing was changed.`)
    }
    if (input.action === 'roles') return listRoles(caller)
    if (input.action === 'status') return delegationStatus(caller, input.delegationId)
    return delegationResult(caller, input.delegationId)
  }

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
      return {
        ...base,
        state: 'unfinished',
        next_actor: actor,
        message: `Delegation ${record.delegationId} is ${record.status}; it is not finished and no final result exists yet.`,
      }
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
      message: `No result is recorded for delegation ${record.delegationId}.`,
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

  function verificationReceipt(record, detail) {
    const safeDetail = sanitizeText(detail, 240)
    return {
      delegation_id: record.delegationId,
      status: STATUS.NEEDS_VERIFICATION,
      role: record.role.name,
      lifetime: record.lifetime,
      background: true,
      next_actor: 'lead',
      error_code: 'STORAGE_OUTCOME_UNKNOWN',
      message: `A storage write for delegation ${record.delegationId} had an unknown outcome, so nothing was started. Verify with the host before retrying; do not resubmit blindly (${safeDetail}).`,
    }
  }

  return {
    createDelegation,
    control,
    planContinuation,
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
