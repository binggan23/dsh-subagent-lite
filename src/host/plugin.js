/**
 * DSH host adapter for subagent-lite. Detects the critical host capabilities,
 * opens Lite storage, registers the two tools, and hides the native creation
 * entry for every live agent while managed mode is active. All registrations
 * are effects and release cleanly on unload.
 */
import { randomUUID } from 'node:crypto'
import { describeError, errorCodeOf, LiteError } from '../core/errors.js'
import { NATIVE_CREATE_TOOL_NAMES } from '../core/model.js'
import { createRoleCatalog } from '../core/roles.js'
import { createLiteService } from '../core/service.js'
import { createModelResolver } from './model.js'
import { createPresetManager } from './preset.js'
import { createRoleEnforcement } from './enforcement.js'
import { createRoleFileSystem } from './roles-fs.js'
import { boundText } from '../shared/text.js'
import { openLiteStorage } from './storage.js'
import {
  managedTeamPolicyText,
  TEAM_POLICY_RETIREMENT,
  TEAM_POLICY_SECTION,
  teamPolicyOrder,
} from './team-policy.js'
import { createToolDefinitions } from './tools.js'
import { createUiHostPorts, registerLiteUiRoutes } from './ui.js'

/** Cordis plugin name. */
export const name = 'subagent-lite'

/** Hard dependencies: the plugin stays inactive without them. */
export const inject = ['tools', 'subagents', 'storageDomain']

const SPAWN_PROVIDER = 'spawn'
const FORK_PROVIDER = 'fork'

const serviceByContext = new WeakMap()

/** Test/UI seam: the current managed service for this plugin context. */
export function liteServiceOf(ctx) {
  if (ctx === undefined || ctx === null) return undefined
  return readService(ctx, 'subagentLiteService') ?? serviceByContext.get(ctx)
}

/** T03 seam: the role enforcement state (continuation hooks, guard, sessions). */
function readService(ctx, serviceName) {
  if (ctx === undefined || ctx === null) return undefined
  if (typeof ctx.get === 'function') return ctx.get(serviceName)
  return ctx[serviceName]
}

function warn(logger, message, error) {
  if (logger === undefined || logger === null) return
  const write = typeof logger.warn === 'function' ? logger.warn.bind(logger) : undefined
  if (write === undefined) return
  if (error === undefined) write(message)
  else write(message, error)
}

/** Node timers for the injected scheduler port; unref'd so they never hold the process. */
function createNodeScheduler() {
  return {
    setTimeout(fn, ms) {
      const handle = setTimeout(fn, ms)
      if (handle !== undefined && handle !== null && typeof handle.unref === 'function') handle.unref()
      return () => clearTimeout(handle)
    },
  }
}

/** Accept either the internal caller wrapper or a bare Agent. */
function agentOf(subject) {
  if (subject === undefined || subject === null) return undefined
  if (subject.root !== undefined) return subject.root
  if (subject.agent !== undefined) return subject.agent
  return subject
}

/** Map the calling Agent to its tree identity through the host subagent service. */
function resolveCaller(ctx, agent, toolName) {
  const subagents = readService(ctx, 'subagents')
  if (subagents === undefined || typeof subagents.rootOf !== 'function') {
    throw new LiteError('CAPABILITY_UNAVAILABLE', `Agent or AgentControl ${toolName} requires the host subagent service; nothing was changed.`)
  }
  let root
  try {
    root = subagents.rootOf(agent)
  } catch (error) {
    throw new LiteError('LEAD_ONLY', `Only the tree root (Lead) may use ${toolName}; this agent has no live managed tree root.`, { cause: error })
  }
  return { id: agent.id, rootId: root.id, agent, root }
}

/**
 * The message the Lead receives for a background result. It is an ordinary
 * user-role message attributed to subagent-lite (the host accepts any
 * producer `kind`; unknown kinds fall through in UI projections).
 */
function createLeadMessage(text) {
  const firstLine = typeof text === 'string' ? text.split('\n')[0] : 'subagent lite notice'
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'subagent-lite',
      form: 'notice',
      summary: boundText(firstLine, 120),
    },
  }
}

