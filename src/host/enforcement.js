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
import { describeError, errorCodeOf } from '../core/errors.js'
import {
  AUTHORIZED_TASK_ACTIONS,
  SUBAGENT_DENIED_TOOL_NAMES,
  TASK_TOOL_UPDATE_NAME,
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

export function createRoleEnforcement({ ctx, catalog, roleFacts, projectRootOf, taskFacts, onTaskAuthorizationLost, logger }) {
  /** @type {Map<string, object>} agent id -> role session */
  const sessions = new Map()
  /** @type {Map<string, object[]>} parent agent id -> pending start intents */
  const pending = new Map()
  /** @type {Map<string, object>} resumed child id -> expected continuation intent */
  const pendingContinuations = new Map()
  /** @type {Map<string, object>} child session id -> task-bound member facts (for old wakes) */
  const knownTaskMembers = new Map()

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

  function taskBindingOf(session) {
    return session?.taskBinding ?? null
  }

  function taskStateDenial(binding, name) {
    if (binding === null) return undefined
    if (binding.state === 'claiming') {
      return {
        code: 'TASK_CLAIM_PENDING',
        reason: `Team task ${binding.taskId} has not been claimed for this execution yet; tool "${name}" is unavailable until Lite confirms the member as its owner.`,
      }
    }
    if (binding.state === 'failed') {
      return {
        code: 'TASK_CLAIM_FAILED',
        reason: `Team task ${binding.taskId} could not be claimed for this execution (${binding.claimCode ?? 'claim failed'}); tool "${name}" is blocked and this execution is ending without business side effects.`,
      }
    }
    if (binding.state === 'lost') {
      return {
        code: 'TASK_AUTHORIZATION_LOST',
        reason: `Team task ${binding.taskId} no longer authorizes this member (${binding.lostReason ?? 'the task authorization ended'}); tool "${name}" is blocked. The task was not reclaimed and nothing was retried.`,
      }
    }
    return undefined
  }

  function reportTaskLoss(session, { code, reason, source }) {
    const binding = taskBindingOf(session)
    if (binding === null || binding.reported === true) return
    binding.reported = true
    if (typeof onTaskAuthorizationLost !== 'function') return
    let treeId = null
    try {
      treeId = readService(ctx, 'subagents')?.rootOf?.(session.agent)?.id ?? null
    } catch {
      treeId = null
    }
    Promise.resolve()
      .then(() => onTaskAuthorizationLost({
        treeId,
        memberSessionId: session.agentId,
        taskId: binding.taskId,
        reason,
        code,
        source,
      }))
      .catch(error => warn(logger, 'subagent-lite: could not report a blocked task authorization', error))
  }

  function loseTaskAuthorization(session, reason, code = 'TASK_AUTHORIZATION_LOST') {
    const binding = taskBindingOf(session)
    if (binding === null || binding.state === 'lost') return
    binding.state = 'lost'
    binding.lostReason = reason
    binding.lostCode = code
    refreshRestriction(session)
    reportTaskLoss(session, { code, reason, source: 'execution' })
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
    // A bound member may use the native board update tool only for its own
    // authorized task; the guard still restricts which action it may apply.
    if (taskBindingOf(session)?.state === 'authorized') denyNames.delete(TASK_TOOL_UPDATE_NAME)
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

  /** Host claim confirmation: business tools become available for the bound task. */
  function confirmTaskClaim(childId, task, meta = {}) {
    const session = sessions.get(childId)
    const binding = taskBindingOf(session)
    if (binding === null) return
    binding.state = 'authorized'
    binding.persistence = meta.persistence ?? 'confirmed'
    if (task !== undefined && task !== null) {
      binding.expectedRevision = task.revision ?? binding.expectedRevision
      binding.lastTask = {
        id: task.id ?? binding.taskId,
        revision: task.revision ?? null,
        status: task.status ?? null,
        ownerId: task.ownerId ?? null,
      }
    }
    refreshRestriction(session)
  }

  /** Host claim failure: keep every business call blocked for this execution. */
  function failTaskClaim(childId, failure = {}) {
    const session = sessions.get(childId)
    const binding = taskBindingOf(session)
    if (binding === null) return
    binding.state = 'failed'
    binding.claimCode = failure.code ?? 'TASK_CLAIM_FAILED'
    binding.claimDetail = failure.detail ?? null
    if (failure.observed !== undefined && failure.observed !== null) {
      binding.lastTask = {
        id: failure.observed.id ?? binding.taskId,
        revision: failure.observed.revision ?? null,
        status: failure.observed.status ?? null,
        ownerId: failure.observed.ownerId ?? null,
      }
    }
    refreshRestriction(session)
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

  /** Board actions a bound member may apply to its own authorized task. */
  function taskToolDenial(session, args) {
    const binding = taskBindingOf(session)
    if (binding === null) return undefined
    const taskId = args?.task_id
    if (typeof taskId !== 'string' || taskId !== binding.taskId) {
      return {
        code: 'TASK_TOOL_DENIED',
        reason: `A bound member may only operate its authorized team task ${binding.taskId}; refusing ${JSON.stringify(taskId ?? null)}. Reassigning, deleting, editing dependencies or changing other tasks is never allowed.`,
      }
    }
    const action = args?.action
    if (!AUTHORIZED_TASK_ACTIONS.includes(action)) {
      return {
        code: 'TASK_TOOL_DENIED',
        reason: `Board action ${JSON.stringify(action ?? null)} is not allowed for a bound member; only ${AUTHORIZED_TASK_ACTIONS.map(name => `"${name}"`).join(', ')} on the authorized task ${binding.taskId} is permitted.`,
      }
    }
    return undefined
  }

  /**
   * Confirm before every business/skill/board-write call that a task-bound
   * member still owns its authorized in-progress task. The board is the fact
   * source: a returned, reassigned, completed or unverifiable task blocks the
   * old work instead of letting it touch the workspace.
   */
  async function taskGate(session, name, signal) {
    const binding = taskBindingOf(session)
    if (binding === null) return undefined
    const stateDenial = taskStateDenial(binding, name)
    if (stateDenial !== undefined) return stateDenial
    let facts
    try {
      if (typeof taskFacts !== 'function') throw new Error('no task fact reader is available')
      facts = await taskFacts(session.agent, binding.taskId, signal)
    } catch (error) {
      facts = { available: false, enabled: false, reason: errorCodeOf(error) ?? 'TASK_LOOKUP_FAILED' }
    }
    if (facts === undefined || facts === null || facts.available !== true || facts.enabled !== true) {
      const reason = `the native task ${binding.taskId} could not be verified (${facts?.reason ?? 'unavailable'})`
      loseTaskAuthorization(session, reason, 'TASK_AUTHORIZATION_UNVERIFIED')
      return {
        code: 'TASK_AUTHORIZATION_UNVERIFIED',
        reason: `Team task ${binding.taskId} cannot be verified right now (${facts?.reason ?? 'unavailable'}); tool "${name}" is blocked so work cannot continue under an unverified task authorization.`,
      }
    }
    const task = facts.task
    if (task === undefined || task === null) {
      loseTaskAuthorization(session, 'the native task no longer exists on the board')
      return {
        code: 'TASK_AUTHORIZATION_LOST',
        reason: `Team task ${binding.taskId} no longer exists on the native board; tool "${name}" is blocked and the task was not reclaimed.`,
      }
    }
    if (task.status === 'completed') {
      loseTaskAuthorization(session, 'the team task is completed')
      return {
        code: 'TASK_AUTHORIZATION_LOST',
        reason: `Team task ${binding.taskId} is completed, so its business-work authorization has ended; tool "${name}" is blocked. Produce the final answer or hand off instead.`,
      }
    }
    if (task.status === 'deleted') {
      loseTaskAuthorization(session, 'the team task was deleted')
      return {
        code: 'TASK_AUTHORIZATION_LOST',
        reason: `Team task ${binding.taskId} was deleted; tool "${name}" is blocked.`,
      }
    }
    if (task.ownerId === undefined || task.ownerId === null || task.ownerId !== session.agentId) {
      const state = task.ownerId === undefined || task.ownerId === null
        ? task.status === 'pending' ? 'unowned pending (returned)' : `unowned ${task.status}`
        : 'owned by another member'
      loseTaskAuthorization(session, `the team task is ${state}`)
      return {
        code: 'TASK_AUTHORIZATION_LOST',
        reason: `Team task ${binding.taskId} is no longer owned by this member (${state}); tool "${name}" is blocked. The task was not reclaimed and the native inbox was not cleared.`,
      }
    }
    if (task.status !== 'in_progress') {
      loseTaskAuthorization(session, `the team task is ${task.status}`)
      return {
        code: 'TASK_AUTHORIZATION_LOST',
        reason: `Team task ${binding.taskId} is ${task.status}, not in progress; tool "${name}" is blocked.`,
      }
    }
    binding.lastTask = { id: task.id, revision: task.revision, status: task.status, ownerId: task.ownerId }
    return undefined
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
    const taskBound = taskBindingOf(session) !== null
    if (name !== SKILL_TOOL_NAME && !isBusinessToolName(name) && !(taskBound && name === TASK_TOOL_UPDATE_NAME)) return next()
    if (taskBound) {
      const gateDenial = await taskGate(session, name, exec.signal)
      if (gateDenial !== undefined) {
        return {
          kind: 'deny',
          reason: gateDenial.reason,
          info: { name: 'LiteError', code: gateDenial.code },
        }
      }
      if (name === TASK_TOOL_UPDATE_NAME) {
        const policyDenial = taskToolDenial(session, exec.arguments)
        if (policyDenial !== undefined) {
          return {
            kind: 'deny',
            reason: policyDenial.reason,
            info: { name: 'LiteError', code: policyDenial.code },
          }
        }
        // Board work is collaboration authority, not a general business tool,
        // but the latest role definition and host authorization still gate it:
        // a deleted, invalid or untrusted role must not complete tasks.
        const roleDenial = await revalidate(session, exec.signal)
        if (roleDenial !== null) {
          return {
            kind: 'deny',
            reason: roleDenial.reason,
            info: { name: 'LiteError', code: roleDenial.code },
          }
        }
        return next()
      }
    } else if (name === TASK_TOOL_UPDATE_NAME) {
      // The monotonic guard denies board management for unbound subagents.
      return next()
    }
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
    const binding = taskBindingOf(session)
    if (name === TASK_TOOL_UPDATE_NAME) {
      if (binding === null) {
        return deny('ROLE_MANAGEMENT_DENIED', `Tool "${name}" is management or delegation authority and is never available to a subagent without an authorized task.`)
      }
      if (session.invalid !== null) {
        return deny('ROLE_TOOL_DENIED', `Role "${session.roleName}" is no longer available: ${session.invalid}`)
      }
      const stateDenial = taskStateDenial(binding, name)
      if (stateDenial !== undefined) return deny(stateDenial.code, stateDenial.reason)
      const policyDenial = taskToolDenial(session, exec.arguments)
      if (policyDenial !== undefined) return deny(policyDenial.code, policyDenial.reason)
      return undefined
    }
    if (SUBAGENT_DENIED_TOOL_NAMES.includes(name)) {
      return deny('ROLE_MANAGEMENT_DENIED', `Tool "${name}" is management or delegation authority and is never available to a subagent.`)
    }
    if (isCollaborationToolName(name)) return undefined
    const gated = name === SKILL_TOOL_NAME || isBusinessToolName(name)
    if (gated && binding !== null && binding.state !== 'authorized') {
      const stateDenial = taskStateDenial(binding, name)
      if (stateDenial !== undefined) return deny(stateDenial.code, stateDenial.reason)
    }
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
    const taskIntent = intent.task !== undefined && intent.task !== null && typeof intent.task.taskId === 'string' && intent.task.taskId !== ''
      ? intent.task
      : null
    const taskBinding = taskIntent === null ? null : {
      taskId: taskIntent.taskId,
      expectedRevision: taskIntent.revision ?? null,
      mode: taskIntent.mode === 'claim' ? 'claim' : 'resume',
      state: taskIntent.mode === 'claim' ? 'claiming' : 'authorized',
      claimCode: null,
      claimDetail: null,
      persistence: null,
      lostReason: null,
      lostCode: null,
      reported: false,
      lastTask: null,
    }
    if (taskIntent !== null) {
      knownTaskMembers.set(agent.id, {
        taskId: taskIntent.taskId,
        delegationId: intent.delegationId ?? null,
        treeId: intent.treeId ?? null,
        roleName: role.name,
        projectId,
      })
      // Bound the permanent old-wake registry: the newest task-bound members
      // stay protected, and live role sessions still enforce their own gate.
      while (knownTaskMembers.size > 500) {
        const oldest = knownTaskMembers.keys().next().value
        knownTaskMembers.delete(oldest)
      }
      if (intent.blockedWake === true) {
        taskBinding.state = 'lost'
        taskBinding.lostReason = 'the member was woken outside a Lite-managed execution, so its task authorization could not be re-established'
        taskBinding.lostCode = 'TASK_AUTHORIZATION_LOST'
      }
    }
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
      taskBinding,
      disposers: [],
    }
    sessions.set(agent.id, session)
    refreshRestriction(session)
    if (intent.blockedWake === true) {
      // Old work is blocked and reported; no role work, preload or pre-step is attached.
      if (taskBinding !== null) {
        Promise.resolve()
          .then(() => reportTaskLoss(session, {
            code: 'TASK_AUTHORIZATION_LOST',
            reason: taskBinding.lostReason,
            source: 'wake',
          }))
      }
      return session
    }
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
    if (intent !== undefined) {
      attach(agent, intent)
      return
    }
    const known = knownTaskMembers.get(agent.id)
    if (known !== undefined && !sessions.has(agent.id)) {
      // A task-bound member was woken without a Lite continuation (for
      // example a late native message). Never let that grant old work:
      // attach a blocked session and report it to the Lead.
      attach(agent, {
        parentId: agent.session?.header?.parentSession ?? '',
        role: { name: known.roleName ?? 'unknown', source: 'unknown' },
        projectId: known.projectId ?? '',
        grant: { tools: [], skills: [], maxSteps: null },
        preload: [],
        knownSkills: [],
        task: { taskId: known.taskId, revision: null, mode: 'resume' },
        blockedWake: true,
        delegationId: known.delegationId,
        treeId: known.treeId,
      })
    }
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
    confirmTaskClaim,
    failTaskClaim,
    onPreExecute,
    guard,
    finalizeResult,
    disposeAll,
    _sessions: sessions,
  }
}
