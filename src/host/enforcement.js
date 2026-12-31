/**
 * Runtime role enforcement for managed subagents.
 *
 * - A per-agent role session captures the grant at execution start.
 * - `agent.ctx.tools.restrict` hides forbidden business tools and management
 *   tools from the model.
 * - A monotonic `ctx.tools.guard` re-checks the cached session at call time.
 * - A global `tools/pre-execute` listener re-reads the latest role definition
 *   and host authorization before every restricted call; the effective grant
 *   is always the intersection of the start grant and the latest definition,
 *   and an invalid/deleted/untrusted definition denies.
 * - The pre-step listener injects preload skills on the first step and
 *   enforces the per-execution `max_steps` model-step budget.
 * All agent-scoped disposers are kept and released on agent disposal and on
 * plugin unload.
 */
import { randomUUID } from 'node:crypto'
import { describeError } from '../core/errors.js'
import {
  SUBAGENT_DENIED_TOOL_NAMES,
  catalogSkillNames,
  intersectSet,
  isBusinessToolName,
  isCollaborationToolName,
  SKILL_TOOL_NAME,
} from '../core/authority.js'
import { renderPreloadMessage } from '../core/skills.js'

function readService(ctx, name) {
  if (ctx === undefined || ctx === null) return undefined
  if (typeof ctx.get === 'function') return ctx.get(name)
  return ctx[name]
}

function warn(logger, message, error) {
  if (logger === undefined || logger === null) return
  const write = typeof logger.warn === 'function' ? logger.warn.bind(logger) : undefined
  if (write === undefined) return
  if (error === undefined) write(message)
  else write(message, error)
}