/** The host-facing port the core service calls. */
function createHostPort(ctx, runtime = {}) {
  /**
   * The Agent whose tool scope a role-facts lookup must read. An explicit
   * caller carries its Agent (`caller.agent` or a bare Agent). UI and trust
   * actions carry only a project, so a live agent in that project supplies the
   * scope: tool plugins live on Agent/preset scopes, and an unscoped
   * `tools.getAll()` reads the unscoped root and sees none of them.
   */
  function scopeAgent(caller, projectRoot) {
    const direct = caller?.agent ?? caller
    if (direct !== undefined && direct !== null && typeof direct === 'object') return direct
    const agents = readService(ctx, 'agents')
    if (agents === undefined || typeof agents.list !== 'function') return undefined
    const subagents = readService(ctx, 'subagents')
    const workingDirectory = readService(ctx, 'workingDirectory')
    let fallback
    for (const agent of agents.list()) {
      if (agent === undefined || agent === null || typeof agent !== 'object') continue
      let cwd
      try {
        cwd = workingDirectory !== undefined && typeof workingDirectory.get === 'function'
          ? workingDirectory.get(agent.session)
          : undefined
      } catch {
        cwd = undefined
      }
      if (typeof cwd !== 'string' || cwd === '') cwd = agent.session?.header?.cwd
      if (typeof projectRoot === 'string' && projectRoot !== '' && cwd !== projectRoot) continue
      let isRoot = false
      try {
        isRoot = subagents !== undefined && typeof subagents.rootOf === 'function' && subagents.rootOf(agent) === agent
      } catch {
        isRoot = false
      }
      if (isRoot) return agent
      if (fallback === undefined) fallback = agent
    }
    return fallback
  }

  async function listSkills(caller, signal, projectRoot) {
    const skillsService = readService(ctx, 'skills')
    if (skillsService === undefined || typeof skillsService.list !== 'function') return []
    const agent = agentOf(caller)
    const workingDirectory = readService(ctx, 'workingDirectory')
    const options = { signal }
    if (agent !== undefined && agent !== null) options.scope = agent
    if (typeof projectRoot === 'string' && projectRoot !== '') options.cwd = projectRoot
    if (workingDirectory !== undefined && typeof workingDirectory.ensure === 'function' && agent !== undefined) {
      try {
        const cwd = await workingDirectory.ensure(agent, signal)
        if (typeof cwd === 'string' && cwd !== '') options.cwd = cwd
      } catch {
        // The catalog still lists scope-level skills without a workspace.
      }
    }
    const listed = await skillsService.list(options)
    return listed.map(skill => ({
      name: skill.name,
      description: skill.description,
      source: skill.source,
      invocation: { ...skill.invocation },
    }))
  }

  function taskViewOf(task) {
    if (task === undefined || task === null) return null
    return {
      id: task.id,
      revision: task.revision,
      subject: task.subject,
      status: task.status,
      blockedBy: Array.isArray(task.blockedBy) ? [...task.blockedBy] : [],
      ownerId: task.ownerId ?? null,
      ownerName: task.ownerName ?? null,
      ready: task.ready === true,
    }
  }

  function memberTree(info) {
    const agents = readService(ctx, 'agents')
    const subagents = readService(ctx, 'subagents')
    if (agents === undefined || typeof agents.get !== 'function'
      || subagents === undefined || typeof subagents.rootOf !== 'function') return undefined
    for (const id of [info?.id, info?.parentSessionId]) {
      if (typeof id !== 'string' || id === '') continue
      const agent = agents.get(id)
      if (agent === undefined || agent === null) continue
      try {
        const root = subagents.rootOf(agent)
        if (root !== undefined && root !== null) {
          return { treeId: root.id, caller: { id: root.id, rootId: root.id, agent: root, root } }
        }
      } catch {
        // try the parent next
      }
    }
    return undefined
  }

  async function taskFactsOf(caller, taskId) {
    const teams = readService(ctx, 'agentTeams')
    if (teams === undefined || teams === null || typeof teams.getTask !== 'function') {
      return { available: false, enabled: false, reason: 'TEAMS_UNAVAILABLE', task: null }
    }
    const agent = agentOf(caller)
    let enabled
    try {
      enabled = typeof teams.isEnabled === 'function' ? teams.isEnabled(agent) === true : true
    } catch (error) {
      return { available: false, enabled: false, reason: errorCodeOf(error) ?? 'TEAMS_UNAVAILABLE', task: null }
    }
    if (!enabled) return { available: true, enabled: false, reason: 'TEAMS_DISABLED', task: null }
    try {
      const task = await teams.getTask(agent, taskId)
      if (task === undefined || task === null) return { available: true, enabled: true, task: null }
      let ready = task.ready === true
      if (typeof task.ready !== 'boolean') ready = false
      return { available: true, enabled: true, task: { ...taskViewOf(task), ready } }
    } catch (error) {
      if (errorCodeOf(error) === 'TEAM_TASK_NOT_FOUND') return { available: true, enabled: true, task: null }
      return { available: false, enabled: true, reason: errorCodeOf(error) ?? 'TASK_LOOKUP_FAILED', task: null }
    }
  }

  async function listBoardTasksOf(caller) {
    const teams = readService(ctx, 'agentTeams')
    if (teams === undefined || teams === null || typeof teams.listTasks !== 'function') {
      return { available: false, enabled: false, reason: 'TEAMS_UNAVAILABLE', tasks: [] }
    }
    const agent = agentOf(caller)
    let enabled
    try {
      enabled = typeof teams.isEnabled === 'function' ? teams.isEnabled(agent) === true : true
    } catch (error) {
      return { available: false, enabled: false, reason: errorCodeOf(error) ?? 'TEAMS_UNAVAILABLE', tasks: [] }
    }
    if (!enabled) return { available: true, enabled: false, reason: 'TEAMS_DISABLED', tasks: [] }
    try {
      const listed = await teams.listTasks(agent)
      return {
        available: true,
        enabled: true,
        tasks: (Array.isArray(listed) ? listed : []).map(taskViewOf),
      }
    } catch (error) {
      return { available: false, enabled: true, reason: errorCodeOf(error) ?? 'TASK_LIST_FAILED', tasks: [] }
    }
  }

  async function releaseTaskOf({ caller, treeId, memberId, taskId, expectedRevision }) {
    const teams = readService(ctx, 'agentTeams')
    const agents = readService(ctx, 'agents')
    const subagents = readService(ctx, 'subagents')
    if (teams === undefined || teams === null || typeof teams.updateTask !== 'function') {
      return { ok: false, code: 'TEAMS_UNAVAILABLE', detail: 'the native Agent Teams service is not available' }
    }
    let actor
    const root = caller?.agent ?? (typeof treeId === 'string' ? agents?.get?.(treeId) : undefined)
    if (root !== undefined && root !== null) {
      try {
        if (subagents?.rootOf?.(root) === root) actor = root
      } catch {
        // fall through to the member
      }
    }
    if (actor === undefined && typeof memberId === 'string') {
      const member = agents?.get?.(memberId)
      if (member !== undefined && member !== null) {
        try {
          if (subagents?.rootOf?.(member) !== undefined) actor = member
        } catch {
          // no live authorized caller
        }
      }
    }
    if (actor === undefined) {
      return { ok: false, code: 'TASK_RETURN_UNAVAILABLE', detail: 'no live authorized Lead or member can write to the task board' }
    }
    try {
      const task = await teams.updateTask(actor, { taskId, expectedRevision, action: 'release' })
      return { ok: true, task: taskViewOf(task), actorId: actor.id }
    } catch (error) {
      return { ok: false, code: errorCodeOf(error) ?? 'TASK_RETURN_FAILED', detail: describeError(error), actorId: actor.id }
    }
  }

  async function claimBoundTask(caller, request, activation) {
    const taskId = request.task?.teamTaskId
    if (typeof taskId !== 'string' || taskId === '') {
      return { ok: false, code: 'TASK_CLAIM_UNAVAILABLE', detail: 'the delegation has no bound task id to claim' }
    }
    const expectedRevision = request.task?.revision ?? null
    const teams = readService(ctx, 'agentTeams')
    const agents = readService(ctx, 'agents')
    const enforcement = runtime.enforcement
    const finishFailure = (code, detail, observed, extra = {}) => {
      const payload = { ok: false, code, detail, ...(observed === undefined || observed === null ? {} : { observed }), ...extra }
      if (enforcement !== undefined) enforcement.failTaskClaim(activation.childId, payload)
      return payload
    }
    if (teams === undefined || teams === null || typeof teams.updateTask !== 'function') {
      return finishFailure('TEAMS_UNAVAILABLE', 'the native Agent Teams service is not available at claim time')
    }
    const child = agents?.get?.(activation.childId)
    if (child === undefined || child === null) {
      return finishFailure('TASK_CLAIM_UNAVAILABLE', 'the child agent is not available for the native claim')
    }
    try {
      const enabled = typeof teams.isEnabled === 'function' ? teams.isEnabled(child) === true : true
      if (!enabled) return finishFailure('TEAM_DISABLED', 'the native Teams board is disabled for this tree at claim time')
    } catch (error) {
      return finishFailure(errorCodeOf(error) ?? 'TEAMS_UNAVAILABLE', `Teams mode could not be read at claim time: ${describeError(error)}`)
    }
    let current
    try {
      current = await teams.getTask(child, taskId)
    } catch (error) {
      const code = errorCodeOf(error) ?? 'TASK_CLAIM_FAILED'
      if (code === 'TEAM_TASK_NOT_FOUND') return finishFailure('TEAM_TASK_NOT_FOUND', `team task ${taskId} was not found at claim time`)
      return finishFailure(code, `the team task could not be read at claim time: ${describeError(error)}`)
    }
    if (current === undefined || current === null) return finishFailure('TEAM_TASK_NOT_FOUND', `team task ${taskId} was not found at claim time`)
    const observedCurrent = taskViewOf(current)
    if (current.status === 'deleted') return finishFailure('TEAM_TASK_DELETED', `team task ${taskId} was deleted before the claim`, observedCurrent)
    if (current.ownerId !== undefined && current.ownerId !== null && current.ownerId !== child.id) {
      return finishFailure('TEAM_TASK_ALREADY_CLAIMED', `team task ${taskId} is owned by another member before the claim`, observedCurrent)
    }
    if (current.ownerId === child.id && current.status === 'in_progress') {
      const observed = observedCurrent
      if (enforcement !== undefined) enforcement.confirmTaskClaim(activation.childId, observed, { persistence: 'observed' })
      return { ok: true, task: observed, persistence: 'observed' }
    }
    if (current.status === 'completed') return finishFailure('TEAM_TASK_BLOCKED', `team task ${taskId} is already completed; no claim was attempted`, observedCurrent)
    if (current.status !== 'pending') return finishFailure('TEAM_TASK_BLOCKED', `team task ${taskId} is ${current.status}; no claim was attempted`, observedCurrent)
    if (current.ready !== true) return finishFailure('TEAM_TASK_BLOCKED', `team task ${taskId} is not ready; complete its dependencies before the claim`, observedCurrent)
    if (expectedRevision !== null && expectedRevision !== undefined && current.revision !== expectedRevision) {
      return finishFailure('TEAM_TASK_STALE_REVISION', `team task ${taskId} changed from revision ${expectedRevision} to ${current.revision} before the claim; no claim was attempted`, observedCurrent)
    }
    let claimed
    try {
      claimed = await teams.updateTask(child, { taskId, expectedRevision: current.revision, action: 'claim' })
    } catch (error) {
      const code = errorCodeOf(error) ?? 'TASK_CLAIM_FAILED'
      const detail = describeError(error)
      let reread
      try {
        reread = await teams.getTask(child, taskId)
      } catch {
        reread = undefined
      }
      const observed = taskViewOf(reread)
      if (code === 'TEAM_TASK_PERSISTENCE_UNCONFIRMED') {
        if (reread !== undefined && reread !== null && reread.ownerId === child.id && reread.status === 'in_progress') {
          if (enforcement !== undefined) enforcement.confirmTaskClaim(activation.childId, observed, { persistence: 'unconfirmed' })
          return { ok: true, task: observed, persistence: 'unconfirmed' }
        }
        const readFailed = reread === undefined || reread === null
        return finishFailure(
          code,
          readFailed
            ? `${detail}; the follow-up re-read failed, so the claim outcome is unknown`
            : `${detail}; re-read shows task status ${reread?.status ?? 'unknown'}, owner ${reread?.ownerId ?? 'none'}`,
          observed ?? undefined,
          readFailed ? { uncertain: true } : {},
        )
      }
      return finishFailure(code, detail, observed ?? undefined)
    }
    const confirmed = taskViewOf(claimed)
    if (confirmed === null || confirmed.ownerId !== child.id || confirmed.status !== 'in_progress') {
      let reread
      try {
        reread = await teams.getTask(child, taskId)
      } catch {
        reread = undefined
      }
      const observed = taskViewOf(reread)
      if (observed !== null && observed.ownerId === child.id && observed.status === 'in_progress') {
        if (enforcement !== undefined) enforcement.confirmTaskClaim(activation.childId, observed, { persistence: 'confirmed' })
        return { ok: true, task: observed, persistence: 'confirmed' }
      }
      return finishFailure('TASK_CLAIM_UNCONFIRMED', `the claim did not confirm this member as the owner; observed owner ${reread?.ownerId ?? 'none'}`, observed ?? undefined)
    }
    if (enforcement !== undefined) enforcement.confirmTaskClaim(activation.childId, confirmed, { persistence: 'confirmed' })
    return { ok: true, task: confirmed, persistence: 'confirmed' }
  }

  function treeCallerOf(treeId) {
    const agents = readService(ctx, 'agents')
    const subagents = readService(ctx, 'subagents')
    if (agents === undefined || typeof agents.get !== 'function'
      || subagents === undefined || typeof subagents.rootOf !== 'function') return undefined
    const root = agents.get(treeId)
    if (root === undefined || root === null) return undefined
    try {
      if (subagents.rootOf(root) !== root) return undefined
    } catch {
      return undefined
    }
    return { id: root.id, rootId: root.id, agent: root, root }
  }

  /**
   * Native facts used by restart recovery: durable member catalog
   * (`listDescendants`), live agents (`agents.get`), optional run facts and the
   * task owner/revision. Everything is best-effort; `available:false` means the
   * host could not answer and recovery stays conservative.
   */
  async function nativeFactsOf(request) {
    const facts = { available: true, member: null, session: null, task: null }
    const treeId = typeof request?.treeId === 'string' ? request.treeId : null
    const subagents = readService(ctx, 'subagents')
    const agents = readService(ctx, 'agents')
    let catalog
    if (treeId === null || subagents === undefined || typeof subagents.listDescendants !== 'function') {
      facts.available = false
    } else {
      try {
        catalog = await subagents.listDescendants(treeId)
      } catch (error) {
        facts.available = false
        catalog = undefined
        warn(ctx?.logger, 'subagent-lite: could not list native descendants during recovery', error)
      }
    }
    const candidateId = request?.childSessionId ?? request?.reservedChildId ?? null
    if (candidateId !== null && candidateId !== undefined) {
      const row = Array.isArray(catalog)
        ? catalog.find(entry => entry !== null && entry !== undefined && entry.id === candidateId)
        : undefined
      const live = typeof agents?.get === 'function' ? agents.get(candidateId) : undefined
      facts.member = {
        present: row !== undefined || (live !== undefined && live !== null),
        live: live !== undefined && live !== null,
        running: live?.status === 'running',
        name: (row !== undefined && typeof row.path === 'string' && row.path !== '') ? row.path : (live?.memberName ?? null),
      }
      const seam = readService(ctx, 'liteSessionFacts')
      if (seam !== undefined && seam !== null && typeof seam.sessionFacts === 'function') {
        try {
          const session = await seam.sessionFacts(candidateId)
          facts.session = session === undefined || session === null ? { available: false } : session
        } catch {
          facts.session = { available: false }
        }
      } else {
        // Run ids are not exposed by the installed host. Use the durable
        // session store (stat) as an existence check; run-state facts stay
        // unavailable, so recovery falls back to member liveness and asks the
        // Lead to verify item by item.
        let exists = row !== undefined || (live !== undefined && live !== null)
        const persistence = readService(ctx, 'sessionPersistence')
        if (!exists && persistence !== undefined && persistence !== null && typeof persistence.stat === 'function') {
          try {
            const snapshot = await persistence.stat(candidateId)
            exists = snapshot !== undefined && snapshot !== null
          } catch {
            // The durable store could not answer; keep what the catalog said.
          }
        }
        facts.session = {
          available: false,
          exists,
          activeRunId: null,
          lastRunId: null,
          lastStopReason: null,
        }
      }
    }
    if (typeof request?.taskId === 'string' && request.taskId !== '') {
      const caller = treeCallerOf(treeId)
      if (caller === undefined) {
        facts.task = { available: false }
      } else {
        const taskFacts = await taskFactsOf(caller, request.taskId)
        if (taskFacts.available !== true) facts.task = { available: false }
        else if (taskFacts.enabled !== true) facts.task = { available: false }
        else if (taskFacts.task === null || taskFacts.task === undefined) facts.task = { available: true, exists: false }
        else {
          facts.task = {
            available: true,
            exists: true,
            ownerId: taskFacts.task.ownerId ?? null,
            status: taskFacts.task.status ?? null,
            revision: taskFacts.task.revision ?? null,
          }
        }
      }
    }
    return facts
  }

  return {
    nativeFacts: nativeFactsOf,

    /**
     * Re-bind one live child to the role enforcement controller from its
     * durable record (used after restart recovery adopts a live run). The
     * record's captured grant/task state is the bound; an existing scope is
     * reused, never duplicated.
     */
    async attachRoleSession(record) {
      const enforcement = runtime.enforcement
      if (enforcement === undefined || record === undefined || record === null) return 0
      const agents = readService(ctx, 'agents')
      try {
        return await enforcement.reattach({ agents, records: [record] })
      } catch (error) {
        warn(ctx?.logger, 'subagent-lite: could not bind the adopted child to its role session', error)
        return 0
      }
    },

    checkStart({ provider, needsAgentOptions }) {
      const tools = readService(ctx, 'tools')
      const subagents = readService(ctx, 'subagents')
      const toolBoundary = tools !== undefined
        && typeof tools.register === 'function'
        && typeof tools.guard === 'function'
        && typeof tools.restrict === 'function'
      const subagentService = subagents !== undefined
        && typeof subagents.startActivation === 'function'
        && typeof subagents.getProvider === 'function'
      if (!toolBoundary || !subagentService) {
        return { ok: false, code: 'CAPABILITY_UNAVAILABLE', message: 'Managed subagent delegation is unavailable because the host lacks the subagent service or the tool boundaries that enforce roles. Nothing was started; the native entry is unchanged.' }
      }
      const chosen = subagents.getProvider(provider)
      if (chosen === undefined || chosen === null || chosen.continuable !== true) {
        if (provider === FORK_PROVIDER) {
          return { ok: false, code: 'FORK_UNAVAILABLE', message: 'inherit_context (Fork) is not available on this host because no continuable fork provider is registered. Nothing was started; the delegation was not changed into Spawn.' }
        }
        return { ok: false, code: 'CAPABILITY_UNAVAILABLE', message: 'Managed subagent delegation is unavailable because the host lacks a continuable spawn provider. Nothing was started; the native entry is unchanged.' }
      }
      if (provider === FORK_PROVIDER && chosen.inheritsParentContext !== true) {
        return { ok: false, code: 'FORK_UNAVAILABLE', message: 'The registered fork provider does not inherit the parent context, so this request cannot be honored as a native Fork. Nothing was started; the delegation was not changed into Spawn.' }
      }
      if (needsAgentOptions === true && chosen.capabilities?.agentOptions !== true) {
        return { ok: false, code: 'MODEL_OVERRIDE_UNAVAILABLE', message: `The ${provider} provider cannot apply per-delegation model or thinking overrides. Omit model/thinking or use a provider with agentOptions support. Nothing was started.` }
      }
      return { ok: true }
    },

    /**
     * B1 follow-up: resolve (and lazily register) the Lite-owned preset that
     * bounds a Spawn child after this plugin is unloaded.
     *
     * Never throws and never blocks a delegation: a missing registry, a
     * preset-free tree or an undeclarable parent preset only means the request
     * goes out unprotected and the record says so.
     *
     * @param {{ root?: object }} caller - the delegating root (tree Lead).
     * @param {'spawn'|'fork'} provider - resolved provider of this request.
     * @returns `{ state, parentId?, presetId?, reason? }`.
     */
    async resolvePreset(caller, provider) {
      if (provider !== SPAWN_PROVIDER) {
        // A Fork's provider sets `agentPreset:false`; the host would reject a
        // preset outright. This stays an explicit, warned gap (B1-Fork).
        return { state: 'fork-gap', reason: 'a Fork child inherits the parent context and its provider cannot carry an agent preset' }
      }
      const presetManager = runtime.presets
      if (presetManager === undefined || presetManager === null) {
        return { state: 'unprotected', reason: 'the plugin has no preset manager for this activation' }
      }
      const rootAgent = agentOf(caller)
      try {
        return await presetManager.presetForRoot(rootAgent)
      } catch (error) {
        warn(ctx?.logger, 'subagent-lite: could not resolve the Lite preset for this Spawn', error)
        return { state: 'unprotected', reason: `the Lite preset could not be resolved: ${describeError(error)}` }
      }
    },

    /**
     * Capability check for continuing an existing child session. Unlike a new
     * start this needs the host sendMessage path and the tool boundaries, but
     * no live provider (a Fork-origin session resumes without a fork provider).
     */
    checkResume() {
      const tools = readService(ctx, 'tools')
      const subagents = readService(ctx, 'subagents')
      const toolBoundary = tools !== undefined
        && typeof tools.guard === 'function'
        && typeof tools.restrict === 'function'
      const canSend = subagents !== undefined && typeof subagents.sendMessage === 'function'
      if (!toolBoundary || !canSend) {
        return { ok: false, code: 'CAPABILITY_UNAVAILABLE', message: 'The host cannot continue an existing child session safely because the subagent sendMessage path or tool boundaries are unavailable. Nothing was resumed.' }
      }
      return { ok: true }
    },

    async projectRoot(caller, signal) {
      const workingDirectory = readService(ctx, 'workingDirectory')
      const agent = agentOf(caller)
      if (workingDirectory !== undefined && typeof workingDirectory.ensure === 'function') {
        try {
          const cwd = await workingDirectory.ensure(agent, signal)
          if (typeof cwd === 'string' && cwd !== '') return cwd
        } catch (error) {
          warn(ctx?.logger, 'subagent-lite: could not resolve the session working directory', error)
        }
      }
      const header = agent?.session?.header
      const cwd = header?.cwd
      if (typeof cwd === 'string' && cwd !== '') return cwd
      return process.cwd()
    },

    async resolveModel(request) {
      const resolver = createModelResolver(ctx)
      return resolver(request)
    },

    async roleFacts(caller, projectRoot, signal) {
      const tools = readService(ctx, 'tools')
      const scope = scopeAgent(caller, projectRoot)
      let knownTools = null
      if (scope !== undefined) {
        try {
          knownTools = (tools?.getAll?.(scope) ?? []).map(definition => definition.name)
        } catch {
          knownTools = null
        }
      }
      let knownSkills = []
      try {
        knownSkills = await listSkills(scope ?? caller, signal, projectRoot)
      } catch (error) {
        warn(ctx?.logger, 'subagent-lite: could not list host skills for role validation', error)
      }
      return { knownTools, knownSkills, projectRoot: projectRoot ?? null }
    },

    async resolveSkills(caller, signal, projectRoot) {
      return listSkills(caller, signal, projectRoot)
    },

    async readSkill(name, caller, signal, projectRoot) {
      const skillsService = readService(ctx, 'skills')
      if (skillsService === undefined || typeof skillsService.get !== 'function') return undefined
      const agent = agentOf(caller)
      const workingDirectory = readService(ctx, 'workingDirectory')
      const options = { signal }
      if (agent !== undefined && agent !== null) options.scope = agent
      if (typeof projectRoot === 'string' && projectRoot !== '') options.cwd = projectRoot
      if (workingDirectory !== undefined && typeof workingDirectory.ensure === 'function' && agent !== undefined) {
        try {
          const cwd = await workingDirectory.ensure(agent, signal)
          if (typeof cwd === 'string' && cwd !== '') options.cwd = cwd
        } catch {
          // Loading may still resolve a scope-level skill.
        }
      }
      const skill = await skillsService.get(name, options)
      if (skill === undefined) return undefined
      return { name: skill.name, content: skill.content, source: skill.source, provider: skill.provider }
    },

    async startActivation(caller, request) {
      const subagents = readService(ctx, 'subagents')
      if (subagents === undefined || typeof subagents.startActivation !== 'function') {
        throw new LiteError('CAPABILITY_UNAVAILABLE', 'The host subagent service is no longer available; nothing was started.')
      }
      const signal = request.signal ?? new AbortController().signal
      const enforcement = runtime.enforcement
      const intentBase = {
        parentId: caller.agent.id,
        role: request.role,
        projectId: request.projectId,
        grant: request.grant,
        preload: request.preload ?? [],
        knownSkills: request.knownSkills ?? [],
        task: request.task === undefined || request.task === null
          ? null
          : {
              ...request.task,
              taskId: request.task.taskId ?? request.task.teamTaskId,
              revision: request.task.revision ?? null,
              mode: 'claim',
            },
        delegationId: request.delegationId ?? null,
        treeId: caller.rootId ?? caller.root?.id ?? null,
      }
      let intent = null
      if (enforcement !== undefined) intent = enforcement.beginStart(caller.agent, intentBase)
      let activation
      try {
        activation = await subagents.startActivation({
          provider: request.provider,
          label: request.label,
          ...(request.name === undefined ? {} : { name: request.name }),
          ...(request.childId === undefined ? {} : { childId: request.childId }),
          prompt: request.prompt,
          parent: caller.agent,
          signal,
          delivery: request.delivery,
          ...(request.agentOptions === undefined ? {} : { agentOptions: request.agentOptions }),
          // B1 follow-up: a Spawn child records this preset in its session
          // header, so the host restores it from the Lite definition and
          // refuses the cold resume once that definition is unregistered. A
          // Fork never carries one (its provider sets `agentPreset:false`).
          ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }),
        })
      } catch (error) {
        if (enforcement !== undefined && intent !== null) enforcement.abortStart(intent)
        throw error
      }
      if (enforcement !== undefined && intent !== null) {
        enforcement.finishStart(intent, activation.childId)
      }
      const result = enforcement === undefined
        ? activation.result
        : Promise.resolve(activation.result).then(value => enforcement.finalizeResult(activation.childId, value))
      const taskClaim = request.task?.teamTaskId === undefined || request.task?.teamTaskId === null
        ? null
        : await claimBoundTask(caller, request, activation)
      return {
        childId: activation.childId,
        name: activation.name,
        messageId: activation.messageId ?? null,
        result,
        dispose: activation.dispose,
        taskClaim,
      }
    },

    /**
     * Cold resume of an existing child session: the real host API is
     * `ctx.subagents.sendMessage(rootAgent, childSessionId, content, { signal })`.
     * It restores the target when absent (reserving a slot inside the host and
     * rejecting `ACTIVATION_LIMIT_REACHED` when full), then accepts the message
     * into its inbox. The returned MessageId means inbox acceptance only; the
     * new execution is correlated through `subagent/start` / `subagent/end`.
     */
    async continueActivation(caller, request) {
      const subagents = readService(ctx, 'subagents')
      if (subagents === undefined || typeof subagents.sendMessage !== 'function') {
        throw new LiteError('CAPABILITY_UNAVAILABLE', 'The host subagent service cannot message an existing child session; nothing was resumed.')
      }
      const signal = request.signal ?? new AbortController().signal
      const enforcement = runtime.enforcement
      const intentBase = {
        parentId: caller.agent.id,
        role: request.role,
        projectId: request.projectId,
        grant: request.grant,
        preload: request.preload ?? [],
        knownSkills: request.knownSkills ?? [],
        task: request.task === undefined || request.task === null
          ? null
          : {
              ...request.task,
              taskId: request.task.taskId ?? request.task.teamTaskId,
              revision: request.task.revision ?? null,
              mode: 'resume',
            },
        delegationId: request.delegationId ?? null,
        treeId: caller.rootId ?? caller.root?.id ?? null,
      }
      let intent = null
      if (enforcement !== undefined) intent = enforcement.expectContinuation(request.childSessionId, intentBase)
      let messageId
      try {
        messageId = await subagents.sendMessage(caller.agent, request.childSessionId, request.prompt, { signal })
      } catch (error) {
        if (enforcement !== undefined && intent !== null) enforcement.cancelContinuation(request.childSessionId)
        throw error
      }
      if (enforcement !== undefined && intent !== null) enforcement.finishContinuation(intent, request.childSessionId)
      return { messageId: messageId ?? null }
    },

    /**
     * Read the native Teams board facts for a task-bound request. The board is
     * the only source of task owner, dependency readiness and revision; Lite
     * never keeps a competing board.
     */
    taskFacts: taskFactsOf,

    listBoardTasks: listBoardTasksOf,

    releaseTask: releaseTaskOf,

    treeCaller(treeId) {
      return treeCallerOf(treeId)
    },

    resolveMemberTree(info) {
      return memberTree(info)
    },

    memberProfile(memberId) {
      const agents = readService(ctx, 'agents')
      const subagents = readService(ctx, 'subagents')
      const agent = typeof memberId === 'string' ? agents?.get?.(memberId) : undefined
      if (agent === undefined || agent === null) return { live: false, cwd: null, name: null, rootId: null }
      let rootId = null
      try {
        rootId = subagents?.rootOf?.(agent)?.id ?? null
      } catch {
        rootId = null
      }
      const cwd = typeof agent.session?.header?.cwd === 'string' && agent.session.header.cwd !== ''
        ? agent.session.header.cwd
        : null
      return { live: true, cwd, name: agent.memberName ?? null, rootId }
    },

    /**
     * Capture the native board synchronously at `subagent/end` time, before
     * later scheduler writes, so reconciliation can report what the failed
     * member held when its execution ended (A returned, B reassigned, C
     * completed later). The snapshot is only data; every write re-verifies.
     */
    snapshotBoardForMember(info) {
      const teams = readService(ctx, 'agentTeams')
      if (teams === undefined || teams === null || typeof teams.listTasks !== 'function') return undefined
      const resolved = memberTree(info)
      if (resolved === undefined) return undefined
      const root = resolved.caller.agent ?? resolved.caller.root
      let enabled
      try {
        enabled = typeof teams.isEnabled === 'function' ? teams.isEnabled(root) === true : true
      } catch (error) {
        return { available: false, enabled: false, reason: errorCodeOf(error) ?? 'TEAMS_UNAVAILABLE', tasks: [] }
      }
      if (!enabled) return { available: true, enabled: false, reason: 'TEAMS_DISABLED', tasks: [] }
      try {
        const listed = teams.listTasks(root)
        return {
          available: true,
          enabled: true,
          tasks: (Array.isArray(listed) ? listed : []).map(taskViewOf),
        }
      } catch (error) {
        return { available: false, enabled: true, reason: errorCodeOf(error) ?? 'TASK_LIST_FAILED', tasks: [] }
      }
    },

    capacity(caller) {
      const subagents = readService(ctx, 'subagents')
      if (subagents === undefined || typeof subagents.capacityOf !== 'function') return undefined
      try {
        return subagents.capacityOf(caller.agent)
      } catch {
        return undefined
      }
    },

    interrupt(caller, childSessionId) {
      const subagents = readService(ctx, 'subagents')
      if (subagents === undefined || typeof subagents.interrupt !== 'function') {
        throw new LiteError('CAPABILITY_UNAVAILABLE', 'The host subagent service cannot interrupt executions; nothing was stopped.')
      }
      subagents.interrupt(childSessionId, { kind: 'ancestor', agent: caller.agent })
    },

    async notifyLead(caller, text) {
      const root = caller.root
      if (root === undefined || root === null || typeof root.followup !== 'function') {
        throw new LiteError('NOTIFY_UNAVAILABLE', 'The tree root agent is no longer available to receive the result.')
      }
      root.followup(createLeadMessage(text))
    },
  }
}

