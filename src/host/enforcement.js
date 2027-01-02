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

/**
 * Live role sessions keyed by the Agent object. This registry is process-wide
 * (not per plugin instance) on purpose: a role restriction and its synchronous
 * guard are installed on the managed Agent's own context, outlive a plugin
 * unload, and are adopted by the next enforcement instance so reloads never
 * duplicate or weaken them. A fresh process has no live Agents, so nothing
 * stale can be adopted after a real restart.
 */
const SESSION_REGISTRY = Symbol.for('dsh-subagent-lite.role-sessions.v1')
function sessionRegistry() {
  let registry = globalThis[SESSION_REGISTRY]
  if (registry === undefined) {
    registry = new WeakMap()
    Object.defineProperty(globalThis, SESSION_REGISTRY, { value: registry, configurable: true })
  }
  return registry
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

function deny(code, reason) {
  return { reason, info: { name: 'LiteError', code } }
}

/**
 * The synchronous, monotonic role guard. It reads only the captured session
 * (never the plugin's routing tables or the latest definition), so it keeps
 * enforcing the captured grant after the plugin is unloaded. Installed on each
 * managed Agent's own context; the same function backs the plugin-global
 * defence while the plugin is loaded.
 */
function roleGuard(session, exec) {
  if (session === undefined || session === null) return undefined
  const name = exec?.name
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
    const policyDenial = taskToolDenial(session, exec?.arguments)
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
    const requested = exec?.arguments?.name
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

/** Narrow a captured grant from a durable record: never wider than the record. */
function intentFromRecord(record) {
  const scope = record?.role?.scope
  const tools = scope?.tools
  const skills = scope?.skills
  // T09: `role.captured` is the EFFECTIVE grant snapshotted at execution start
  // (an `inherit` grant already resolved against the catalog of that moment).
  // When present it is authoritative for a rebuild; only a record written by an
  // older build falls back to resolving `inherit` against the current catalog.
  const captured = record?.role?.captured
  const capturedTools = Array.isArray(captured?.tools) ? captured.tools.filter(name => typeof name === 'string') : null
  const capturedSkills = Array.isArray(captured?.skills) ? captured.skills.filter(name => typeof name === 'string') : null
  const claimed = record?.taskClaim?.state === 'claimed'
    && (record.taskClaim.ownerId === record.childSessionId || record.task?.ownerId === record.childSessionId)
  return {
    parentId: typeof record?.treeId === 'string' ? record.treeId : '',
    role: { name: record?.role?.name ?? 'unknown', source: record?.role?.source ?? 'unknown' },
    projectId: record?.role?.projectRoot ?? '',
    grant: {
      tools: capturedTools ?? (tools === undefined ? [] : (tools.mode === 'inherit' ? null : [...(tools.names ?? [])])),
      skills: capturedSkills ?? (skills === undefined ? [] : (skills.mode === 'inherit' ? null : [...(skills.names ?? [])])),
      maxSteps: scope?.maxSteps ?? null,
    },
    liveInherit: capturedTools === null || capturedSkills === null,
    preload: [],
    knownSkills: [],
    task: record?.task?.teamTaskId === null || record?.task?.teamTaskId === undefined
      ? null
      : {
          taskId: record.task.teamTaskId,
          revision: record.task.revision ?? null,
          mode: claimed ? 'resume' : 'claim',
        },
    delegationId: record?.delegationId ?? null,
    treeId: record?.treeId ?? null,
    nativeWake: true,
  }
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
  /** @type {Map<string, object>} child session id -> managed child facts (for native wakes) */
  const managedChildren = new Map()
  /** The enforcement controller shared with agent-scoped listeners after reload. */
  let controller = null

  function toolNamesNow(scope) {
    const tools = readService(ctx, 'tools')
    try {
      return (tools?.getAll?.(scope) ?? []).map(definition => definition.name)
    } catch {
      return []
    }
  }

  function businessNow(knownTools, scope) {
    return (knownTools ?? toolNamesNow(scope)).filter(isBusinessToolName)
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
    for (const name of businessNow(session.knownTools, session.agent)) {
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
    if (session.guardDispose !== undefined) {
      try {
        session.guardDispose()
      } catch {
        // The agent scope may already be gone.
      }
      session.guardDispose = undefined
    }
    for (const dispose of session.disposers.splice(0).reverse()) {
      try {
        dispose()
      } catch {
        // Releasing is best effort; the guard's session is removed below.
      }
    }
    sessionRegistry().delete(session.agent)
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
      ? new Set(businessNow(facts.knownTools, root))
      : new Set(latest.role.scope.tools.names)
    const latestSkills = latest.role.scope.skills.mode === 'inherit'
      ? new Set(catalogSkillNames(facts.knownSkills))
      : new Set(latest.role.scope.skills.names)
    session.effectiveTools = session.grantedTools === null ? new Set(latestTools) : intersectSet(session.grantedTools, latestTools)
    session.effectiveSkills = session.grantedSkills === null ? new Set(latestSkills) : intersectSet(session.grantedSkills, latestSkills)
    session.invalid = null
    refreshRestriction(session)
    return null
  }

  function sessionOf(agent) {
    return agent === undefined || agent === null ? undefined : sessionRegistry().get(agent)
  }

  async function onPreExecute(exec, next) {
    const agent = exec?.agent
    const session = sessionOf(agent)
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

  /** Synchronous monotonic guard (plugin-global defence for the loaded case). */
  function guard(exec) {
    return roleGuard(sessionOf(exec?.agent), exec)
  }

  /** Install the decisive synchronous guard on the managed Agent's own ctx. */
  function installGuard(session) {
    if (session.guardDispose !== undefined) return
    const scoped = session.agent.ctx?.tools
    if (scoped === undefined || typeof scoped.guard !== 'function') return
    try {
      session.guardDispose = scoped.guard(exec => roleGuard(session, exec))
    } catch (error) {
      warn(logger, 'subagent-lite: could not install the agent-scoped role guard; the plugin-global guard still enforces it while loaded', error)
    }
  }

  /**
   * Agent-scoped listeners for the step budget and per-step revalidation. They
   * belong to the Agent's fiber, so they survive a plugin unload; after unload
   * (`session.owner === null`) the pre-step only enforces the captured budget.
   */
  function installListeners(session) {
    if (session.listenersInstalled === true) return
    const agent = session.agent
    if (typeof agent.ctx?.on !== 'function') return
    session.listenersInstalled = true
    try {
      const disposeStepCount = agent.ctx.on('session/event', (childSession, event) => {
        if (childSession !== agent.session) return
        if (event?.type === 'step/start') session.steps += 1
      })
      session.disposers.push(disposeStepCount)
      const disposePreStep = agent.ctx.on('agent/pre-step', async (payload, next) => {
        const ownerNow = session.owner
        if (ownerNow !== null && ownerNow !== undefined) {
          // Refresh the latest role/authorization at the step boundary too, so
          // the visible tool mask follows a narrowing or invalidation before
          // the next model step (calls are still guarded individually).
          try {
            await ownerNow.revalidate(session, payload?.signal)
          } catch (error) {
            warn(logger, 'subagent-lite: could not revalidate the role before a model step', error)
          }
        }
        if (session.budgetExhausted) return { kind: 'reject' }
        if (session.maxSteps !== null && session.steps >= session.maxSteps) {
          session.budgetExhausted = true
          return { kind: 'reject' }
        }
        return next()
      })
      session.disposers.push(disposePreStep)
    } catch (error) {
      warn(logger, 'subagent-lite: could not attach the role pre-step enforcement', error)
    }
  }

  function ensureAgentScope(session) {
    refreshRestriction(session)
    installGuard(session)
    installListeners(session)
  }

  function attach(agent, intent) {
    const existing = sessionOf(agent)
    if (existing !== undefined) {
      // Adopt the session that already guards this Agent (a reload, or a
      // native wake of a live member): never widen its captured grant.
      existing.owner = controller
      sessions.set(agent.id, existing)
      ensureAgentScope(existing)
      return existing
    }
    const { role, projectId, grant, preload } = intent
    const knownTools = toolNamesNow(agent)
    const knownSkills = intent.knownSkills ?? []
    const business = businessNow(knownTools)
    const liveInherit = intent.liveInherit === true
    const nativeWake = intent.nativeWake === true
    // Normal starts snapshot an "inherit" grant into concrete sets so later
    // catalog additions never widen a running execution. A session rebuilt from
    // a durable record cannot know the start-time catalog; its inherit grant is
    // resolved by the first revalidate (never wider than the role's scope).
    const grantedTools = grant.tools === null ? (liveInherit ? null : new Set(business)) : new Set(grant.tools)
    const grantedSkills = grant.skills === null ? (liveInherit ? null : new Set(catalogSkillNames(knownSkills))) : new Set(grant.skills)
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
      effectiveTools: grantedTools === null ? new Set() : new Set(grantedTools),
      effectiveSkills: grantedSkills === null ? new Set() : new Set(grantedSkills),
      knownTools,
      knownSkills,
      catalogSkills: new Set(catalogSkillNames(knownSkills)),
      // A native wake is a new execution and gets the role's full budget from
      // step 0 (never unlimited: the recorded grant still bounds it). An
      // existing live session keeps its in-memory step count instead of
      // reaching this branch.
      maxSteps: grant.maxSteps ?? null,
      steps: 0,
      budgetExhausted: false,
      preload: nativeWake ? [] : (preload ?? []),
      preloadDelivered: nativeWake || (preload ?? []).length === 0,
      invalid: null,
      restriction: null,
      guardDispose: undefined,
      listenersInstalled: false,
      owner: controller,
      nativeWake,
      taskBinding,
      disposers: [],
    }
    sessionRegistry().set(agent, session)
    sessions.set(agent.id, session)
    if (intent.delegationId !== undefined && intent.delegationId !== null) {
      // Remember the RESOLVED grant, not the possibly-`inherit` request: a
      // later native wake reattaches these concrete sets, so a tool added to
      // the host catalog in the meantime is never inherited retroactively.
      const resolvedGrant = {
        ...intent.grant,
        tools: grantedTools === null ? null : [...grantedTools],
        skills: grantedSkills === null ? null : [...grantedSkills],
      }
      // Only mark the grant concrete when it really is: an unresolved
      // `inherit` (legacy record, no start-time capture) keeps `liveInherit`
      // so the wake resolves it against the role scope as before.
      const concrete = grantedTools !== null && grantedSkills !== null
      managedChildren.set(agent.id, { intent: { ...intent, grant: resolvedGrant, liveInherit: concrete ? false : intent.liveInherit === true, agentId: agent.id } })
    }
    refreshRestriction(session)
    installGuard(session)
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
    installListeners(session)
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
    const existing = sessionOf(agent)
    if (existing !== undefined) {
      // The live Agent already carries a role session across a plugin reload.
      existing.owner = controller
      sessions.set(agent.id, existing)
      ensureAgentScope(existing)
      return
    }
    const known = knownTaskMembers.get(agent.id)
    if (known !== undefined) {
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
      return
    }
    const managed = managedChildren.get(agent.id)
    if (managed !== undefined) {
      // A previously managed child resumed outside Lite (native message/UI)
      // while this plugin is loaded: reattach its captured role bounds.
      if (managed.intent !== undefined) {
        attach(agent, { ...managed.intent, preload: [], nativeWake: true, agentId: agent.id })
      } else {
        const session = attach(agent, intentFromRecord(managed.record))
        Promise.resolve()
          .then(() => revalidate(session, undefined))
          .catch(error => warn(logger, 'subagent-lite: could not revalidate a natively resumed managed child', error))
      }
    }
  }

  function onDisposed(agent) {
    const session = sessionOf(agent)
    if (session !== undefined) disposeAgentSession(session)
    // `knownTaskMembers` is intentionally kept across agent disposal: a later
    // native wake of the same session must still be blocked and reported
    // (T05), never authorized. `managedChildren` likewise keeps the record so
    // a native wake while this plugin is loaded can be re-bound (T09). Both
    // maps are bounded/cleared on agent disposal only by the host's own
    // retirement paths, never by unload (see detachPlugin).
  }

  /**
   * Continuation hook for T03: start a fresh execution session on an existing
   * or resumed agent after its latest role and host authorization were
   * re-checked. Any previous execution's session (budget, restriction, pre-step
   * listener) is released first.
   */
  function prepareContinuation(agent, intent) {
    const existing = sessionOf(agent)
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
    const session = sessionOf(readService(ctx, 'agents')?.get?.(childId))
    if (session === undefined || session.budgetExhausted !== true) return result
    const base = result === null || typeof result !== 'object' ? {} : result
    return {
      ...base,
      stopReason: 'step-budget-exhausted',
      diagnostic: base.diagnostic ?? `Role step budget exhausted after ${session.maxSteps} model step(s); another step was required to finish.`,
    }
  }

  /**
   * Adopt the role sessions of still-live managed children after a plugin
   * reload and revalidate them against the latest role/trust/model facts.
   * Existing agent-scoped restrictions and guards are reused, never duplicated;
   * a live child whose session was lost is rebuilt from its durable record and
   * can only ever narrow.
   */
  async function reattach({ agents, records } = {}) {
    const list = Array.isArray(records) ? records : []
    for (const record of list) {
      // An interrupted creation has no childSessionId yet: the reserved id is
      // the id the host actually created the child under.
      const childId = record?.childSessionId ?? record?.execution?.reservedChildId
      if (typeof childId !== 'string' || childId === '') continue
      managedChildren.set(childId, { record })
      if (record.task?.teamTaskId !== null && record.task?.teamTaskId !== undefined) {
        knownTaskMembers.set(childId, {
          taskId: record.task.teamTaskId,
          delegationId: record.delegationId ?? null,
          treeId: record.treeId ?? null,
          roleName: record.role?.name ?? 'unknown',
          projectId: record.role?.projectRoot ?? '',
        })
      }
    }
    const live = []
    for (const record of list) {
      const childId = record?.childSessionId ?? record?.execution?.reservedChildId
      if (typeof childId !== 'string' || childId === '') continue
      const agent = agents?.get?.(childId)
      if (agent === undefined || agent === null) continue
      let session = sessionOf(agent)
      if (session === undefined) {
        session = attach(agent, intentFromRecord(record))
      } else {
        session.owner = controller
        sessions.set(agent.id, session)
        ensureAgentScope(session)
      }
      live.push(session)
    }
    for (const session of live) {
      try {
        await revalidate(session, undefined)
      } catch (error) {
        warn(logger, 'subagent-lite: could not revalidate an existing managed child after reload', error)
      }
    }
    return live.length
  }

  /**
   * Plugin unload: stop consulting live sessions, but keep the agent-scoped
   * restrictions, guards and budget listeners installed. They belong to the
   * Agent and remain in force until the Agent is disposed, which is what keeps
   * the captured role grant a hard constraint while Lite is disabled.
   */
  function detachPlugin() {
    for (const session of sessions.values()) session.owner = null
    sessions.clear()
    pending.clear()
    pendingContinuations.clear()
    knownTaskMembers.clear()
    managedChildren.clear()
  }

  /** Release every agent-scoped role registration (agent disposal / teardown). */
  function disposeAll() {
    for (const session of [...sessions.values()]) disposeAgentSession(session)
    sessions.clear()
    pending.clear()
    pendingContinuations.clear()
    knownTaskMembers.clear()
    managedChildren.clear()
  }

  controller = {
    revalidate,
    guard,
    sessions,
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
    reattach,
    detachPlugin,
    disposeAll,
    _sessions: sessions,
  }
}