export function createRoleEnforcement({ ctx, catalog, roleFacts, projectRootOf, logger }) {
  /** @type {Map<string, object>} agent id -> role session */
  const sessions = new Map()
  /** @type {Map<string, object[]>} parent agent id -> pending start intents */
  const pending = new Map()
  /** @type {Map<string, object>} resumed child id -> expected continuation intent */
  const pendingContinuations = new Map()

  function deny(code, reason) {
    return { reason, info: { name: 'LiteError', code } }
  }

  function toolNamesNow() {
    const tools = readService(ctx, 'tools')
    try {
      return (tools?.getAll?.() ?? []).map(definition => definition.name)
    } catch {
      return []
    }
  }

  function businessNow(knownTools) {
    return (knownTools ?? toolNamesNow()).filter(isBusinessToolName)
  }

  function refreshRestriction(session) {
    if (session.restriction !== undefined && session.restriction !== null) {
      try {
        session.restriction()
      } catch (error) {
        warn(logger, 'subagent-lite: could not release a role tool restriction', error)
      }
      session.restriction = null
    }
    const denyNames = new Set(SUBAGENT_DENIED_TOOL_NAMES)
    for (const name of businessNow(session.knownTools)) {
      if (!session.effectiveTools.has(name)) denyNames.add(name)
    }
    if (session.effectiveSkills.size === 0) denyNames.add(SKILL_TOOL_NAME)
    try {
      const scoped = session.agent.ctx?.tools
      if (scoped !== undefined && typeof scoped.restrict === 'function') {
        session.restriction = scoped.restrict({ deny: [...denyNames] })
      }
    } catch (error) {
      warn(logger, 'subagent-lite: could not install a role tool restriction; the guard still enforces it', error)
    }
  }

  function disposeAgentSession(session) {
    if (session.restriction !== null) {
      try {
        session.restriction()
      } catch {
        // The agent scope may already be gone.
      }
      session.restriction = null
    }
    for (const dispose of session.disposers.splice(0).reverse()) {
      try {
        dispose()
      } catch {
        // Releasing is best effort; the guard's session is removed below.
      }
    }
    sessions.delete(session.agentId)
  }

  function denialForCall(session, name, args) {
    if (session.invalid !== null) return { code: 'ROLE_TOOL_DENIED', reason: `Role "${session.roleName}" is no longer available: ${session.invalid}` }
    if (name === SKILL_TOOL_NAME) {
      const requested = args?.name
      if (typeof requested !== 'string') return undefined
      if (!session.effectiveSkills.has(requested)) {
        return { code: 'ROLE_SKILL_DENIED', reason: `Skill "${requested}" is not allowed by role "${session.roleName}" for this execution.` }
      }
      if (session.catalogSkills !== null && !session.catalogSkills.has(requested)) {
        return { code: 'ROLE_SKILL_DENIED', reason: `Skill "${requested}" is not available in the current host skill catalog.` }
      }
      return undefined
    }
    if (isCollaborationToolName(name)) return undefined
    if (!isBusinessToolName(name)) return undefined
    if (session.effectiveTools.has(name)) return undefined
    return { code: 'ROLE_TOOL_DENIED', reason: `Tool "${name}" is not allowed by role "${session.roleName}" for this execution.` }
  }

  /**
   * Re-read the latest definition from the role's own source, intersect with
   * the grant captured at start, and update the session. Returns a denial or
   * null.
   */
  async function revalidate(session, signal) {
    const root = readService(ctx, 'subagents')?.rootOf?.(session.agent)
    if (root === undefined) {
      session.invalid = 'the agent tree is no longer available'
      session.effectiveTools = new Set()
      session.effectiveSkills = new Set()
      refreshRestriction(session)
      return { code: 'ROLE_TOOL_DENIED', reason: `Role "${session.roleName}" cannot be verified: the agent tree is unavailable.` }
    }
    let currentProject
    try {
      currentProject = await projectRootOf(root, signal)
    } catch (error) {
      session.invalid = `the project root could not be resolved (${describeError(error)})`
      session.effectiveTools = new Set()
      session.effectiveSkills = new Set()
      refreshRestriction(session)
      return { code: 'ROLE_TOOL_DENIED', reason: `Role "${session.roleName}" cannot be verified: the project root changed or is unavailable.` }
    }
    if (currentProject !== session.projectRoot) {
      session.invalid = 'the project changed since this execution was granted'
      session.effectiveTools = new Set()
      session.effectiveSkills = new Set()
      refreshRestriction(session)
      return { code: 'ROLE_TOOL_DENIED', reason: `Role "${session.roleName}" was granted in a different project; nothing is allowed in the new project.` }
    }
    let facts
    try {
      facts = await roleFacts(root, session.projectRoot, signal)
    } catch (error) {
      session.invalid = `the host role authorization could not be read (${describeError(error)})`
      session.effectiveTools = new Set()
      session.effectiveSkills = new Set()
      refreshRestriction(session)
      return { code: 'ROLE_TOOL_DENIED', reason: `Role "${session.roleName}" cannot be verified against host authorization.` }
    }
    session.knownTools = facts.knownTools
    session.knownSkills = facts.knownSkills
    session.catalogSkills = new Set(catalogSkillNames(facts.knownSkills))
    let latest
    try {
      latest = await catalog.getForSource(session.roleName, {
        source: session.roleSource,
        projectRoot: session.projectRoot,
        knownTools: facts.knownTools,
        knownSkills: facts.knownSkills,
      })
    } catch (error) {
      latest = { role: undefined, diagnostic: describeError(error) }
    }
    if (latest.role === undefined || latest.role.available === false) {
      session.invalid = latest.role?.reason ?? 'the latest definition is invalid, deleted, or untrusted'
      session.effectiveTools = new Set()
      session.effectiveSkills = new Set()
      refreshRestriction(session)
      return { code: 'ROLE_TOOL_DENIED', reason: `Role "${session.roleName}" is no longer available (${session.invalid}). Nothing broader is allowed.` }
    }
    const latestTools = latest.role.scope.tools.mode === 'inherit'
      ? new Set(businessNow(facts.knownTools))
      : new Set(latest.role.scope.tools.names)
    const latestSkills = latest.role.scope.skills.mode === 'inherit'
      ? new Set(catalogSkillNames(facts.knownSkills))
      : new Set(latest.role.scope.skills.names)
    session.effectiveTools = intersectSet(session.grantedTools, latestTools)
    session.effectiveSkills = intersectSet(session.grantedSkills, latestSkills)
    session.invalid = null
    refreshRestriction(session)
    return null
  }

  async function onPreExecute(exec, next) {
    const agent = exec?.agent
    const session = agent === undefined || agent === null ? undefined : sessions.get(agent.id)
    if (session === undefined) return next()
    const name = exec.name
    if (name !== SKILL_TOOL_NAME && !isBusinessToolName(name)) return next()
    const denial = await revalidate(session, exec.signal)
    if (denial !== null) {
      return {
        kind: 'deny',
        reason: denial.reason,
        info: { name: 'LiteError', code: denial.code },
      }
    }
    const callDenial = denialForCall(session, name, exec.arguments)
    if (callDenial !== undefined) {
      return {
        kind: 'deny',
        reason: callDenial.reason,
        info: { name: 'LiteError', code: callDenial.code },
      }
    }
    return next()
  }

  /** Synchronous monotonic guard: never re-permits after a mask bypass. */
  function guard(exec) {
    const agent = exec?.agent
    if (agent === undefined || agent === null) return undefined
    const session = sessions.get(agent.id)
    if (session === undefined) return undefined
    const name = exec.name
    if (SUBAGENT_DENIED_TOOL_NAMES.includes(name)) {
      return deny('ROLE_MANAGEMENT_DENIED', `Tool "${name}" is management or delegation authority and is never available to a subagent.`)
    }
    if (isCollaborationToolName(name)) return undefined
    if (name === SKILL_TOOL_NAME) {
      const requested = exec.arguments?.name
      if (typeof requested === 'string' && !session.effectiveSkills.has(requested)) {
        return deny('ROLE_SKILL_DENIED', `Skill "${requested}" is not allowed by role "${session.roleName}" for this execution.`)
      }
      if (typeof requested === 'string' && session.catalogSkills !== null && !session.catalogSkills.has(requested)) {
        return deny('ROLE_SKILL_DENIED', `Skill "${requested}" is not available in the current host skill catalog.`)
      }
      if (session.invalid !== null) return deny('ROLE_SKILL_DENIED', `Role "${session.roleName}" is no longer available: ${session.invalid}`)
      return undefined
    }
    if (!isBusinessToolName(name)) return undefined
    if (session.invalid !== null) return deny('ROLE_TOOL_DENIED', `Role "${session.roleName}" is no longer available: ${session.invalid}`)
    if (session.effectiveTools.has(name)) return undefined
    return deny('ROLE_TOOL_DENIED', `Tool "${name}" is not allowed by role "${session.roleName}" for this execution.`)
  }

  function attach(agent, intent) {
    if (sessions.has(agent.id)) return sessions.get(agent.id)
    const { role, projectId, grant, preload } = intent
    const knownTools = toolNamesNow()
    const knownSkills = intent.knownSkills ?? []
    const business = businessNow(knownTools)
    const grantedTools = grant.tools === null ? new Set(business) : new Set(grant.tools)
    const grantedSkills = grant.skills === null ? new Set(catalogSkillNames(knownSkills)) : new Set(grant.skills)
    const session = {
      agent,
      agentId: agent.id,
      roleName: role.name,
      roleSource: role.source,
      projectRoot: projectId,
      grantedTools,
      grantedSkills,
      effectiveTools: new Set(grantedTools),
      effectiveSkills: new Set(grantedSkills),
      knownTools,
      knownSkills,
      catalogSkills: new Set(catalogSkillNames(knownSkills)),
      maxSteps: grant.maxSteps ?? null,
      steps: 0,
      budgetExhausted: false,
      preload: preload ?? [],
      preloadDelivered: (preload ?? []).length === 0,
      invalid: null,
      restriction: null,
      disposers: [],
    }
    sessions.set(agent.id, session)
    refreshRestriction(session)
    if (session.preload.length > 0) {
      const rendered = renderPreloadMessage(session.preload)
      if (rendered !== null) {
        try {
          if (typeof agent.inject === 'function') {
            agent.inject({ id: randomUUID(), ...rendered })
            session.preloadDelivered = true
          }
        } catch (error) {
          warn(logger, 'subagent-lite: could not inject the role preload skills at execution start', error)
        }
      }
    }
    if (typeof agent.ctx?.on === 'function') {
      try {
        const disposeStepCount = agent.ctx.on('session/event', (childSession, event) => {
          if (childSession !== agent.session) return
          if (event?.type === 'step/start') session.steps += 1
        })
        session.disposers.push(disposeStepCount)
        const disposePreStep = agent.ctx.on('agent/pre-step', async (payload, next) => {
          // Refresh the latest role/authorization at the step boundary too, so
          // the visible tool mask follows a narrowing or invalidation before
          // the next model step (calls are still guarded individually).
          try {
            await revalidate(session, payload?.signal)
          } catch (error) {
            warn(logger, 'subagent-lite: could not revalidate the role before a model step', error)
          }
          if (session.budgetExhausted) return { kind: 'reject' }
          if (session.maxSteps !== null && session.steps >= session.maxSteps) {
            session.budgetExhausted = true
            return { kind: 'reject' }
          }
          const decision = await next()
          if (decision.kind === 'reject') return decision
          return decision
        })
        session.disposers.push(disposePreStep)
      } catch (error) {
        warn(logger, 'subagent-lite: could not attach the role pre-step enforcement', error)
      }
    }
    return session
  }

  function consumeIntent(agent) {
    const expected = pendingContinuations.get(agent.id)
    if (expected !== undefined) {
      pendingContinuations.delete(agent.id)
      return expected
    }
    const parentId = agent.session?.header?.parentSession
    if (parentId === undefined) return undefined
    const queue = pending.get(parentId)
    if (queue === undefined || queue.length === 0) return undefined
    const intent = queue.shift()
    if (queue.length === 0) pending.delete(parentId)
    intent.consumed = true
    return intent
  }

  function onCreated(agent) {
    if (agent === undefined || agent === null) return
    const expected = pendingContinuations.get(agent.id)
    if (expected !== undefined) {
      pendingContinuations.delete(agent.id)
      prepareContinuation(agent, expected)
      return
    }
    const intent = consumeIntent(agent)
    if (intent !== undefined) attach(agent, intent)
  }

  function onDisposed(agent) {
    const session = agent === undefined || agent === null ? undefined : sessions.get(agent.id)
    if (session !== undefined) disposeAgentSession(session)
  }

  /**
   * Continuation hook for T03: start a fresh execution session on an existing
   * or resumed agent after its latest role and host authorization were
   * re-checked. Any previous execution's session (budget, restriction, pre-step
   * listener) is released first.
   */
  function prepareContinuation(agent, intent) {
    const existing = sessions.get(agent.id)
    if (existing !== undefined) disposeAgentSession(existing)
    intent.consumed = true
    intent.parentId = intent.parentId ?? agent.session?.header?.parentSession ?? ''
    return attach(agent, intent)
  }

  /** Register a continuation intent for a specific child session before resume. */
  function expectContinuation(childId, intent) {
    intent.expectChildId = childId
    pendingContinuations.set(childId, intent)
    return intent
  }

  function cancelContinuation(childId) {
    pendingContinuations.delete(childId)
  }

  /** Attach a continuation that agent/created did not consume (live agent path). */
  function finishContinuation(intent, childId) {
    if (intent === undefined || intent === null) return
    if (!intent.consumed && pendingContinuations.get(childId) === intent) {
      pendingContinuations.delete(childId)
      const agent = readService(ctx, 'agents')?.get?.(childId)
      if (agent !== undefined && agent !== null) prepareContinuation(agent, intent)
    }
  }

  function beginStart(parentAgent, intent) {
    const queue = pending.get(parentAgent.id) ?? []
    pending.set(parentAgent.id, queue)
    queue.push(intent)
    return intent
  }

  function finishStart(intent, childId) {
    if (intent === undefined || intent === null) return
    if (!intent.consumed) {
      const parentId = intent.parentId
      const queue = pending.get(parentId)
      if (queue !== undefined) {
        const index = queue.indexOf(intent)
        if (index >= 0) queue.splice(index, 1)
        if (queue.length === 0) pending.delete(parentId)
      }
      const agent = readService(ctx, 'agents')?.get?.(childId)
      if (agent !== undefined && agent !== null) attach(agent, intent)
    }
    intent.finished = true
  }

  function abortStart(intent) {
    if (intent === undefined || intent === null) return
    const queue = pending.get(intent.parentId)
    if (queue !== undefined) {
      const index = queue.indexOf(intent)
      if (index >= 0) queue.splice(index, 1)
      if (queue.length === 0) pending.delete(intent.parentId)
    }
  }

  function finalizeResult(childId, result) {
    const session = sessions.get(childId)
    if (session === undefined || session.budgetExhausted !== true) return result
    const base = result === null || typeof result !== 'object' ? {} : result
    return {
      ...base,
      stopReason: 'step-budget-exhausted',
      diagnostic: base.diagnostic ?? `Role step budget exhausted after ${session.maxSteps} model step(s); another step was required to finish.`,
    }
  }

  function disposeAll() {
    for (const session of [...sessions.values()]) disposeAgentSession(session)
    sessions.clear()
    pending.clear()
    pendingContinuations.clear()
  }

  return {
    beginStart,
    finishStart,
    abortStart,
    expectContinuation,
    finishContinuation,
    cancelContinuation,
    onCreated,
    onDisposed,
    prepareContinuation,
    onPreExecute,
    guard,
    finalizeResult,
    disposeAll,
    _sessions: sessions,
  }
}