/** Monotonic defence: native creation tools stay denied even if a nearer registration bypasses a mask. */
function managedGuard(execution) {
  if (execution === undefined || execution === null || execution.agent === undefined) return undefined
  if (!NATIVE_CREATE_TOOL_NAMES.includes(execution.name)) return undefined
  return {
    reason: `Native ${execution.name} is disabled while subagent-lite manages delegation; use the Agent tool to create a delegation.`,
    info: { name: 'LiteError', code: 'NATIVE_DELEGATION_DISABLED' },
  }
}

/**
 * Team policy overrides currently registered per Agent, process-wide.
 *
 * A `team:policy` section registered on an Agent's own scope belongs to that
 * Agent's fiber, so it can outlive a plugin instance that never got to run its
 * teardown (a crash). The next instance adopts the existing registration from
 * here instead of adding a second one, so enable/disable/adoption cycles leave
 * exactly one override per Agent. A fresh process starts with an empty
 * registry, so nothing stale can be adopted after a real restart.
 */
const POLICY_REGISTRY = Symbol.for('dsh-subagent-lite.team-policy.v1')
function policyRegistry() {
  let registry = globalThis[POLICY_REGISTRY]
  if (registry === undefined) {
    registry = new WeakMap()
    Object.defineProperty(globalThis, POLICY_REGISTRY, { value: registry, configurable: true })
  }
  return registry
}

