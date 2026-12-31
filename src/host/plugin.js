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
import { createRoleEnforcement } from './enforcement.js'
import { createRoleFileSystem } from './roles-fs.js'
import { boundText } from '../shared/text.js'
import { openLiteStorage } from './storage.js'
import { createToolDefinitions } from './tools.js'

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
export function liteEnforcementOf(ctx) {
  return readService(ctx, 'subagentLiteEnforcement')
}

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

  return {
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
      let knownTools = []
      try {
        knownTools = (tools?.getAll?.() ?? []).map(definition => definition.name)
      } catch {
        knownTools = []
      }
      let knownSkills = []
      try {
        knownSkills = await listSkills(caller, signal, projectRoot)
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
      }
      let intent = null
      if (enforcement !== undefined) intent = enforcement.beginStart(caller.agent, intentBase)
      let activation
      try {
        activation = await subagents.startActivation({
          provider: request.provider,
          label: request.label,
          ...(request.name === undefined ? {} : { name: request.name }),
          prompt: request.prompt,
          parent: caller.agent,
          signal,
          delivery: request.delivery,
          ...(request.agentOptions === undefined ? {} : { agentOptions: request.agentOptions }),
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
      return {
        childId: activation.childId,
        name: activation.name,
        messageId: activation.messageId ?? null,
        result,
        dispose: activation.dispose,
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
    async taskFacts(caller, taskId) {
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
        return {
          available: true,
          enabled: true,
          task: {
            id: task.id,
            revision: task.revision,
            subject: task.subject,
            status: task.status,
            blockedBy: Array.isArray(task.blockedBy) ? [...task.blockedBy] : [],
            ownerId: task.ownerId ?? null,
            ownerName: task.ownerName ?? null,
            ready: task.ready === true,
          },
        }
      } catch (error) {
        if (errorCodeOf(error) === 'TEAM_TASK_NOT_FOUND') return { available: true, enabled: true, task: null }
        return { available: false, enabled: true, reason: errorCodeOf(error) ?? 'TASK_LOOKUP_FAILED', task: null }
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
 * Hide the native creation tools from every live and future agent by scoping a
 * deny restriction to each agent's tool layer and keeping the disposers so
 * plugin unload releases them (agent.ctx outlives this plugin).
 */
function installManagedMode(ctx, logger) {
  const masks = new Map()

  const attach = (agent) => {
    if (agent === undefined || agent === null || masks.has(agent)) return
    const scopedTools = agent.ctx?.tools
    if (scopedTools === undefined || typeof scopedTools.restrict !== 'function') return
    try {
      masks.set(agent, scopedTools.restrict({ deny: [...NATIVE_CREATE_TOOL_NAMES] }))
    } catch (error) {
      warn(logger, 'subagent-lite: could not hide the native creation tools from an agent', error)
    }
  }

  const detach = (agent) => {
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
  if (problems.length > 0) {
    warn(logger, `subagent-lite: managed mode is off because the host lacks critical capabilities: ${problems.join(', ')}. The native delegation entry is unchanged.`)
    return
  }

  let storage
  try {
    storage = await openLiteStorage(storageDomain)
  } catch (error) {
    warn(logger, `subagent-lite: managed mode is off because reliable storage could not be opened: ${describeError(error)}. The native delegation entry is unchanged.`)
    return
  }
  // The plugin may have been unloaded while storage was opening.
  if (ctx.fiber !== undefined && ctx.fiber !== null && ctx.fiber.uid === null) {
    await storage.close().catch(() => {})
    return
  }

  const registered = []
  let serviceForCleanup
  try {
    const roleFs = readService(ctx, 'liteRoleFs')
      ?? readService(ctx, 'roleFs')
      ?? createRoleFileSystem()
    const catalog = createRoleCatalog({ store: storage.port, rolesFs: roleFs, clock: { now: () => Date.now() } })
    const runtime = {}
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
      logger,
    })
    runtime.enforcement = enforcement
    const testClock = readService(ctx, 'liteClock')
    const testScheduler = readService(ctx, 'liteScheduler')
    const service = createLiteService({
      clock: testClock ?? { now: () => Date.now() },
      scheduler: testScheduler ?? createNodeScheduler(),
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
        enforcement.disposeAll()
      }
    }, 'subagent-lite:role-sessions'))
    registered.push(ctx.effect(() => {
      const offStart = ctx.on('subagent/start', (info) => { service.noteNativeStart(info) }, { global: true })
      const offEnd = ctx.on('subagent/end', (info) => { service.noteNativeEnd(info) }, { global: true })
      const offSession = ctx.on('session/event', (session, event) => { service.noteSessionEvent(session, event) }, { global: true })
      return () => {
        if (typeof offStart === 'function') offStart()
        if (typeof offEnd === 'function') offEnd()
        if (typeof offSession === 'function') offSession()
      }
    }, 'subagent-lite:native-evidence'))
    registered.push(installManagedMode(ctx, logger))
    registered.push(ctx.effect(() => () => storage.close(), 'subagent-lite:storage'))
    registered.push(ctx.effect(() => () => service.dispose(), 'subagent-lite:timers'))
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
    }
    registered.push(ctx.effect(() => ctx.provide('subagentLite', userApi), 'subagent-lite:user-api'))
    registered.push(ctx.effect(() => ctx.provide('subagentLiteService', service), 'subagent-lite:service'))
    registered.push(ctx.effect(() => ctx.provide('subagentLiteEnforcement', enforcement), 'subagent-lite:enforcement'))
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