/**
 * Hide the native creation tools from every live and future agent by scoping a
 * deny restriction to each agent's tool layer and keeping the disposers so
 * plugin unload releases them (agent.ctx outlives this plugin).
 *
 * The same per-agent bookkeeping carries the B2 Teams policy override: managed
 * mode registers a corrected `team:policy` section on each agent's OWN scope,
 * which replaces the native global section of the same name for that agent
 * (DSH resolves one effective section per name, nearest scope last). Registering
 * on the plugin's global context would accumulate a duplicate instead.
 */
function installManagedMode(ctx, logger) {
  const masks = new Map()
  /** Per agent: its Teams policy section registration, owned by this plugin instance. */
  const policies = new Map()
  const systemPrompt = readService(ctx, 'systemPrompt')
  const canRegisterPolicy = systemPrompt !== undefined && systemPrompt !== null
    && typeof systemPrompt.section === 'function'

  /**
   * Register the corrected Teams policy on one agent's scope. Idempotent per
   * agent: the map is the single source of truth, so adoption after a re-enable
   * never stacks a second registration.
   */
  const attachPolicy = (agent) => {
    if (!canRegisterPolicy || agent === undefined || agent === null || policies.has(agent)) return
    // A registration left by an instance that never ran its teardown (crash) is
    // adopted, never stacked: one override per Agent across every cycle.
    const adopted = policyRegistry().get(agent)
    if (adopted !== undefined) {
      policies.set(agent, adopted)
      return
    }
    const scopedPrompt = agent.ctx?.systemPrompt
    if (scopedPrompt === undefined || scopedPrompt === null || typeof scopedPrompt.section !== 'function') return
    try {
      const dispose = scopedPrompt.section({
        name: TEAM_POLICY_SECTION,
        order: teamPolicyOrder(systemPrompt),
        retirement: TEAM_POLICY_RETIREMENT,
        // Mirrors the native predicate: no Teams for this agent renders nothing,
        // and an agent whose live root is gone must not fail the assembly.
        text: () => managedTeamPolicyText(ctx, agent),
      })
      policies.set(agent, dispose)
      policyRegistry().set(agent, dispose)
    } catch (error) {
      warn(logger, 'subagent-lite: could not override the Teams policy for an agent', error)
    }
  }

  const detachPolicy = (agent) => {
    const dispose = policies.get(agent)
    if (dispose === undefined) return
    policies.delete(agent)
    if (policyRegistry().get(agent) === dispose) policyRegistry().delete(agent)
    try {
      dispose()
    } catch (error) {
      warn(logger, 'subagent-lite: could not release an agent Teams policy override', error)
    }
  }

  const attach = (agent) => {
    if (agent === undefined || agent === null) return
    // The policy follows the same agents the tool mask covers; both are
    // idempotent, so a live agent adopted at apply time is registered once.
    attachPolicy(agent)
    if (masks.has(agent)) return
    const scopedTools = agent.ctx?.tools
    if (scopedTools === undefined || typeof scopedTools.restrict !== 'function') return
    try {
      masks.set(agent, scopedTools.restrict({ deny: [...NATIVE_CREATE_TOOL_NAMES] }))
    } catch (error) {
      warn(logger, 'subagent-lite: could not hide the native creation tools from an agent', error)
    }
  }

  const detach = (agent) => {
    detachPolicy(agent)
    const dispose = masks.get(agent)
    if (dispose === undefined) return
    masks.delete(agent)
    try {
      dispose()
    } catch (error) {
      warn(logger, 'subagent-lite: could not release an agent tool restriction', error)
    }
  }

  return ctx.effect(() => {
    const offCreated = ctx.on('agent/created', ({ agent }) => { attach(agent) }, { global: true })
    const offDisposed = ctx.on('agent/disposed', ({ agent }) => { detach(agent) }, { global: true })
    const agents = readService(ctx, 'agents')
    if (agents !== undefined && typeof agents.list === 'function') {
      for (const agent of agents.list()) attach(agent)
    }
    return () => {
      if (typeof offCreated === 'function') offCreated()
      if (typeof offDisposed === 'function') offDisposed()
      // Release every per-agent registration this instance made (both maps):
      // after unload no Lite override may remain on a still-live agent.
      for (const agent of [...policies.keys()]) detachPolicy(agent)
      for (const dispose of [...masks.values()]) {
        try {
          dispose()
        } catch {
          // The agent may already be gone; nothing else to release.
        }
      }
      masks.clear()
    }
  }, 'subagent-lite:managed-mode')
}


/**
 * Bounded host capability/notice snapshot. Critical capabilities gate managed
 * mode entirely; optional capabilities only disable their enhancement and are
 * surfaced as notices. `auto_stop_allowed` is false whenever monitoring signals
 * are insufficient (T07 consumes this flag).
 */
function buildCapabilitySnapshot(ctx, runtime = {}) {
  const tools = readService(ctx, 'tools')
  const subagents = readService(ctx, 'subagents')
  const storageDomain = readService(ctx, 'storageDomain')
  const teams = readService(ctx, 'agentTeams')
  const seam = readService(ctx, 'liteOptionalCapabilities')
  const spawn = subagents !== undefined && subagents !== null && typeof subagents.getProvider === 'function'
    ? subagents.getProvider(SPAWN_PROVIDER)
    : undefined
  const subagentsOk = subagents !== undefined && subagents !== null
    && typeof subagents.startActivation === 'function'
    && typeof subagents.getProvider === 'function'
    && spawn?.continuable === true
  const toolBoundaryOk = tools !== undefined && tools !== null
    && typeof tools.register === 'function'
    && typeof tools.guard === 'function'
    && typeof tools.restrict === 'function'
  const storageOk = runtime.storageOpened === true
    && storageDomain !== undefined && storageDomain !== null && typeof storageDomain.open === 'function'
  const teamsOk = teams !== undefined && teams !== null && typeof teams.getTask === 'function'
  const uiOk = seam?.uiSlots !== false
  const monitoringOk = seam?.monitoring !== false
  // B1 follow-up: Spawn children get a Lite-owned preset so their cold resume
  // fails closed after unload. It is optional hardening: when it is unavailable
  // managed mode keeps working and results/status say "unprotected".
  const presetManager = runtime.presets
  const presetCapability = presetManager !== undefined && typeof presetManager.capability === 'function'
    ? presetManager.capability()
    : { id: 'preset-protection', ok: false, detail: 'the preset manager is not installed for this activation, so Spawn children cannot record a Lite-owned preset' }

  const critical = [
    { id: 'subagents', ok: subagentsOk, detail: subagentsOk ? 'subagent service with a continuable spawn provider is available' : 'the host subagents service or its continuable spawn provider is unavailable' },
    { id: 'tool-boundary', ok: toolBoundaryOk, detail: toolBoundaryOk ? 'tool registration, restrictions and guards are available' : 'runtime tool restrictions/guards are unavailable' },
    { id: 'storage', ok: storageOk, detail: storageOk ? 'Lite storage is open' : 'reliable Lite storage is not open' },
  ]
  const optional = [
    { id: 'teams', ok: teamsOk, detail: teamsOk ? 'native Agent Teams is available' : 'native Agent Teams is unavailable; task-bound delegations are disabled' },
    presetCapability,
    { id: 'ui-slots', ok: uiOk, detail: uiOk ? 'the panel/settings UI enhancement is enabled' : 'UI slots are unavailable; only the UI enhancement is disabled' },
    { id: 'monitoring', ok: monitoringOk, detail: monitoringOk ? 'monitoring signals are available' : 'monitoring signals are insufficient; auto-stop must stay disabled' },
  ]
  const notices = []
  if (!subagentsOk) notices.push({ code: 'CAPABILITY_SUBAGENTS_UNAVAILABLE', severity: 'error', capability: 'subagents', message: 'Managed delegation is off because the host subagent service or its continuable provider is unavailable; the native delegation entry is unchanged.' })
  if (!toolBoundaryOk) notices.push({ code: 'CAPABILITY_TOOL_BOUNDARY_UNAVAILABLE', severity: 'error', capability: 'tool-boundary', message: 'Managed delegation is off because runtime tool restrictions/guards are unavailable; the native delegation entry is unchanged.' })
  if (!storageOk) notices.push({ code: 'CAPABILITY_STORAGE_UNAVAILABLE', severity: 'error', capability: 'storage', message: 'Managed delegation is off because reliable Lite storage could not be opened; the native delegation entry is unchanged.' })
  if (!teamsOk) notices.push({ code: 'TEAMS_UNAVAILABLE', severity: 'warning', capability: 'teams', message: 'Native Agent Teams is unavailable; task-bound delegations are disabled, ordinary delegations still work.' })
  if (!uiOk) notices.push({ code: 'UI_SLOTS_UNAVAILABLE', severity: 'warning', capability: 'ui-slots', message: 'The host UI slots for the Lite panel/settings are missing; only that enhancement is disabled.' })
  if (presetCapability.ok !== true) notices.push({ code: 'PRESET_PROTECTION_UNAVAILABLE', severity: 'warning', capability: 'preset-protection', message: `Spawn children cannot be preset-protected (${presetCapability.detail}); they still run, but after unload a cold resume of such a child may run wider than its role.` })
  if (!monitoringOk) notices.push({ code: 'MONITORING_SIGNALS_INSUFFICIENT', severity: 'warning', capability: 'monitoring', message: 'Monitoring signals are insufficient; Watchdog auto-stop must stay disabled (autoStopAllowed=false).' })
  const allCritical = critical.every(item => item.ok === true)
  return {
    checkedAt: Date.now(),
    mode: allCritical ? 'managed' : 'degraded',
    critical,
    optional,
    notices: notices.slice(0, 8),
    autoStopAllowed: allCritical && monitoringOk,
  }
}

/** Bounded, snake_case public view of a capability snapshot (host user API). */
function capabilityPublicView(snapshot) {
  if (snapshot === null || snapshot === undefined) return undefined
  const item = entry => ({ id: entry.id, ok: entry.ok === true, detail: typeof entry.detail === 'string' ? entry.detail : '' })
  return {
    mode: snapshot.mode,
    checked_at: snapshot.checkedAt ?? null,
    critical: (snapshot.critical ?? []).slice(0, 8).map(item),
    optional: (snapshot.optional ?? []).slice(0, 8).map(item),
    auto_stop_allowed: snapshot.autoStopAllowed === true,
    preset_protection: (() => {
      const item = (snapshot.optional ?? []).find(entry => entry.id === 'preset-protection')
      return { available: item?.ok === true, detail: typeof item?.detail === 'string' ? item.detail : '' }
    })(),
    notices: (snapshot.notices ?? []).slice(0, 8).map(notice => ({
      code: notice.code,
      severity: notice.severity ?? 'warning',
      ...(notice.capability === undefined ? {} : { capability: notice.capability }),
      message: typeof notice.message === 'string' ? notice.message : '',
    })),
  }
}

/**
 * Apply the plugin: activate managed mode only when every critical capability
 * is present; otherwise register nothing so the native entry stays available.
 * @param {object} ctx - host plugin context.
 * @param {{}} [config] - reserved for later tickets.
 * @returns {Promise<void>} resolves after activation or a deliberate no-op.
 */
export async function apply(ctx, config = {}) {
  void config
  const logger = ctx?.logger
  const tools = readService(ctx, 'tools')
  const subagents = readService(ctx, 'subagents')
  const storageDomain = readService(ctx, 'storageDomain')

  const problems = []
  if (tools === undefined || typeof tools.register !== 'function'
    || typeof tools.guard !== 'function' || typeof tools.restrict !== 'function') {
    problems.push('host tools service with register, guard, and restrict')
  }
  if (subagents === undefined || typeof subagents.startActivation !== 'function'
    || typeof subagents.getProvider !== 'function') {
    problems.push('host subagents service')
  } else if (subagents.getProvider(SPAWN_PROVIDER)?.continuable !== true) {
    problems.push('a continuable spawn provider')
  }
  if (storageDomain === undefined || typeof storageDomain.open !== 'function') {
    problems.push('host storageDomain service')
  }
  const provideDegraded = (failure, runtime = { storageOpened: false }) => {
    const snapshot = buildCapabilitySnapshot(ctx, runtime)
    const view = capabilityPublicView(snapshot)
    // T09: a failed storage open / validation is surfaced with its real code
    // and detail through the user API, the UI payload and the host log. The
    // old data is never opened, overwritten or auto-dispatched and the native
    // entry stays untouched.
    const reason = failure === undefined || failure === null
      ? { code: 'CAPABILITY_UNAVAILABLE', detail: 'a critical host capability is missing' }
      : { code: typeof failure.code === 'string' ? failure.code : 'CAPABILITY_UNAVAILABLE', detail: typeof failure.detail === 'string' ? failure.detail : '' }
    const degraded = {
      degraded: true,
      failure: { ...reason },
      capabilities: async () => view,
      notices: async () => view.notices,
    }
    try {
      ctx.effect(() => ctx.provide('subagentLite', degraded), 'subagent-lite:degraded-api')
    } catch (error) {
      warn(logger, 'subagent-lite: could not expose the degraded capability notice', error)
    }
    // The UI half still loads; serve a degraded state so the panel can say why
    // managed delegation is off instead of failing to read.
    if (typeof ctx.inject === 'function') {
      try {
        ctx.inject(['connection'], (scope) => {
          registerLiteUiRoutes(scope, { degraded: view, failure: reason })
        })
      } catch (error) {
        warn(logger, 'subagent-lite: could not register the degraded UI routes', error)
      }
    }
    return snapshot
  }
  if (problems.length > 0) {
    warn(logger, `subagent-lite: managed mode is off because the host lacks critical capabilities: ${problems.join(', ')}. The native delegation entry is unchanged.`)
    provideDegraded({ code: 'CAPABILITY_UNAVAILABLE', detail: `missing critical host capabilities: ${problems.join(', ')}` })
    return
  }

  let storage
  try {
    storage = await openLiteStorage(storageDomain)
  } catch (error) {
    warn(logger, `subagent-lite: managed mode is off because reliable storage could not be opened: ${describeError(error)}. The existing Lite data was not modified and the native delegation entry is unchanged.`)
    provideDegraded({ code: errorCodeOf(error) ?? 'STORAGE_OPEN_FAILED', detail: describeError(error) })
    return
  }
  // The plugin may have been unloaded while storage was opening.
  if (ctx.fiber !== undefined && ctx.fiber !== null && ctx.fiber.uid === null) {
    await storage.close().catch(() => {})
    return
  }

  const registered = []
  let serviceForCleanup
  /**
   * T09: false until `apply()` has finished every step that can throw. The
   * shutdown pass must only run for a plugin that actually became active —
   * a partial activation that throws and is cleaned up never ran the tools or
   * accepted work, so spawning durable freezes/stop requests/interrupts would
   * be side effects of a plugin that never enabled.
   */
  let activated = false
  /**
   * T09: the shutdown pass promise. The host disposes effects concurrently
   * (reverse registration order, `Promise.all` in cordis `_unload`), so
   * storage close and timer disposal must explicitly wait for the pass rather
   * than rely on being invoked after it. The shutdown effect is registered
   * last, so the host invokes it first and assigns this before the other
   * disposer bodies run; the fake host mirrors that concurrency.
   */
  let shutdownPromise = null
  try {
    const roleFs = readService(ctx, 'liteRoleFs')
      ?? readService(ctx, 'roleFs')
      ?? createRoleFileSystem()
    const catalog = createRoleCatalog({ store: storage.port, rolesFs: roleFs, clock: { now: () => Date.now() } })
    const runtime = { storageOpened: true }
    // B1 follow-up: the Lite-owned presets that keep a Spawn child's role hard
    // constraints in force after this plugin is unloaded. Registration is lazy
    // (one derived preset per parent preset) and `close()` runs from a teardown
    // effect below, so unloading unregisters them and every cold resume of a
    // child that recorded one fails closed instead of running wider.
    runtime.presets = createPresetManager({
      agentPresets: readService(ctx, 'agentPresets'),
      configEditor: readService(ctx, 'configEditor'),
      log: (level, message, error) => {
        const target = logger !== undefined && logger !== null && typeof logger[level] === 'function' ? logger[level] : undefined
        if (target === undefined) warn(logger, message, error)
        else if (error === undefined) target.call(logger, message)
        else target.call(logger, message, error)
      },
    })
    const hostPort = createHostPort(ctx, runtime)
    const projectRootOf = (caller, signal) => hostPort.projectRoot(caller, signal)
    let enforcement
    const roleFacts = async (caller, projectRoot, signal) => {
      const facts = await hostPort.roleFacts(caller, projectRoot, signal)
      return facts
    }
    enforcement = createRoleEnforcement({
      ctx,
      catalog,
      roleFacts,
      projectRootOf,
      taskFacts: (agent, taskId, signal) => hostPort.taskFacts(agent, taskId, signal),
      onTaskAuthorizationLost: (info) => {
        if (typeof runtime.onTaskAuthorizationLost === 'function') runtime.onTaskAuthorizationLost(info)
      },
      logger,
    })
    runtime.enforcement = enforcement
    const testClock = readService(ctx, 'liteClock')
    const testScheduler = readService(ctx, 'liteScheduler')
    const service = createLiteService({
      clock: testClock ?? { now: () => Date.now() },
      scheduler: testScheduler ?? createNodeScheduler(),
      ids: { reserveChildId: () => randomUUID() },
      store: storage.port,
      host: hostPort,
      roles: catalog,
      log: (level, message, error) => {
        const target = logger !== undefined && logger !== null && typeof logger[level] === 'function' ? logger[level] : undefined
        if (target === undefined) {
          warn(logger, message, error)
          return
        }
        if (error === undefined) target.call(logger, message)
        else target.call(logger, message, error)
      },
    })
    serviceForCleanup = service
    // Restart recovery: classify persisted work and gate it behind the Lead.
    // Nothing is auto-dispatched or auto-continued here.
    await service.reconcileOnStartup()
    // T09: re-adopt/revalidate the role sessions of still-live managed children
    // after a reload. Existing agent-scoped restrictions and guards are reused
    // (never duplicated) and the effective grant can only narrow.
    try {
      await enforcement.reattach({
        agents: readService(ctx, 'agents'),
        records: await service.managedChildRecords(),
      })
    } catch (error) {
      warn(logger, 'subagent-lite: could not reattach the role enforcement of live managed children', error)
    }
    // B1 follow-up: re-register the derived presets that existing managed
    // children recorded, so re-enabling restores the fail-closed property for
    // them instead of leaving their cold resume refused until a new Spawn
    // happens to derive the same id. Idempotent per parent preset.
    try {
      await runtime.presets.restoreFromRecords(await service.managedChildRecords())
    } catch (error) {
      warn(logger, 'subagent-lite: could not restore the Lite presets of existing managed children', error)
    }
    await service.setCapabilities(buildCapabilitySnapshot(ctx, runtime))
    runtime.onTaskAuthorizationLost = (info) => {
      Promise.resolve()
        .then(() => service.noteTaskAuthorizationLost(info))
        .catch(error => warn(logger, 'subagent-lite: could not record a blocked task authorization', error))
    }
    const resolveCallerFor = (agent, toolName) => resolveCaller(ctx, agent, toolName)
    const { agentTool, controlTool } = createToolDefinitions({ service, resolveCaller: resolveCallerFor })

    registered.push(ctx.effect(() => tools.register(agentTool), 'subagent-lite:tool:Agent'))
    registered.push(ctx.effect(() => tools.register(controlTool), 'subagent-lite:tool:AgentControl'))
    registered.push(ctx.effect(() => tools.guard(managedGuard), 'subagent-lite:guard'))
    registered.push(ctx.effect(() => tools.guard(enforcement.guard), 'subagent-lite:role-guard'))
    registered.push(ctx.effect(() => ctx.on('tools/pre-execute', (exec, next) => enforcement.onPreExecute(exec, next), { global: true }), 'subagent-lite:role-pre-execute'))
    registered.push(ctx.effect(() => {
      const offCreated = ctx.on('agent/created', ({ agent }) => { enforcement.onCreated(agent) }, { global: true })
      const offDisposed = ctx.on('agent/disposed', ({ agent }) => { enforcement.onDisposed(agent) }, { global: true })
      return () => {
        if (typeof offCreated === 'function') offCreated()
        if (typeof offDisposed === 'function') offDisposed()
        // T09: role hard constraints stay installed on each managed Agent's
        // own context until that Agent is disposed. Only this plugin instance
        // detaches; the agent-scoped restrictions, synchronous guards and
        // budget listeners are NOT released here.
        enforcement.detachPlugin()
      }
    }, 'subagent-lite:role-sessions'))
    registered.push(ctx.effect(() => {
      const offStart = ctx.on('subagent/start', (info) => { service.noteNativeStart(info) }, { global: true })
      const offEnd = ctx.on('subagent/end', (info) => {
        let snapshot
        try {
          snapshot = typeof hostPort.snapshotBoardForMember === 'function' ? hostPort.snapshotBoardForMember(info) : undefined
        } catch {
          snapshot = undefined
        }
        service.noteNativeEnd(info, snapshot)
      }, { global: true })
      const offSession = ctx.on('session/event', (session, event) => { service.noteSessionEvent(session, event) }, { global: true })
      return () => {
        if (typeof offStart === 'function') offStart()
        if (typeof offEnd === 'function') offEnd()
        if (typeof offSession === 'function') offSession()
      }
    }, 'subagent-lite:native-evidence'))
    // T07 Watchdog wait signals: `agent/paused` / `agent/resumed` announce a
    // blocking wait (approval decision or user answer) on a live agent. Those
    // waits are excluded from "no progress" anomalies.
    registered.push(ctx.effect(() => {
      const offPaused = ctx.on('agent/paused', (payload) => { service.noteAgentPaused(payload) }, { global: true })
      const offResumed = ctx.on('agent/resumed', (payload) => { service.noteAgentResumed(payload) }, { global: true })
      const offToolResult = ctx.on('tools/result', (exec) => { service.noteToolResultProgress(exec?.agent?.id) }, { global: true })
      return () => {
        if (typeof offPaused === 'function') offPaused()
        if (typeof offResumed === 'function') offResumed()
        if (typeof offToolResult === 'function') offToolResult()
      }
    }, 'subagent-lite:watchdog-waits'))
    registered.push(ctx.effect(() => {
      const refresh = () => {
        Promise.resolve()
          .then(() => service.setCapabilities(buildCapabilitySnapshot(ctx, runtime)))
          .catch(error => warn(logger, 'subagent-lite: could not refresh the capability snapshot', error))
      }
      const offRemoved = ctx.on('subagent/provider-removed', refresh, { global: true })
      const offAdded = ctx.on('subagent/provider-added', refresh, { global: true })
      return () => {
        if (typeof offRemoved === 'function') offRemoved()
        if (typeof offAdded === 'function') offAdded()
      }
    }, 'subagent-lite:capabilities'))
    registered.push(installManagedMode(ctx, logger))
    // B1 follow-up: unregister every Lite-owned preset on unload. This runs
    // before the shutdown pass matters (it writes nothing), and it is
    // registered as an ordinary effect so `ctx.effect` releases it on disable
    // exactly like the tools and guards above.
    registered.push(ctx.effect(() => () => runtime.presets.close(), 'subagent-lite:presets'))
    // Wait for the T09 shutdown pass (if the plugin got that far) before
    // closing the store or cancelling timers, so its durable writes still land.
    const afterShutdown = () => Promise.resolve(shutdownPromise).catch(() => {}).then(() => undefined)
    registered.push(ctx.effect(() => () => afterShutdown().then(() => storage.close()), 'subagent-lite:storage'))
    registered.push(ctx.effect(() => () => afterShutdown().then(() => service.dispose()), 'subagent-lite:timers'))
    serviceByContext.set(ctx, service)
    const userApi = {
      approveRoleTrust: async ({ roleName, fingerprint, projectRoot, approvedBy } = {}) => {
        if (approvedBy !== 'user') {
          const error = new Error('Only the host-side user action may approve role trust; the model cannot approve it.')
          error.name = 'LiteError'
          error.code = 'USER_ONLY'
          throw error
        }
        const root = projectRoot ?? await hostPort.projectRoot()
        return service.approveRoleTrust({ roleName, fingerprint, projectRoot: root, approvedBy: 'user' })
      },
      revokeRoleTrust: async ({ roleName, projectRoot } = {}) => {
        const root = projectRoot ?? await hostPort.projectRoot()
        return service.revokeRoleTrust({ roleName, projectRoot: root })
      },
      roles: async ({ projectRoot } = {}) => {
        const root = projectRoot ?? await hostPort.projectRoot()
        const facts = await hostPort.roleFacts(undefined, root)
        return catalog.list({ projectRoot: root, knownTools: facts.knownTools, knownSkills: facts.knownSkills })
      },
      getSettings: async () => service.getSettings(),
      updateSettings: async (patch) => service.updateSettings(patch),
      capabilities: async () => service.getCapabilities(),
      notices: async () => service.getCapabilities()?.notices ?? [],
      recoveryStatus: async () => service.getRecoveryStatus(),
      // T08 user-only cleanup seams (also reachable through the UI route).
      cleanupPlan: async ({ projectRoot } = {}) => service.cleanupPlan({ projectRoot }),
      runCleanup: async ({ kind, confirmed, projectRoot } = {}) => service.runCleanup({ kind, confirmed, projectRoot }),
    }
    // B2: the native Teams guidance still names `subagent` / `subagent_fork`
    // for task owners, and managed mode hides both. `installManagedMode` above
    // registers the corrected policy as a same-name `team:policy` section on
    // each managed Agent's own scope, which replaces the native global section
    // instead of adding a second statement beside it. No global prompt section
    // is registered here.
    registered.push(ctx.effect(() => ctx.provide('subagentLite', userApi), 'subagent-lite:user-api'))
    registered.push(ctx.effect(() => ctx.provide('subagentLiteService', service), 'subagent-lite:service'))
    registered.push(ctx.effect(() => ctx.provide('subagentLiteEnforcement', enforcement), 'subagent-lite:enforcement'))
    // T08: exact Fetch routes for the global panel and the settings page. The
    // connection service is optional: without it Lite tools still run and no
    // UI API is exposed. Registered before the shutdown effect so a throw here
    // leaves the shutdown effect unregistered.
    if (typeof ctx.inject === 'function') {
      ctx.inject(['connection'], (scope) => {
        const ports = createUiHostPorts(scope, { service, hostPort, catalog })
        registerLiteUiRoutes(scope, { service, ports })
      })
    }
    // T09 shutdown: registered last, so cordis invokes it first on unload
    // (reverse registration order, concurrently). Its synchronous prefix sets
    // `accepting = false` before any other disposer body runs; storage close
    // and timer disposal above await the returned promise, so the durable
    // freeze/stop writes and recovery evidence land before the store is closed.
    // The native creation entry is restored only by removing registrations.
    // Registered only after all setup that can throw, and guarded by
    // `activated`, so partial-activation cleanup never runs the durable pass.
    registered.push(ctx.effect(() => () => {
      if (!activated) return undefined
      shutdownPromise = service.shutdown({ reason: 'disabled' })
      return shutdownPromise
    }, 'subagent-lite:shutdown'))
    activated = true
  } catch (error) {
    if (serviceForCleanup !== undefined) serviceForCleanup.dispose()
    for (const dispose of registered.reverse()) {
      try {
        await dispose()
      } catch {
        // Keep the original activation error.
      }
    }
    await storage.close().catch(() => {})
    throw error
  }
}
