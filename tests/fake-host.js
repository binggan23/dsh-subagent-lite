// Shared fake DSH host for subagent-lite tests.
// Mirrors the host facts the plugin observes: tool registry with per-agent
// restrictions and monotonic guards, `ctx.subagents` activations with
// controllable results and capacity, a per-record storage domain with write
// failure injection, agent events, and root-agent follow-ups.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

export const NATIVE_TOOL_NAMES = [
  'subagent',
  'subagent_fork',
  'send_message',
  'list_agents',
  'wait_agent',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
]

/** Host business tools the fake offers for role whitelist tests. */
export const BUSINESS_TOOL_NAMES = ['read', 'write', 'grep', 'bash', 'web_search']

/** A native management tool that subagents must never reach. */
export const MANAGEMENT_TOOL_NAMES = ['interrupt_agent']

/**
 * The installed `@deepseek-ai/dsh-tool-agent-team` `TEAM_POLICY` text, verbatim
 * (lib/index.js, DSH 0.4.0-rc.2). The fake host registers it as the native
 * global `team:policy` section so layering tests run against the real text;
 * `tests/b2-team-policy.test.js` re-extracts it from the installed source and
 * fails when upstream drifts.
 */
export const NATIVE_TEAM_POLICY = `Agent Teams is available in this session.

The Team Lead and all teammates share the same working directory and filesystem. Edits are immediately visible to every member. Split write work into disjoint scopes, record expected write scopes on shared tasks, and use task dependencies when work must be ordered. Write-scope overlap is advisory, not a lock.

Use the names returned by subagent, subagent_fork, or list_agents as owner when assigning or filtering shared tasks. The root can reassign tasks to itself or any continuable descendant; other agents claim ready tasks themselves. Shared-task workflow is list, get, claim with the current revision, perform the work, then complete. Task readiness never starts an owner. The root agent must wait for required teammates before giving the final answer.

Task changes do not end wait_agent calls, add inbox messages, or start idle agents. Use send_message when another agent needs to act on a task.`

const NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u

function hostError(name, code, message, cause) {
  const error = new Error(message)
  error.name = name
  error.code = code
  if (cause !== undefined) error.cause = cause
  return error
}

function storageError(code, message) {
  return hostError('StorageError', code, message)
}

/** Whether a candidate host agent name is valid (same rule as the native host). */
export function isValidAgentName(value) {
  return typeof value === 'string' && NAME_PATTERN.test(value) && value !== 'lead'
}

function typeOfJson(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value
}

function validateJsonSchema(node, value, path) {
  if (node === undefined || node === null || typeof node !== 'object') return
  if (Array.isArray(node.oneOf)) {
    const matches = node.oneOf.some((branch) => {
      try {
        validateJsonSchema(branch, value, path)
        return true
      } catch {
        return false
      }
    })
    if (!matches) throw new Error(`${path} does not match any oneOf branch`)
  }
  if (node.type !== undefined) {
    const actual = typeOfJson(value)
    const ok = node.type === 'number' ? (actual === 'number' || actual === 'integer') : actual === node.type
    if (!ok) throw new Error(`${path} must be ${node.type}, got ${actual}`)
  }
  if (Array.isArray(node.enum) && !node.enum.includes(value)) {
    throw new Error(`${path} must be one of ${JSON.stringify(node.enum)}`)
  }
  if (Object.hasOwn(node, 'const') && value !== node.const) {
    throw new Error(`${path} must equal ${JSON.stringify(node.const)}`)
  }
  if (node.type === 'object' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(node.required)) {
      for (const key of node.required) {
        if (!Object.hasOwn(value, key)) throw new Error(`${path}.${key} is required`)
      }
    }
    const properties = node.properties ?? {}
    for (const [key, item] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        validateJsonSchema(properties[key], item, `${path}.${key}`)
      } else if (node.additionalProperties === false) {
        throw new Error(`${path}.${key} is not allowed`)
      }
    }
  }
  if (node.type === 'array' && Array.isArray(value) && node.items !== undefined) {
    value.forEach((item, index) => validateJsonSchema(node.items, item, `${path}[${index}]`))
  }
}

/**
 * Create one isolated fake host.
 * @param {object} [options] - feature switches: `tools`, `subagents`, `storage`,
 *   `provider`, `capacityLimit`, `nativeTools`, `roots`.
 * @returns the fake host; `fake.ctx` is the plugin context passed to `apply`.
 */
export function createFakeHost(options = {}) {
  const logs = []
  const listeners = new Map()
  const disposers = []
  const toolRegistry = new Map()
  /** Tools registered through the plugin-owned `ctx.tools` service (not host-native). */
  const pluginToolNames = new Set()
  const toolGuards = new Set()
  /** Agent-scoped guards (role hard constraints) and their lifetimes. */
  const agentGuards = new WeakMap()
  /** Disposers owned by an Agent's own fiber (survive plugin unload). */
  const agentScopeDisposers = new WeakMap()
  /** Agent-scoped listeners are owned by the Agent, not by the plugin. */
  const agentListeners = new WeakMap()
  const agentsById = new Map()
  const agentRoots = new Map()
  const childrenOf = new Map()
  const notifications = []
  const startCalls = []
  const messageCalls = []
  const startWriteSnapshots = []
  const activations = []
  const concludedTurns = []
  const interruptCalls = []
  const agentParents = new Map()
  const rootList = []
  const boards = new Map()
  const taskUpdates = []
  const taskUpdateRules = []
  const taskReadRules = []
  let pendingTaskUpdateHold = null
  let pendingBeforeTaskUpdate = null
  let pendingAfterTaskList = null
  const initialTasks = (options.tasks ?? [
    { id: 'task-1', revision: 1, subject: 'task-1', description: '', status: 'pending', blockedBy: [], writeScopes: [], ownerId: null },
  ]).map(task => ({
    id: task.id,
    revision: task.revision ?? 1,
    subject: task.subject ?? task.id,
    description: task.description ?? '',
    status: task.status ?? 'pending',
    blockedBy: [...(task.blockedBy ?? [])],
    writeScopes: [...(task.writeScopes ?? [])],
    ownerId: task.ownerId ?? null,
  }))
  const executedTools = []
  const sideEffects = { writes: 0, commands: 0, businessCalls: 0, skillCalls: 0 }
  const roleFiles = new Map()
  const roleReadHooks = []
  const skills = new Map()
  const models = new Map([
    ['fake-provider/fake-model', { provider: 'fake-provider', model: 'fake-model', reasoning: { efforts: ['low', 'medium', 'high'], default: 'medium' } }],
    ['fake-provider/fast-model', { provider: 'fake-provider', model: 'fast-model', reasoning: { efforts: ['low', 'medium', 'high'], default: 'low' } }],
    ['fake-provider/plain-model', { provider: 'fake-provider', model: 'plain-model' }],
    ['other-provider/other-model', { provider: 'other-provider', model: 'other-model', reasoning: { efforts: ['low', 'medium', 'high'], default: 'high' } }],
  ])
  let modelAllowlist = options.modelAllowlist
  let projectRoot = options.projectRoot ?? '/fake/project'
  const homeDir = options.homeDir ?? '/fake/home'
  const defaultModelSelection = options.modelSelection ?? {
    provider: 'fake-provider',
    model: 'fake-model',
    reasoningEffort: 'medium',
  }
  const signal = new AbortController().signal
  let callSeq = 0
  let toolCallSeq = 0
  let pauseSeq = 0
  let childSeq = 0
  let rootSeq = 0
  let pendingHold = null
  let pendingResultHold = null
  let pendingSendHold = null
  let pendingSendResultHold = null
  let pendingStartFailure = null
  let interruptFailure = null
  let sendFailure = null
  let notificationFailure = null
  let listDescendantsFailures = 0
  let listDescendantsFailure = null
  /** Native run ledger per child session (survives plugin restarts). */
  const runsByChild = new Map()
  /**
   * Agent-preset registry (fake). Definitions are registered by id; the
   * disposer unregisters. A session records the preset it was created under,
   * and a cold resume refuses a recorded preset that is no longer registered —
   * the fail-closed restore the real host performs (`retain` throws
   * `agent-preset/not-found`, `restoreTarget` wraps it as NOT_RESUMABLE).
   */
  const presetDefinitions = new Map()
  const presetRegistrations = []
  const sessionPresets = new Map()
  /** Preset each live Agent is composed under, keyed by the Agent's ctx. */
  const composedPresets = new WeakMap()
  const rootPreset = options.rootPreset === undefined ? null : options.rootPreset
  const rootPresetPlugins = options.rootPresetPlugins ?? [
    { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' },
  ]
  let disposed = false
  let sendSeq = 0
  const conversation = []
  const teamsEnabledByRoot = new Map()

  const hasSubagents = options.subagents !== false
  const hasStorage = options.storage !== false
  const hasTools = options.tools !== false
  let provider = options.provider === undefined
    ? {
        name: 'spawn',
        continuable: true,
        inheritsParentContext: false,
        capabilities: { agentOptions: true, agentPreset: true, depthLimit: true },
      }
    : options.provider
  let forkProvider = options.forkProvider === undefined
    ? {
        name: 'fork',
        continuable: true,
        inheritsParentContext: true,
        capabilities: { agentOptions: true, agentPreset: false, depthLimit: true },
      }
    : options.forkProvider
  const capacityLimit = options.capacityLimit ?? 8
  const hasTeams = options.teams === true
  const defaultTeamsEnabled = options.teamsEnabled !== false

  // ---- clock and scheduler (manual when requested by a test) -------------
  let manualNow = options.startTime ?? 1_000_000
  const manualTimers = new Map()
  let timerSeq = 0
  const manualClock = {
    now: () => manualNow,
    advance(ms) {
      manualNow += Math.max(0, ms)
      runDueTimers()
      return manualNow
    },
  }
  function runDueTimers() {
    for (let guard = 0; guard < 10000; guard++) {
      let next = null
      for (const [id, timer] of manualTimers.entries()) {
        if (timer.at <= manualNow && (next === null || timer.at < next.timer.at || (timer.at === next.timer.at && id < next.id))) {
          next = { id, timer }
        }
      }
      if (next === null) return
      manualTimers.delete(next.id)
      try {
        next.timer.fn()
      } catch (error) {
        logs.push({ level: 'error', message: 'manual timer callback failed', error })
      }
    }
  }
  const manualScheduler = {
    setTimeout(fn, ms) {
      const id = ++timerSeq
      manualTimers.set(id, { at: manualNow + Math.max(0, ms), fn })
      return () => manualTimers.delete(id)
    },
    pendingCount: () => manualTimers.size,
    runDue: runDueTimers,
  }
  const realScheduler = {
    setTimeout(fn, ms) {
      const handle = setTimeout(fn, ms)
      if (handle !== undefined && handle !== null && typeof handle.unref === 'function') handle.unref()
      return () => clearTimeout(handle)
    },
    pendingCount: () => 0,
  }
  const clock = options.manualTime === true ? manualClock : { now: () => Date.now(), advance() { return Date.now() } }
  const scheduler = options.manualTime === true ? manualScheduler : realScheduler

  const storageState = createFakeStorage(hasStorage ? options.storage : undefined)
  const { storage, storageDomain } = storageState

  // ---- event bus ---------------------------------------------------------
  function addListener(event, listener, scope, { ownedByAgent = false } = {}) {
    let set = listeners.get(event)
    if (set === undefined) {
      set = new Set()
      listeners.set(event, set)
    }
    const entry = { listener, scope }
    set.add(entry)
    const dispose = () => {
      set.delete(entry)
      if (set.size === 0) listeners.delete(event)
    }
    // An agent-scoped registration belongs to the Agent's fiber: plugin
    // unload (host.dispose) does not remove it; agent disposal does.
    if (ownedByAgent) {
      let owned = agentListeners.get(scope)
      if (owned === undefined) {
        owned = new Set()
        agentListeners.set(scope, owned)
      }
      owned.add(dispose)
    } else {
      disposers.push(dispose)
    }
    return dispose
  }

  function on(event, listener, _options) {
    return addListener(event, listener, undefined)
  }

  function dispatch(event, args, scopeId) {
    const set = listeners.get(event)
    if (set === undefined) return
    for (const entry of [...set]) {
      if (entry.scope !== undefined && entry.scope.id !== scopeId) continue
      try {
        entry.listener(...args)
      } catch (error) {
        logs.push({ level: 'error', message: `listener for ${event} failed`, error })
      }
    }
  }

  function emit(event, payload) {
    const scopeId = payload?.agent?.id ?? payload?.session?.id
    dispatch(event, [payload], scopeId)
    if (event === 'agent/disposed' && payload?.agent !== undefined) {
      const agent = payload.agent
      for (const [name, set] of [...listeners.entries()]) {
        for (const entry of [...set]) {
          if (entry.scope === agent) {
            set.delete(entry)
          }
        }
        if (set.size === 0) listeners.delete(name)
      }
      // The Agent's own fiber disposes: agent-scoped restrictions, guards,
      // effects and listeners go away with it.
      for (const dispose of [...(agentScopeDisposers.get(agent) ?? [])]) {
        try {
          dispose()
        } catch {
          // best effort, like the real fiber
        }
      }
      agentScopeDisposers.delete(agent)
      agentListeners.delete(agent)
      agent.restrictions.length = 0
      agentGuards.delete(agent)
    }
  }

  function runEffect(execute) {
    const result = execute()
    const owned = []
    if (typeof result === 'function') owned.push(result)
    else if (result !== undefined && result !== null && typeof result[Symbol.iterator] === 'function') {
      for (const item of result) if (typeof item === 'function') owned.push(item)
    }
    return async () => {
      for (const dispose of owned.reverse()) await dispose()
    }
  }

  function effect(execute, _label) {
    // A new registration means the plugin (or a reload of it) is loaded again:
    // the host is no longer entirely unloaded.
    disposed = false
    const dispose = runEffect(execute)
    disposers.push(dispose)
    return dispose
  }

  // ---- agents ------------------------------------------------------------
  /** The Agent's own prompt layer; created on demand, like a scope layer in the real registry. */
  function agentPromptLayerOf(agent) {
    let layer = agentPromptLayers.get(agent)
    if (layer === undefined) {
      layer = createPromptLayer()
      agentPromptLayers.set(agent, layer)
    }
    return layer
  }

  function agentCtx(agent) {
    const scoped = {
      restrict(filter) {
        if (filter === null || typeof filter !== 'object'
          || (!Array.isArray(filter.allow) && !Array.isArray(filter.deny))) {
          throw new TypeError('tools.restrict() requires allow or deny names')
        }
        if ((filter.allow ?? []).length === 0 && (filter.deny ?? []).length === 0) {
          throw new TypeError('tools.restrict() requires a non-empty filter')
        }
        const entry = {
          ...(filter.allow !== undefined ? { allow: [...filter.allow] } : {}),
          ...(filter.deny !== undefined ? { deny: [...filter.deny] } : {}),
        }
        agent.restrictions.push(entry)
        return () => {
          const index = agent.restrictions.indexOf(entry)
          if (index >= 0) agent.restrictions.splice(index, 1)
        }
      },
      get(name) {
        return visibleToolNames(agent).includes(name) ? toolRegistry.get(name) : undefined
      },
      getAll() {
        return visibleToolNames(agent).map(name => toolRegistry.get(name))
      },
      /** Agent-scoped monotonic guard: applies to this agent and its subtree. */
      guard(guard) {
        if (typeof guard !== 'function') throw new TypeError('fake-host: guard must be a function')
        let set = agentGuards.get(agent)
        if (set === undefined) {
          set = new Set()
          agentGuards.set(agent, set)
        }
        set.add(guard)
        return () => set.delete(guard)
      },
    }
    return {
      tools: scoped,
      // `agent.ctx.systemPrompt.section(...)` registers in THIS Agent's scope, so
      // a same-name section replaces the global one for this Agent only.
      systemPrompt: promptApi(agentPromptLayerOf(agent), agent),
      effect(execute, _label) {
        const dispose = runEffect(execute)
        let owned = agentScopeDisposers.get(agent)
        if (owned === undefined) {
          owned = new Set()
          agentScopeDisposers.set(agent, owned)
        }
        owned.add(dispose)
        return dispose
      },
      on(event, listener, _options) {
        return addListener(event, listener, agent, { ownedByAgent: true })
      },
      get: getService,
    }
  }

  function addAgent({ id, parent = null, memberName = null, cwd } = {}) {
    const agentId = id ?? randomUUID()
    if (agentsById.has(agentId)) throw new Error(`fake-host: duplicate agent id ${agentId}`)
    const agent = {
      id: agentId,
      memberName,
      status: 'idle',
      restrictions: [],
      followups: [],
      steers: [],
      injections: [],
      turn: 0,
      step: 0,
      seq: 0,
      events: [],
      modelSelection: { ...defaultModelSelection },
      session: {
        id: agentId,
        header: {
          id: agentId,
          cwd: cwd ?? projectRoot,
          ...(parent === null ? {} : { origin: 'subagent', parentSession: parent.id }),
        },
        events: [],
      },
      followup(message) {
        if (notificationFailure !== null) {
          const failure = notificationFailure
          notificationFailure = null
          throw failure
        }
        this.followups.push(message)
        notifications.push({ to: agentId, message })
      },
      steer(message) {
        this.steers.push(message)
      },
      inject(message) {
        this.injections.push(message)
      },
      ...(parent === null ? { conversation } : {}),
      cancel() {},
      whenIdle: async () => {},
    }
    agent.model = {
      current: () => agent.modelSelection,
      select: (next) => { agent.modelSelection = { ...next } },
    }
    agent.ctx = agentCtx(agent)
    agentsById.set(agentId, agent)
    if (options.workspaces !== false && workspaceList.length > 0) workspaceList[0].sessions.add(agentId)
    agentParents.set(agent, parent)
    agentRoots.set(agent, parent === null ? agent : rootOfAgent(parent))
    if (parent !== null) {
      let set = childrenOf.get(parent)
      if (set === undefined) {
        set = new Set()
        childrenOf.set(parent, set)
      }
      set.add(agent)
    }
    return agent
  }

  function rootOfAgent(agent) {
    const root = agentRoots.get(agent)
    // A live agent whose root is gone has no tree authority: the native services
    // throw UNAUTHORIZED, which is what makes an independently resumed or
    // orphaned child render no Teams text instead of failing assembly.
    if (root === undefined || !agentsById.has(root.id)) {
      throw hostError('SubagentError', 'UNAUTHORIZED', 'caller is not a live agent')
    }
    return root
  }

  function addRoot({ id, cwd, workspaceId } = {}) {
    const agent = addAgent({ id: id ?? `root-${++rootSeq}`, parent: null, cwd })
    if (workspaceId !== undefined && workspaceList.some(workspace => workspace.id === workspaceId)) {
      for (const workspace of workspaceList) workspace.sessions.delete(agent.id)
      workspaceList.find(workspace => workspace.id === workspaceId).sessions.add(agent.id)
    }
    rootList.push(agent)
    // The first root owns the configured board; other trees start empty.
    boards.set(agent.id, rootList.length === 1
      ? initialTasks.map(task => structuredClone(task))
      : [])
    emit('agent/created', { agent, source: 'startup' })
    return agent
  }

  function addSubagent({ parent, id, name } = {}) {
    if (parent === undefined) throw new Error('fake-host: addSubagent requires a parent')
    const agent = addAgent({ id, parent, memberName: name ?? `agent-${++childSeq}` })
    emit('agent/created', { agent, source: 'startup' })
    return agent
  }

  function visibleToolNames(agent) {
    const names = [...toolRegistry.keys()]
    let allowed = null
    const denied = new Set()
    for (const restriction of agent?.restrictions ?? []) {
      for (const name of restriction.deny ?? []) denied.add(name)
      if (restriction.allow !== undefined) {
        const current = allowed ?? new Set(names)
        allowed = new Set([...current].filter(name => restriction.allow.includes(name)))
      }
    }
    return names.filter(name => !denied.has(name) && (allowed === null || allowed.has(name)))
  }

  function checkGuards(name, agent, args) {
    const guards = [...toolGuards]
    for (let node = agent; node !== undefined && node !== null; node = agentParents.get(node)) {
      const scoped = agentGuards.get(node)
      if (scoped !== undefined) guards.push(...scoped)
    }
    for (const guard of guards) {
      let denial
      try {
        denial = guard({ name, agent, arguments: args })
      } catch (error) {
        logs.push({ level: 'error', message: 'guard threw', error })
        continue
      }
      if (denial === undefined || denial === null || denial === false) continue
      return typeof denial === 'string' ? { reason: denial } : denial
    }
    return undefined
  }

  async function runPreExecute(exec) {
    const set = listeners.get('tools/pre-execute')
    const entries = set === undefined
      ? []
      : [...set].filter(entry => entry.scope === undefined || entry.scope.id === exec.agent?.id)
    const run = async (index) => {
      if (index >= entries.length) return { kind: 'allow' }
      return entries[index].listener(exec, () => run(index + 1))
    }
    return run(0)
  }

  function preExecuteFailure(decision) {
    return hostError('Error', decision.info?.code ?? 'TOOL_DENIED', decision.reason || 'tool call denied by pre-execute policy')
  }

  async function callTool(name, args, agent, options = {}) {
    const definition = toolRegistry.get(name)
    if (definition === undefined) throw new Error(`fake-host: tool "${name}" is not registered`)
    const callSignal = options.signal ?? signal
    const exec = {
      name,
      agent,
      signal: callSignal,
      callId: `call-${++callSeq}`,
      rootCallId: `root-call-${callSeq}`,
      arguments: args,
      definition,
      deferContext() {},
      concludeTurn() {
        exec.concluded = true
        concludedTurns.push({ name, agentId: agent?.id ?? null, callId: exec.callId })
      },
    }
    if (agent !== undefined) {
      if (!visibleToolNames(agent).includes(name)) {
        throw hostError('Error', 'TOOL_UNAVAILABLE', `tool "${name}" is not available to agent ${agent.id}`)
      }
      const decision = await runPreExecute(exec)
      if (decision?.kind === 'deny' || decision?.kind === 'cancel') throw preExecuteFailure(decision)
      const denial = checkGuards(name, agent, args)
      if (denial !== undefined) {
        const error = hostError('Error', denial.info?.code ?? 'TOOL_GUARD_DENIED', denial.reason)
        throw error
      }
    }
    const value = await definition.execute(args, exec)
    try {
      validateJsonSchema(definition.output.schema, value, 'value')
    } catch (error) {
      throw new Error(`fake-host: tool "${name}" returned a value outside its output schema: ${error.message}`)
    }
    if (agent !== undefined) dispatch('tools/result', [exec, { ok: true }], agent.id)
    return value
  }

  function renderTool(name, args, value) {
    const definition = toolRegistry.get(name)
    if (definition === undefined) throw new Error(`fake-host: tool "${name}" is not registered`)
    return definition.output.render(args, value)
  }

  // ---- session events / model steps (for step budgets) -------------------
  function emitSessionEvent(agent, type, data) {
    const event = { type, data, seq: ++agent.seq, time: Date.now() }
    agent.events.push(event)
    agent.session.events.push(event)
    dispatch('session/event', [agent.session, event], agent.id)
    return event
  }

  function preStep(agent, { step = (agent.step ?? 0) + 1, turn = agent.turn ?? 1 } = {}) {
    const payload = {
      agent,
      messages: [],
      turn,
      step,
      signal,
      modelSelection: agent.model.current(),
    }
    const set = listeners.get('agent/pre-step')
    const entries = set === undefined
      ? []
      : [...set].filter(entry => entry.scope === undefined || entry.scope.id === agent.id)
    const run = async (index) => {
      if (index >= entries.length) return { kind: 'enter', messages: payload.messages }
      return entries[index].listener(payload, () => run(index + 1))
    }
    return run(0)
  }

  /**
   * Simulate one model step for an agent's activation: run the pre-step
   * waterfall, then record step/start, optional in-step attempts/tool calls,
   * and step/end. A rejected step records neither step/start nor step/end.
   */
  async function runModelStep(agent, { attempts = 0, toolCalls = 0 } = {}) {
    agent.turn = agent.turn ?? 1
    const step = (agent.step ?? 0) + 1
    const decision = await preStep(agent, { step })
    if (decision.kind === 'reject') return { entered: false, decision, step }
    agent.step = step
    emitSessionEvent(agent, 'step/start', { turn: agent.turn, step })
    for (let index = 0; index < attempts; index++) {
      emitSessionEvent(agent, 'assistant/attempt', { turn: agent.turn, step, stream: [] })
    }
    for (let index = 0; index < toolCalls; index++) {
      const callId = `step-tool-${step}-${index + 1}`
      emitSessionEvent(agent, 'tool/call', { turn: agent.turn, step, callId, name: 'read', arguments: '{}' })
      emitSessionEvent(agent, 'tool/result', { turn: agent.turn, step, message: { role: 'tool', callId } })
    }
    emitSessionEvent(agent, 'step/end', { turn: agent.turn, step })
    return { entered: true, decision, step }
  }

  /** Emit one Lead model step (step/start + step/end) on the tree root session. */
  function leadStep(agent = rootList[0]) {
    if (agent === undefined || agent === null) throw new Error('fake-host: no root agent for a Lead step')
    agent.turn = agent.turn ?? 1
    const step = (agent.step ?? 0) + 1
    agent.step = step
    emitSessionEvent(agent, 'step/start', { turn: agent.turn, step })
    emitSessionEvent(agent, 'step/end', { turn: agent.turn, step })
    return step
  }

  /** Dispatch a child tool call without a result yet (a long-running tool). */
  function startToolCall(agent, name, { callId = `tool-${agent.id}-${++toolCallSeq}`, step = agent.step ?? 1, turn = agent.turn ?? 1 } = {}) {
    emitSessionEvent(agent, 'tool/call', { turn, step, callId, name, arguments: '{}' })
    return { callId, name }
  }

  /** Deliver the result of a previously dispatched tool call. */
  function finishToolCall(agent, callId, { name } = {}) {
    emitSessionEvent(agent, 'tool/result', { turn: agent.turn ?? 1, step: agent.step ?? 1, message: { role: 'tool', callId, ...(name === undefined ? {} : { name }) } })
  }

  /** Emit a host `agent/paused` wait (approval or user answer) for an agent. */
  function pauseAgent(agent, id = `pause-${++pauseSeq}`) {
    emit('agent/paused', { agent, id })
    return id
  }

  /** Emit the paired `agent/resumed` for a pause. */
  function resumeAgent(agent, id) {
    emit('agent/resumed', { agent, id, cancelled: false })
  }

  function settleChild(child, result) {
    const id = typeof child === 'string' ? child : child.id
    const activation = [...activations].reverse().find(item => !item.settled && (item.child?.id === id || item.childId === id))
    if (activation === undefined) throw new Error('fake-host: no activation for child')
    activation.settle(result)
  }

  /**
   * Call a tool while skipping the visibility mask but still running the
   * monotonic guards — the case a nearer same-name registration would create.
   */
  async function callToolBypassingMask(name, args, agent) {
    const definition = toolRegistry.get(name)
    if (definition === undefined) throw new Error(`fake-host: tool "${name}" is not registered`)
    const exec = {
      name,
      agent,
      signal,
      callId: `call-${++callSeq}`,
      rootCallId: `root-call-${callSeq}`,
      arguments: args,
      definition,
      deferContext() {},
      concludeTurn() {
        exec.concluded = true
        concludedTurns.push({ name, agentId: agent?.id ?? null, callId: exec.callId })
      },
    }
    const decision = await runPreExecute(exec)
    if (decision?.kind === 'deny' || decision?.kind === 'cancel') throw preExecuteFailure(decision)
    const denial = checkGuards(name, agent, args)
    if (denial !== undefined) {
      throw hostError('Error', denial.info?.code ?? 'TOOL_GUARD_DENIED', denial.reason)
    }
    return definition.execute(args, exec)
  }

  // ---- tools service -----------------------------------------------------
  const tools = {
    register(definition) {
      if (definition === null || typeof definition !== 'object' || typeof definition.name !== 'string'
        || typeof definition.execute !== 'function') {
        throw new TypeError('fake-host: tool definition requires name and execute')
      }
      if (toolRegistry.has(definition.name)) {
        throw new Error(`tool "${definition.name}" is already registered in this scope`)
      }
      toolRegistry.set(definition.name, definition)
      pluginToolNames.add(definition.name)
      return () => {
        pluginToolNames.delete(definition.name)
        if (toolRegistry.get(definition.name) === definition) toolRegistry.delete(definition.name)
      }
    },
    guard(guard) {
      if (typeof guard !== 'function') throw new TypeError('fake-host: guard must be a function')
      toolGuards.add(guard)
      return () => toolGuards.delete(guard)
    },
    get(name) {
      return toolRegistry.get(name)
    },
    /**
     * Real-host semantics: business and native tools live on Agent/preset
     * scopes, so an unscoped read (the root registry) sees none of them. A
     * scoped read returns the Agent's currently visible tools.
     */
    getAll(scope) {
      if (scope === undefined || scope === null) return []
      const agent = agentsById.get(scope.id)
      if (agent === undefined) return []
      return visibleToolNames(agent).map(name => toolRegistry.get(name))
    },
    has(name) {
      return toolRegistry.has(name)
    },
    restrict() {
      throw new Error('tools.restrict() requires a scoped context (agent.ctx)')
    },
  }

  if (hasTools && options.nativeTools !== false) {
    for (const name of NATIVE_TOOL_NAMES) {
      toolRegistry.set(name, {
        name,
        description: `native ${name}`,
        parameters: { type: 'object' },
        output: {
          schema: { type: 'object' },
          render: () => [{ type: 'text', text: name }],
        },
        host: 'independent',
        async execute() {
          return { native: name }
        },
      })
    }
    for (const name of MANAGEMENT_TOOL_NAMES) {
      toolRegistry.set(name, {
        name,
        description: `native ${name}`,
        parameters: { type: 'object' },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: () => [{ type: 'text', text: name }],
        },
        host: 'independent',
        async execute() {
          return { native: name }
        },
      })
    }
    // Real native Team tools: CAS updates and reads through the caller's board.
    const namedTaskView = (view) => {
      const { ownerId, ownerName, ...rest } = view
      const owner = ownerId === undefined || ownerId === null
        ? undefined
        : ownerName ?? agentsById.get(ownerId)?.memberName ?? ownerId
      return owner === undefined ? rest : { ...rest, owner }
    }
    toolRegistry.set('team_task_update', {
      name: 'team_task_update',
      description: 'fake native team_task_update (compare-and-set)',
      parameters: { type: 'object', additionalProperties: true },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      host: 'independent',
      async execute(args, exec) {
        let owner
        if (args?.owner !== undefined) {
          const target = [...agentsById.values()].find(agent => agent.memberName === args.owner || agent.id === args.owner)
          if (target === undefined) throw hostError('TeamError', 'TEAM_MEMBER_NOT_FOUND', `agent "${args.owner}" is not a member`)
          owner = target.id
        }
        const task = await agentTeams.updateTask(exec?.agent, {
          taskId: args?.task_id,
          expectedRevision: args?.expected_revision,
          action: args?.action,
          ...(args?.subject === undefined ? {} : { subject: args.subject }),
          ...(args?.description === undefined ? {} : { description: args.description }),
          ...(args?.blocked_by === undefined ? {} : { blockedBy: args.blocked_by }),
          ...(args?.write_scopes === undefined ? {} : { writeScopes: args.write_scopes }),
          ...(owner === undefined ? {} : { owner }),
        })
        return namedTaskView(task)
      },
    })
    toolRegistry.set('team_task_get', {
      name: 'team_task_get',
      description: 'fake native team_task_get',
      parameters: { type: 'object', additionalProperties: true },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      host: 'independent',
      async execute(args, exec) {
        return namedTaskView(agentTeams.getTask(exec?.agent, args?.task_id))
      },
    })
    for (const name of BUSINESS_TOOL_NAMES) {
      toolRegistry.set(name, {
        name,
        description: `fake business tool ${name}`,
        parameters: { type: 'object', additionalProperties: true },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: () => [{ type: 'text', text: name }],
        },
        host: 'independent',
        async execute(args, exec) {
          executedTools.push({ name, agentId: exec?.agent?.id ?? null, args })
          sideEffects.businessCalls += 1
          if (name === 'write') sideEffects.writes += 1
          if (name === 'bash') sideEffects.commands += 1
          return { tool: name, ok: true }
        },
      })
    }
    toolRegistry.set('skill', {
      name: 'skill',
      description: 'Load the full instructions for a skill.',
      parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      output: {
        schema: {
          type: 'object',
          properties: { name: { type: 'string' }, content: { type: 'string' } },
          required: ['name', 'content'],
        },
        render: (_args, value) => [{ type: 'text', text: value.content }],
      },
      host: 'independent',
      async execute(args, exec) {
        const skill = skills.get(args?.name)
        if (skill === undefined) throw hostError('SkillError', 'SKILL_NOT_FOUND', `skill "${args?.name}" is unknown`)
        sideEffects.skillCalls += 1
        executedTools.push({ name: 'skill', agentId: exec?.agent?.id ?? null, args })
        return { name: skill.name, content: skill.content }
      },
    })
  }

  // ---- subagents service -------------------------------------------------
  function usedSegments(parent) {
    const set = new Set()
    for (const child of childrenOf.get(parent) ?? []) {
      const path = child.memberName ?? ''
      const segment = path.includes('/') ? path.slice(path.lastIndexOf('/') + 1) : path
      if (segment !== '') set.add(segment)
    }
    return set
  }

  function pathOf(parent) {
    if (parent.memberName === null || parent.memberName === undefined) return ''
    return parent.memberName
  }

  function providerOf(name) {
    if (provider !== null && provider !== undefined && provider.name === name) return provider
    if (forkProvider !== null && forkProvider !== undefined && forkProvider.name === name) return forkProvider
    return undefined
  }

  function publishActivation({ spec, parent, child, name, childId }) {
    const runId = `run-${activations.length + 1}`
    let resolveResult
    let rejectResult
    const result = new Promise((resolve, reject) => {
      resolveResult = resolve
      rejectResult = reject
    })
    const activation = {
      childId,
      name,
      messageId: `msg-${activations.length + 1}`,
      result,
      async dispose() {},
    }
    const record = {
      spec,
      activation,
      child,
      root: rootOfAgent(parent),
      runId,
      settled: false,
      settle(resultValue) {
        if (record.settled) return
        record.settled = true
        if (record.runEntry !== undefined) {
          record.runEntry.endedAt = clock.now()
          record.runEntry.stopReason = typeof resultValue?.stopReason === 'string' ? resultValue.stopReason : 'completed'
          record.runEntry.outputText = Array.isArray(resultValue?.output)
            ? resultValue.output.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
            : ''
          record.runEntry.active = false
        }
        if (child !== undefined && child !== null) child.status = 'idle'
        emit('subagent/end', {
          runId,
          id: childId,
          provider: spec.provider,
          parentSessionId: parent.id,
          local: true,
          stopReason: resultValue.stopReason,
          lastAssistantMessage: resultValue.output,
        })
        resolveResult(resultValue)
      },
      reject(error) {
        if (record.settled) return
        record.settled = true
        if (record.runEntry !== undefined) {
          record.runEntry.endedAt = clock.now()
          record.runEntry.stopReason = 'error'
          record.runEntry.active = false
        }
        if (child !== undefined && child !== null) child.status = 'idle'
        rejectResult(error)
      },
    }
    activations.push(record)
    if (child !== undefined && child !== null) child.status = 'running'
    let runs = runsByChild.get(childId)
    if (runs === undefined) {
      runs = []
      runsByChild.set(childId, runs)
    }
    const runEntry = {
      runId,
      startedAt: clock.now(),
      endedAt: null,
      stopReason: null,
      outputText: null,
      active: true,
    }
    runs.push(runEntry)
    record.runEntry = runEntry
    emit('subagent/start', {
      runId,
      provider: spec.provider,
      parentSessionId: parent.id,
      id: childId,
      local: true,
    })
    return activation
  }

  function runningForRoot(root) {
    return activations.filter(item => !item.settled && item.root === root).length
  }

  function inheritedHistoryOf(parent) {
    return (parent?.conversation ?? conversation).filter(entry => entry.open !== true).map(entry => entry.text)
  }

  async function startActivation(spec) {
    startCalls.push(spec)
    startWriteSnapshots.push(storage.writes.length)
    if (pendingHold !== null) {
      const hold = pendingHold
      pendingHold = null
      await hold.promise
    }
    if (pendingStartFailure !== null) {
      const failure = pendingStartFailure
      pendingStartFailure = null
      throw failure
    }
    const chosen = providerOf(spec.provider)
    if (chosen === undefined) {
      throw hostError('SubagentError', 'NO_PROVIDER', `unknown subagent provider ${spec.provider}`)
    }
    if (spec.agentOptions !== undefined && chosen.capabilities?.agentOptions !== true) {
      throw hostError('SubagentError', 'UNSUPPORTED_CAPABILITY', `provider "${spec.provider}" does not support child agentOptions`)
    }
    if (spec.delivery !== 'caller' && spec.delivery !== 'parent') {
      throw hostError('SubagentError', 'UNSUPPORTED_CAPABILITY', 'invalid delivery')
    }
    // The real manager writes the selected preset into the child session header
    // and appends `agent-preset/selected`; a provider without `agentPreset`
    // support rejects the request (Fork: `agentPreset:false`).
    if (spec.agentPreset !== undefined && chosen.capabilities?.agentPreset !== true) {
      throw hostError('SubagentError', 'UNSUPPORTED_CAPABILITY', `provider "${spec.provider}" does not support an agent preset`)
    }
    if (!Array.isArray(spec.prompt) || typeof spec.label !== 'string' || spec.label === '') {
      throw hostError('SubagentError', 'UNSUPPORTED_CAPABILITY', 'prompt and label are required')
    }
    const parent = spec.parent
    if (parent === undefined || agentsById.get(parent.id) !== parent) {
      throw hostError('SubagentError', 'UNAUTHORIZED', 'subagent creation requires the exact live parent agent')
    }
    if (spec.childId !== undefined) {
      // Reserved child id: the real host treats a supplied childId as a
      // reserved-id creation and rejects an existing/persisted child with
      // DUPLICATE_CHILD. Cold resume of an existing child is sendMessage.
      const existing = agentsById.get(spec.childId)
      if (existing !== undefined) {
        throw hostError('SubagentError', 'DUPLICATE_CHILD', `subagent "${spec.childId}" already exists`)
      }
    }
    const root = rootOfAgent(parent)
    const running = runningForRoot(root)
    if (running >= capacityLimit) {
      throw hostError('SubagentError', 'ACTIVATION_LIMIT_REACHED', `subagent limit reached (active child limit: ${capacityLimit})`)
    }
    const taken = usedSegments(parent)
    let name = spec.name
    if (name === undefined) {
      let ordinal = 1
      while (taken.has(`agent-${ordinal}`)) ordinal += 1
      name = `agent-${ordinal}`
    } else {
      if (!isValidAgentName(name)) {
        throw hostError('SubagentError', 'INVALID_AGENT_NAME', `agent name ${JSON.stringify(name)} is invalid`)
      }
      if (taken.has(name)) {
        throw hostError('SubagentError', 'DUPLICATE_AGENT_NAME', `agent name ${JSON.stringify(name)} is already used`)
      }
    }
    const childId = spec.childId ?? `child-${++childSeq}`
    if (spec.childId !== undefined) childSeq += 1
    const path = pathOf(parent) === '' ? name : `${pathOf(parent)}/${name}`
    const child = addAgent({ id: childId, parent, memberName: path })
    // The real manager persists the selected preset into the child session
    // header before announcing the child; restore reads it back by session id.
    if (spec.agentPreset !== undefined) {
      sessionPresets.set(childId, spec.agentPreset)
      composedPresets.set(child.ctx, spec.agentPreset)
      child.session.header.agentPreset = spec.agentPreset
    }
    emit('agent/created', { agent: child, source: 'startup' })
    spec.inheritedHistory = chosen.inheritsParentContext === true ? inheritedHistoryOf(parent) : []
    const activation = publishActivation({ spec, parent, child, name: path, childId })
    if (pendingResultHold !== null) {
      const hold = pendingResultHold
      pendingResultHold = null
      await hold.promise
    }
    return activation
  }

  const subagents = {
    getProvider(name) {
      return providerOf(name)
    },
    rootOf(agent) {
      return rootOfAgent(agent)
    },
    capacityOf(caller) {
      const root = rootOfAgent(caller)
      return { running: runningForRoot(root), limit: capacityLimit }
    },
    namesOf(agent) {
      const root = rootOfAgent(agent)
      if (agent === root) return { self: 'lead' }
      const parent = [...childrenOf.entries()].find(([, set]) => set.has(agent))?.[0]
      return { self: agent.memberName ?? agent.id, ...(parent === undefined ? {} : { parent: parent === root ? 'lead' : (parent.memberName ?? parent.id) }) }
    },
    resolveName: async (_caller, name) => name,
    /**
     * Real host semantics: messaging a live member steers its inbox; a cold
     * (inactive) child is restored as a new execution, which reserves capacity
     * and can reject ACTIVATION_LIMIT_REACHED. The returned MessageId means
     * inbox acceptance only; subagent/start and subagent/end report the run.
     */
    async sendMessage(sender, targetId, content, _options) {
      if (pendingSendHold !== null) {
        const hold = pendingSendHold
        pendingSendHold = null
        await hold.promise
      }
      const target = agentsById.get(targetId)
      if (target === undefined) throw hostError('SubagentError', 'UNAUTHORIZED', `no member ${targetId}`)
      if (sender.id === targetId) throw hostError('SubagentError', 'UNAUTHORIZED', 'sendMessage requires another agent in the subagent tree')
      const senderRoot = rootOfAgent(sender)
      const targetRoot = rootOfAgent(target)
      if (senderRoot !== targetRoot) throw hostError('SubagentError', 'UNAUTHORIZED', 'target belongs to another subagent tree')
      const messageId = `msg-send-${++sendSeq}`
      if (sendFailure !== null) {
        const failure = sendFailure
        sendFailure = null
        throw failure
      }
      const active = activations.find(item => !item.settled && item.child?.id === targetId)
      if (target === targetRoot || active !== undefined) {
        // Resident member or the root: ordinary steer into the live inbox.
        target.steers.push({ content })
        messageCalls.push({ senderId: sender.id, targetId, content, messageId, coldResume: false })
        if (pendingSendResultHold !== null) {
          const hold = pendingSendResultHold
          pendingSendResultHold = null
          await hold.promise
        }
        return messageId
      }
      // Cold resume of an existing child session.
      if (runningForRoot(targetRoot) >= capacityLimit) {
        throw hostError('SubagentError', 'ACTIVATION_LIMIT_REACHED', `subagent limit reached (active child limit: ${capacityLimit})`)
      }
      // FAIL CLOSED. The host restores a session under its recorded preset and
      // refuses when that definition is no longer registered: `retain` throws
      // `agent-preset/not-found` and `restoreTarget` wraps it as NOT_RESUMABLE.
      // Nothing is started; the child keeps its stored history but no grants.
      const recordedPreset = sessionPresets.get(targetId)
      if (recordedPreset !== undefined && recordedPreset !== null && !presetDefinitions.has(recordedPreset)) {
        throw hostError('SubagentError', 'NOT_RESUMABLE', `agent preset ${recordedPreset} is unavailable, so child session ${targetId} cannot be restored`)
      }
      const call = { senderId: sender.id, targetId, content, messageId, coldResume: true }
      const parent = agentParents.get(target)
      const previous = [...activations].reverse().find(item => item.child === target)
      const spec = {
        provider: previous?.spec?.provider ?? 'spawn',
        label: 'cold-resume',
        prompt: content,
        parent,
        delivery: 'caller',
        ...(recordedPreset === undefined || recordedPreset === null ? {} : { agentPreset: recordedPreset }),
        inheritedHistory: [],
      }
      emit('agent/created', { agent: target, source: 'resume' })
      publishActivation({
        spec,
        parent,
        child: target,
        name: target.memberName ?? target.id,
        childId: target.id,
      })
      target.steers.push({ content })
      messageCalls.push(call)
      if (pendingSendResultHold !== null) {
        const hold = pendingSendResultHold
        pendingSendResultHold = null
        await hold.promise
      }
      return messageId
    },
    interrupt(targetSessionId, authority) {
      interruptCalls.push({ targetSessionId, authority })
      if (interruptFailure !== null) {
        const failure = interruptFailure
        interruptFailure = null
        throw failure
      }
    },
    async listDescendants(rootSessionId) {
      if (listDescendantsFailures > 0) {
        listDescendantsFailures -= 1
        throw listDescendantsFailure ?? hostError('SubagentError', 'SUBAGENT_CONTROL_QUERY_UNAVAILABLE', 'native descendant catalog is unavailable')
      }
      // Durable descendant catalog: walk the recorded parent/child edges from
      // the requested root. Activity is derived from live unsettled runs.
      let root = agentsById.get(rootSessionId)
      if (root === undefined) root = rootList.find(candidate => candidate.id === rootSessionId)
      if (root === undefined || root === null) return []
      const rows = []
      const walk = (parent, depth, pathPrefix) => {
        for (const child of childrenOf.get(parent) ?? []) {
          const name = child.memberName ?? child.id
          const path = pathPrefix === '' ? name : `${pathPrefix}/${name}`
          const running = activations.some(item => !item.settled && item.child?.id === child.id)
          rows.push({
            id: child.id,
            parentId: parent.id,
            depth,
            path,
            kind: 'child',
            mode: 'continuable',
            hasChildren: (childrenOf.get(child)?.size ?? 0) > 0,
            activity: running ? 'running' : 'inactive',
          })
          walk(child, depth + 1, path)
        }
      }
      walk(root, 1, '')
      return rows
    },
    startActivation,
    /** Test hook: make the next sendMessage reject (cold resume failure). */
    failNextSend(error) {
      sendFailure = error instanceof Error ? error : hostError('SubagentError', 'HOST_ERROR', String(error))
    },
    async drainDescendants() {},
  }

  // ---- agent preset registry (fake) --------------------------------------
  /**
   * The real registry activates a definition eagerly and rejects a mount whose
   * rows leak or fail. This fake keeps the two contracts Lite depends on: a
   * registered definition is restorable, and an unregistered one is refused at
   * cold-resume time instead of reviving the session with wider grants.
   */
  const agentPresets = {
    /** Recorded preset id of a Session, or null (host `presetForSession`). */
    presetForSession(session) {
      const id = session?.id ?? session
      return sessionPresets.get(id) ?? null
    },
    /** Preset id a live Agent is composed under (host `composedPreset`). */
    composedPreset(ctx) {
      return composedPresets.get(ctx)
    },
    /** Register a definition; the disposer unregisters it (host `register`). */
    async register(definition) {
      if (definition === undefined || definition === null || typeof definition.id !== 'string' || definition.id === '') {
        throw hostError('RemoteError', 'agent-preset/invalid', 'a preset definition needs an id')
      }
      if (presetDefinitions.has(definition.id)) {
        throw hostError('RemoteError', 'agent-preset/duplicate', `agent preset ${definition.id} is already registered`)
      }
      const stored = {
        id: definition.id,
        name: definition.name,
        description: definition.description,
        plugins: (definition.plugins ?? []).map(row => structuredClone(row)),
      }
      presetDefinitions.set(definition.id, stored)
      presetRegistrations.push({ id: definition.id, at: presetRegistrations.length })
      let disposedDefinition = false
      return async () => {
        if (disposedDefinition) return
        disposedDefinition = true
        presetDefinitions.delete(definition.id)
      }
    },
    /** The definition of a registered preset, or undefined. */
    definitionOf(id) {
      return presetDefinitions.get(id)
    },
    /** Registered preset ids, in registration order. */
    registeredIds() {
      return [...presetDefinitions.keys()]
    },
    /** Register count for one id across the whole process (leak assertions). */
    registrationCount(id) {
      return presetRegistrations.filter(entry => entry.id === id).length
    },
  }

  /**
   * Profile configuration rows the way the installed web app declares presets:
   * one `@deepseek-ai/dsh-agent-preset` row per preset id, `config.plugins`
   * holding the child rows verbatim. `configEditor.configuration()` returns
   * `[{ entry, inherited, override, inserted }]`.
   */
  function presetRowsOf() {
    if (rootPreset === null) return []
    return [{
      entry: {
        options: {
          id: `preset-${rootPreset}`,
          name: '@deepseek-ai/dsh-agent-preset',
          // Declared rows keep their values as written (see the seeding above).
          config: { id: rootPreset, plugins: rootPresetPlugins },
        },
      },
      inherited: {},
      override: {},
      inserted: true,
    }]
  }

  const configEditor = options.configEditor === false
    ? undefined
    : {
        configuration() {
          return presetRowsOf()
        },
        entries() {
          return presetRowsOf().map(row => row.entry)
        },
      }

  // ---- agents service ----------------------------------------------------
  const agentsService = {
    get(id) {
      return agentsById.get(id)
    },
    list() {
      return [...agentsById.values()]
    },
  }

  // ---- Agent Teams board (fake native board) -----------------------------
  function defaultBoardRoot() {
    return rootList[0]
  }

  function taskBoardOf(root) {
    if (root === undefined || root === null) return []
    let board = boards.get(root.id)
    if (board === undefined) {
      board = []
      boards.set(root.id, board)
    }
    return board
  }

  function findTask(root, id) {
    return taskBoardOf(root).find(task => task.id === id)
  }

  function taskReady(root, task) {
    return task.status === 'pending' && (task.blockedBy ?? []).every(id => findTask(root, id)?.status === 'completed')
  }

  function taskView(root, task) {
    const owner = task.ownerId === null || task.ownerId === undefined ? undefined : agentsById.get(task.ownerId)
    return {
      id: task.id,
      revision: task.revision,
      subject: task.subject,
      description: task.description,
      status: task.status,
      blockedBy: [...(task.blockedBy ?? [])],
      writeScopes: [...(task.writeScopes ?? [])],
      ...(task.ownerId === null || task.ownerId === undefined ? {} : { ownerId: task.ownerId, ownerName: owner?.memberName ?? task.ownerId }),
      ready: taskReady(root, task),
      writeScopeWarnings: [],
    }
  }

  function emitTeamTask(root, task, action) {
    if (root !== undefined) emitSessionEvent(root, 'team/task', { taskId: task.id, revision: task.revision, action })
  }

  function bumpTask(root, task, patch, action) {
    if (patch.subject !== undefined) task.subject = patch.subject
    if (patch.description !== undefined) task.description = patch.description
    if (patch.status !== undefined) task.status = patch.status
    if (patch.blockedBy !== undefined) task.blockedBy = [...patch.blockedBy]
    if (patch.writeScopes !== undefined) task.writeScopes = [...patch.writeScopes]
    if (patch.ownerId !== undefined) task.ownerId = patch.ownerId
    task.revision += 1
    emitTeamTask(root, task, action ?? 'edit')
    return taskView(root, task)
  }

  function takeTaskUpdateRule(action) {
    for (const rule of taskUpdateRules) {
      if (rule.action !== undefined && rule.action !== action) continue
      rule.remaining -= 1
      if (rule.remaining <= 0) taskUpdateRules.splice(taskUpdateRules.indexOf(rule), 1)
      return rule
    }
    return undefined
  }

  function recordTaskUpdate(caller, request, ok, code) {
    taskUpdates.push({
      callerId: caller?.id ?? null,
      taskId: request?.taskId ?? null,
      action: request?.action ?? null,
      expectedRevision: request?.expectedRevision ?? null,
      ok,
      ...(code === undefined ? {} : { code }),
    })
  }

  function takeTaskReadRule() {
    const rule = taskReadRules[0]
    if (rule === undefined) return undefined
    rule.remaining -= 1
    if (rule.remaining <= 0) taskReadRules.shift()
    return rule
  }

  const agentTeams = {
    isEnabled(caller) {
      const root = rootOfAgent(caller)
      if (!teamsEnabledByRoot.has(root.id)) teamsEnabledByRoot.set(root.id, defaultTeamsEnabled)
      return teamsEnabledByRoot.get(root.id) === true
    },
    getTask(caller, id) {
      const root = rootOfAgent(caller)
      const readRule = takeTaskReadRule()
      if (readRule !== undefined) {
        const code = readRule.code ?? 'TEAM_STATE_CORRUPT'
        throw hostError('TeamError', code, `simulated team task read failure (${code})`)
      }
      const task = findTask(root, id)
      if (task === undefined) throw hostError('TeamError', 'TEAM_TASK_NOT_FOUND', `team task ${id} not found`)
      return taskView(root, task)
    },
    listTasks(caller) {
      const root = rootOfAgent(caller)
      const views = taskBoardOf(root).filter(task => task.status !== 'deleted').map(task => taskView(root, task))
      if (pendingAfterTaskList !== null) {
        const hook = pendingAfterTaskList
        pendingAfterTaskList = null
        try {
          hook({ caller, rootId: root.id })
        } catch (error) {
          logs.push({ level: 'error', message: 'afterNextTaskList hook failed', error })
        }
      }
      return views
    },
    async createTask(caller, request) {
      const root = rootOfAgent(caller)
      const board = taskBoardOf(root)
      const numeric = board.map(task => Number(String(task.id).replace(/^task-/, '')) || 0)
      const id = request?.id ?? `task-${Math.max(0, ...numeric) + 1}`
      if (findTask(root, id) !== undefined) throw hostError('TeamError', 'TEAM_INVALID_ARGUMENT', `task ${id} already exists`)
      const task = {
        id,
        revision: 1,
        subject: request?.subject ?? id,
        description: request?.description ?? '',
        status: 'pending',
        blockedBy: [...(request?.blockedBy ?? [])],
        writeScopes: [...(request?.writeScopes ?? [])],
        ownerId: null,
      }
      board.push(task)
      emitTeamTask(root, task, 'create')
      return taskView(root, task)
    },
    async updateTask(caller, request) {
      const root = rootOfAgent(caller)
      if (pendingTaskUpdateHold !== null) {
        const hold = pendingTaskUpdateHold
        pendingTaskUpdateHold = null
        await hold.promise
      }
      if (pendingBeforeTaskUpdate !== null) {
        const hook = pendingBeforeTaskUpdate
        pendingBeforeTaskUpdate = null
        await hook({ caller, request })
      }
      const board = taskBoardOf(root)
      const task = findTask(root, request?.taskId)
      const fail = (code, message) => {
        recordTaskUpdate(caller, request, false, code)
        return hostError('TeamError', code, message)
      }
      if (task === undefined) throw fail('TEAM_TASK_NOT_FOUND', `team task ${request?.taskId} not found`)
      if (task.revision !== request?.expectedRevision) {
        throw fail('TEAM_TASK_STALE_REVISION', `stale revision for ${task.id}: expected ${request?.expectedRevision}, current is ${task.revision}`)
      }
      if (task.status === 'deleted') throw fail('TEAM_TASK_DELETED', `task ${task.id} is deleted`)
      const lead = caller === root
      const owner = task.ownerId === caller.id
      const authorizeOwner = () => {
        if (!lead && !owner) throw fail('TEAM_TASK_UNAUTHORIZED', 'team task update requires the Lead or the current owner')
      }
      const action = request.action
      let patch
      let resultAction = action
      if (action === 'claim') {
        if (task.ownerId !== null && task.ownerId !== undefined && task.ownerId !== caller.id) {
          throw fail('TEAM_TASK_ALREADY_CLAIMED', `team task ${task.id} is owned by another member`)
        }
        if (task.status !== 'pending' || !taskReady(root, task)) {
          throw fail('TEAM_TASK_BLOCKED', `team task ${task.id} is not claimable (${task.status})`)
        }
        patch = { status: 'in_progress', ownerId: caller.id }
      } else if (action === 'release') {
        authorizeOwner()
        if (task.status !== 'in_progress') throw fail('TEAM_TASK_INVALID_TRANSITION', 'only an in-progress task can be released')
        patch = { status: 'pending', ownerId: null }
      } else if (action === 'complete') {
        authorizeOwner()
        if (task.status !== 'in_progress') throw fail('TEAM_TASK_INVALID_TRANSITION', 'complete requires in_progress')
        patch = { status: 'completed' }
      } else if (action === 'reopen') {
        authorizeOwner()
        if (task.status !== 'completed') throw fail('TEAM_TASK_INVALID_TRANSITION', 'reopen requires completed')
        patch = { status: 'pending', ownerId: null }
      } else if (action === 'edit') {
        authorizeOwner()
        if (request.subject === undefined && request.description === undefined && request.writeScopes === undefined) {
          throw fail('TEAM_INVALID_ARGUMENT', 'task edit requires subject, description, or write_scopes')
        }
        patch = {
          ...(request.subject === undefined ? {} : { subject: request.subject }),
          ...(request.description === undefined ? {} : { description: request.description }),
          ...(request.writeScopes === undefined ? {} : { writeScopes: request.writeScopes }),
        }
      } else if (action === 'set_dependencies') {
        authorizeOwner()
        if (!Array.isArray(request.blockedBy)) throw fail('TEAM_INVALID_ARGUMENT', 'set_dependencies requires blocked_by')
        for (const blocker of request.blockedBy) {
          if (blocker === task.id) throw fail('TEAM_TASK_DEPENDENCY_CYCLE', 'a team task cannot block itself')
          if (findTask(root, blocker) === undefined) throw fail('TEAM_TASK_NOT_FOUND', `blocker task ${blocker} not found`)
        }
        const seen = new Set()
        if (request.blockedBy.some(id => (seen.has(id) ? true : (seen.add(id), false)))) {
          throw fail('TEAM_INVALID_ARGUMENT', 'duplicate blocker')
        }
        patch = { blockedBy: [...request.blockedBy] }
      } else if (action === 'reassign') {
        if (!lead) throw fail('TEAM_LEAD_REQUIRED', 'reassign requires the Lead')
        if (task.status !== 'pending' && task.status !== 'in_progress') {
          throw fail('TEAM_TASK_INVALID_TRANSITION', 'only a pending or in-progress task can be reassigned')
        }
        if (request.owner === undefined) {
          patch = { status: 'pending', ownerId: null }
        } else {
          if (!taskReady(root, task)) throw fail('TEAM_TASK_BLOCKED', `team task ${task.id} is blocked`)
          const target = agentsById.get(request.owner)
          if (target === undefined) throw fail('TEAM_MEMBER_NOT_FOUND', `agent ${request.owner} is not a member`)
          let targetRoot
          try {
            targetRoot = rootOfAgent(target)
          } catch {
            throw fail('TEAM_MEMBER_NOT_FOUND', `agent ${request.owner} is not a member`)
          }
          if (targetRoot !== root) throw fail('TEAM_MEMBER_NOT_FOUND', `agent ${request.owner} is not a descendant of this board root`)
          patch = { status: 'in_progress', ownerId: target.id }
        }
      } else if (action === 'delete') {
        authorizeOwner()
        if (board.some(other => other.id !== task.id && other.status !== 'deleted' && (other.blockedBy ?? []).includes(task.id))) {
          throw fail('TEAM_TASK_HAS_DEPENDENTS', 'another task depends on this one')
        }
        patch = { status: 'deleted' }
      } else {
        throw fail('TEAM_INVALID_ARGUMENT', `unknown team action ${action}`)
      }
      const rule = takeTaskUpdateRule(action)
      if (rule !== undefined && rule.mode === 'error') {
        const code = rule.code ?? 'TEAM_TASK_PERSISTENCE_UNCONFIRMED'
        recordTaskUpdate(caller, request, false, code)
        throw hostError('TeamError', code, `simulated task write rejection (${code})`)
      }
      const view = bumpTask(root, task, patch, resultAction)
      if (rule !== undefined && rule.mode === 'unknown') {
        recordTaskUpdate(caller, request, false, 'TEAM_TASK_PERSISTENCE_UNCONFIRMED')
        throw hostError('TeamError', 'TEAM_TASK_PERSISTENCE_UNCONFIRMED', `task "${task.id}" revision ${task.revision} is visible, but persistence was not confirmed; read the task before retrying`)
      }
      recordTaskUpdate(caller, request, true)
      return view
    },
  }

  // ---- working directory / skills / llm / role files --------------------
  const workingDirectory = {
    async ensure(_agent, _signal) {
      return projectRoot
    },
    get(session) {
      return session?.header?.cwd ?? projectRoot
    },
    host(_session) {
      return undefined
    },
  }

  function normalizeSkill(input) {
    const name = input.name
    if (typeof name !== 'string' || name === '') throw new Error('fake-host: skill requires a name')
    return {
      name,
      description: input.description ?? `skill ${name}`,
      content: input.content ?? `# ${name}\n\nFake skill content for ${name}.`,
      provider: input.provider ?? 'fake-skills',
      source: input.source ?? 'user-dsh',
      invocation: {
        modelInvocable: input.invocation?.modelInvocable !== false,
        userInvocable: input.invocation?.userInvocable !== false,
      },
      ...(input.resourceBase === undefined ? {} : { resourceBase: input.resourceBase }),
    }
  }

  function setSkills(list) {
    skills.clear()
    for (const item of list) {
      const skill = normalizeSkill(item)
      skills.set(skill.name, skill)
    }
  }

  const skillService = {
    async list(_options) {
      return [...skills.values()].map(skill => ({
        name: skill.name,
        description: skill.description,
        invocation: { ...skill.invocation },
        source: skill.source,
        provider: skill.provider,
        ...(skill.resourceBase === undefined ? {} : { resourceBase: skill.resourceBase }),
      }))
    },
    async get(name, _options) {
      const skill = skills.get(name)
      return skill === undefined ? undefined : {
        ...skill,
        invocation: { ...skill.invocation },
        ...(skill.resourceBase === undefined ? {} : { resourceBase: { ...skill.resourceBase } }),
      }
    },
    async snapshot(_options) {
      return { skills: await skillService.list(), complete: true }
    },
  }

  const llm = {
    async resolveCallConfig(config) {
      const info = models.get(`${config.provider}/${config.model}`)
      if (info === undefined) {
        throw hostError('LlmError', 'UNKNOWN_MODEL', `unknown model ${config.provider}/${config.model}`)
      }
      if (config.reasoningEffort !== undefined) {
        const efforts = info.reasoning?.efforts ?? []
        if (!efforts.includes(config.reasoningEffort)) {
          throw hostError('LlmError', 'UNSUPPORTED_REASONING_EFFORT', `model ${info.provider}/${info.model} does not support reasoning effort ${config.reasoningEffort}`)
        }
        return { ...config }
      }
      if (info.reasoning?.default !== undefined) return { ...config, reasoningEffort: info.reasoning.default }
      return { ...config }
    },
    async isModelInCatalog(provider, model) {
      return models.has(`${provider}/${model}`)
    },
    listProviders() {
      return [...new Set([...models.values()].map(item => item.provider))].map(id => ({ id }))
    },
    async listModels(provider) {
      return [...models.values()].filter(item => item.provider === provider).map(item => ({ id: item.model }))
    },
  }

  const subagentModelSelection = {
    allowedRoutes() {
      return modelAllowlist === undefined ? undefined : modelAllowlist.map(route => ({ ...route }))
    },
    defaultRoute() {
      return undefined
    },
  }

  function roleDirOf(source, root = projectRoot) {
    return source === 'project'
      ? join(root, '.dsh', 'agents_lite')
      : join(homeDir, '.dsh', 'agents_lite')
  }

  const liteRoleFs = {
    homeDir: () => homeDir,
    readDir(dir) {
      const entries = [...(roleFiles.get(dir) ?? new Map())]
        .map(([fileName, text]) => ({ fileName, text }))
        .sort((a, b) => a.fileName.localeCompare(b.fileName))
      for (const hook of [...roleReadHooks]) {
        try {
          hook(dir, entries)
        } catch (error) {
          logs.push({ level: 'error', message: 'role read hook failed', error })
        }
      }
      return entries
    },
  }

  // ---- T08: exact Fetch routes (owner-only in the real host) --------------
  const fetchRoutes = new Map()
  const connection = {
    fetch: {
      register(route) {
        if (route === null || typeof route !== 'object' || typeof route.path !== 'string') {
          throw new Error('fake-host: fetch route requires a path')
        }
        if (fetchRoutes.has(route.path)) throw new Error(`fake-host: duplicate fetch route ${route.path}`)
        fetchRoutes.set(route.path, route)
        const dispose = () => {
          if (fetchRoutes.get(route.path) === route) fetchRoutes.delete(route.path)
        }
        disposers.push(dispose)
        return dispose
      },
    },
  }

  function routeRequest(method, target, body, options = {}) {
    const url = new URL(target, 'http://127.0.0.1')
    const route = fetchRoutes.get(url.pathname)
    if (route === undefined) return Promise.resolve({ status: 404, body: { error: { code: 'ROUTE_NOT_FOUND', message: `no route ${url.pathname}` } } })
    if (!route.methods.includes(method)) return Promise.resolve({ status: 405, body: { error: { code: 'METHOD_NOT_ALLOWED', message: `${method} not allowed` } } })
    const init = { method, headers: { ...(options.headers ?? {}) } }
    if (body !== undefined) {
      init.headers = { 'content-type': 'application/json', ...init.headers }
      init.body = typeof body === 'string' ? body : JSON.stringify(body)
    }
    const request = new Request(url, init)
    return Promise.resolve(route.fetch(request)).then(async (response) => {
      const text = await response.text()
      let parsed = null
      try {
        parsed = text === '' ? null : JSON.parse(text)
      } catch {
        parsed = { raw: text }
      }
      return { status: response.status, headers: Object.fromEntries(response.headers.entries()), body: parsed }
    })
  }

  // ---- T08: native workspace registry + session titles --------------------
  const workspaceArchived = new Set()
  const sessionTitles = new Map()
  const workspaceList = (
    Array.isArray(options.workspaces)
      ? options.workspaces.map(item => ({ ...item, sessions: new Set(item.sessions ?? []) }))
      : [{ id: 'ws-1', title: 'Fake Project', defaultEnvironmentId: 'env-1', sessions: new Set() }]
  )
  function workspacePathOf(workspace) {
    return typeof workspace.path === 'string' ? workspace.path : projectRoot
  }
  const workspaceRegistry = {
    get archivedSessionIds() {
      return [...workspaceArchived]
    },
    list() {
      return workspaceList.map(workspace => ({
        id: workspace.id,
        title: workspace.title,
        defaultEnvironmentId: workspace.defaultEnvironmentId,
        sessionIds: [...workspace.sessions],
        getSessionHeaders() {
          return [...workspace.sessions]
            .map(id => agentsById.get(id)?.session.header)
            .filter(header => header !== undefined)
        },
      }))
    },
    resolveBySession(sessionId) {
      for (const workspace of workspaceList) {
        if (workspace.sessions.has(sessionId)) {
          return {
            id: workspace.id,
            title: workspace.title,
            defaultEnvironmentId: workspace.defaultEnvironmentId,
            sessionIds: [...workspace.sessions],
          }
        }
      }
      return undefined
    },
    environments: {
      mainDirectory(environmentId) {
        const owner = workspaceList.find(workspace => workspace.defaultEnvironmentId === environmentId)
        return owner === undefined ? projectRoot : workspacePathOf(owner)
      },
    },
  }
  const sessionQuery = {
    async readTitleSnapshots(ids) {
      return [...ids].map((sessionId) => {
        const title = sessionTitles.get(sessionId)
        return {
          sessionId,
          status: 'fulfilled',
          value: {
            session: agentsById.get(sessionId)?.session.header ?? { id: sessionId },
            ...(title === undefined ? {} : { title: { title, eventSeq: 1, updatedAt: 1, messageSeqs: [], source: 'user' } }),
          },
        }
      })
    },
  }

  // ---- system prompt ------------------------------------------------------
  //
  // Mirrors `@deepseek-ai/dsh-system-prompt` closely enough to test layered
  // precedence: one global layer plus one layer per Agent scope
  // (`agent.ctx.systemPrompt`, like the real `createScope(loopCtx, this)`), and
  // assembly takes the global layer first, then the Agent's own layer, so a
  // same-name registration in the Agent scope REPLACES the global one. Real
  // Agent scopes are not parent-linked, so a child needs its own registration
  // and does not inherit its parent's prompt layer.
  //
  // Host-native registrations (the native Agent Teams plugin) live in their own
  // map: they belong to another plugin, so a Lite unload or crash never removes
  // them — exactly what a separately loaded native bundle does.
  /** Section registrations of one prompt layer: name -> registration[] (same-name entries accumulate). */
  function createPromptLayer() {
    return { sections: new Map(), contexts: new Map() }
  }
  const globalPromptLayer = createPromptLayer()
  const agentPromptLayers = new WeakMap()
  const nativePromptLayer = createPromptLayer()
  const sectionOrders = { HARNESS_IDENTITY: -1000, DEPLOYMENT_PERSONA_PREFIX: 0, BEHAVIOR_PROGRESS_UPDATES: 100, PLAN_POLICY: 500, TEAM_POLICY: 600, TOOL_SUBAGENT: 2800, DELIVERABLE_FILE_REFERENCES: 9000, HARNESS_SOURCE: 10000, DEPLOYMENT_PERSONA_SUFFIX: 10200 }
  const contextOrders = { WORKING_DIRECTORY: 100, SANDBOX_POLICY: 110, APPROVAL_POLICY: 115, SUBAGENT_DELEGATION: 120, HARNESS_SOURCE: 200 }

  /** Register one section in a layer; the returned disposer removes exactly that registration. */
  function addPromptSection(layer, section, { agent } = {}) {
    if (section === null || typeof section !== 'object' || typeof section.name !== 'string') {
      throw new TypeError('fake-host: systemPrompt.section requires a named section')
    }
    let registrations = layer.sections.get(section.name)
    if (registrations === undefined) {
      registrations = []
      layer.sections.set(section.name, registrations)
    }
    // Same-name sections accumulate without throwing, like the real registry:
    // assembly resolves one effective definition per layer.
    registrations.push(section)
    const dispose = () => {
      const index = registrations.indexOf(section)
      if (index >= 0) registrations.splice(index, 1)
      if (registrations.length === 0) layer.sections.delete(section.name)
    }
    // An Agent-scoped registration is owned by that Agent's fiber.
    if (agent !== undefined) {
      let owned = agentScopeDisposers.get(agent)
      if (owned === undefined) {
        owned = new Set()
        agentScopeDisposers.set(agent, owned)
      }
      owned.add(dispose)
    }
    return dispose
  }

  /** One prompt API surface bound to a layer (the plugin's own, or one Agent's). */
  function promptApi(layer, agent) {
    return {
      section(section) {
        return addPromptSection(layer, section, { agent })
      },
      context(context) {
        if (context === null || typeof context !== 'object' || typeof context.name !== 'string') {
          throw new TypeError('fake-host: systemPrompt.context requires a named context')
        }
        if (layer.contexts.has(context.name)) throw new Error(`fake-host: duplicate prompt context ${context.name}`)
        layer.contexts.set(context.name, context)
        return () => {
          if (layer.contexts.get(context.name) === context) layer.contexts.delete(context.name)
        }
      },
      getSectionOrder(name) {
        if (sectionOrders[name] === undefined) throw new Error(`fake-host: unknown prompt section order ${name}`)
        return sectionOrders[name]
      },
      getContextOrder(name) {
        if (contextOrders[name] === undefined) throw new Error(`fake-host: unknown prompt context order ${name}`)
        return contextOrders[name]
      },
    }
  }

  const systemPrompt = {
    ...promptApi(globalPromptLayer),
    sections() {
      // Section registrations the plugin holds in its OWN (global) layer. Agent
      // scope layers belong to the Agent's fiber — like agent-scoped tool
      // restrictions and guards, they outlive a plugin unload or crash — so they
      // are read through `agentScopedSections()` instead.
      return [...globalPromptLayer.sections].flatMap(([name, registrations]) => registrations.map(section => ({ ...section, name })))
    },
    /** Same-name registrations this Agent's own scope layer holds (duplicates accumulate). */
    agentScopedSections(agent) {
      const layer = agent === undefined || agent === null ? undefined : agentPromptLayers.get(agent)
      if (layer === undefined) return []
      return [...layer.sections].flatMap(([name, registrations]) => registrations.map(section => ({ ...section, name })))
    },
    contexts() {
      return [...globalPromptLayer.contexts.values()]
    },
  }

  /** The next native plugins this fake stands in for: the Agent Teams policy section. */
  function registerNativePromptSections() {
    if (!hasTeams) return
    addPromptSection(nativePromptLayer, {
      name: 'team:policy',
      retirement: 'The shared task board is no longer available. Its instructions no longer apply.',
      order: sectionOrders.TEAM_POLICY,
      // The native plugin reads the mode through the root of each Agent; an
      // Agent whose root is gone throws UNAUTHORIZED and renders nothing.
      text: ({ agent }) => {
        if (agent === undefined) return ''
        try {
          return agentTeams.isEnabled(agent) === true ? NATIVE_TEAM_POLICY : ''
        } catch {
          return ''
        }
      },
    })
  }

  /** Effective definition per name for one Agent: global layer, then the Agent's own layer. */
  function effectivePromptSections(agent) {
    const effective = new Map()
    const layers = [nativePromptLayer, globalPromptLayer]
    const agentLayer = agent === undefined ? undefined : agentPromptLayers.get(agent)
    if (agentLayer !== undefined) layers.push(agentLayer)
    for (const layer of layers) {
      for (const [name, registrations] of layer.sections) {
        if (registrations.length > 0) effective.set(name, registrations[registrations.length - 1])
      }
    }
    return effective
  }

  /** Assemble the section texts visible to one agent, in order (blank texts dropped). */
  function assembleSystemPrompt(agent) {
    const rendered = []
    const sections = [...effectivePromptSections(agent).values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    for (const section of sections) {
      let text
      try {
        text = typeof section.text === 'function' ? section.text({ agent }) : section.text
      } catch (error) {
        logs.push({ level: 'error', message: `prompt section ${section.name} failed`, error })
        continue
      }
      if (typeof text === 'string' && text !== '') rendered.push({ name: section.name, order: section.order, text })
    }
    return rendered
  }

  // ---- ctx ---------------------------------------------------------------
  const services = {
    ...(hasTools ? { tools } : {}),
    ...(hasSubagents ? { subagents } : {}),
    ...(hasStorage ? { storageDomain } : {}),
    ...(hasTeams ? { agentTeams } : {}),
    ...(options.connection === false ? {} : { connection }),
    ...(options.workspaces === false ? {} : { workspaceRegistry }),
    sessionQuery,
    agents: agentsService,
    workingDirectory,
    skills: skillService,
    llm,
    subagentModelSelection,
    liteRoleFs,
    liteClock: clock,
    liteScheduler: scheduler,
    systemPrompt,
    ...(options.optionalCapabilities === undefined ? {} : { liteOptionalCapabilities: { ...options.optionalCapabilities } }),
    liteSessionFacts: {
      sessionFacts(id) {
        const runs = runsByChild.get(id) ?? []
        const active = [...runs].reverse().find(run => run.active === true)
        const last = runs.length === 0 ? undefined : runs[runs.length - 1]
        const agent = agentsById.get(id)
        return {
          available: true,
          exists: agent !== undefined || runs.length > 0 || [...childrenOf.values()].some(set => [...set].some(child => child.id === id)),
          live: agent !== undefined,
          status: agent?.status === 'running' ? 'running' : 'idle',
          lastRunId: last?.runId ?? null,
          activeRunId: active?.runId ?? null,
          lastStopReason: last !== undefined && last.active !== true ? (last.stopReason ?? null) : null,
          lastOutputText: last !== undefined && last.active !== true ? (last.outputText ?? null) : null,
          runs: runs.length,
        }
      },
    },
    ...(configEditor === undefined ? {} : { configEditor }),
    ...(options.agentPresets === false ? {} : { agentPresets }),
  }

  const baseServiceNames = new Set(Object.keys(services))

  function getService(name) {
    return services[name]
  }

  const ctx = {
    ...services,
    logger: {
      warn: (...args) => logs.push({ level: 'warn', args }),
      error: (...args) => logs.push({ level: 'error', args }),
      info: (...args) => logs.push({ level: 'info', args }),
      debug: (...args) => logs.push({ level: 'debug', args }),
    },
    fiber: { uid: 1 },
    on,
    effect,
    get: getService,
    provide(name, value) {
      services[name] = value
      ctx[name] = value
      return () => {
        if (services[name] === value) delete services[name]
        if (ctx[name] === value) delete ctx[name]
      }
    },
    inject(names, callback) {
      const required = Array.isArray(names) ? names : [names]
      const usable = required.every(name => services[name] !== undefined || ctx[name] !== undefined)
      if (typeof callback === 'function' && usable) {
        const result = callback(ctx)
        if (typeof result === 'function') disposers.push(result)
      }
      return () => {}
    },
  }

  const host = {
    ctx,
    tools,
    subagents,
    agents: agentsService,
    storage,
    storageDomain,
    logs,
    signal,
    notifications,
    startCalls,
    messageCalls,
    startWriteSnapshots,
    activations,
    concludedTurns,
    interruptCalls,
    taskUpdates,
    get tasks() {
      return taskBoardOf(defaultBoardRoot())
    },
    executedTools,
    sideEffects,
    skills,
    models,
    clock,
    scheduler,
    conversation,
    fetchRoutes,
    connection,
    workspaceRegistry,
    routeRequest,
    /** Simulate the user archiving a Session (access is withdrawn). */
    archiveSession(sessionId) {
      workspaceArchived.add(sessionId)
    },
    unarchiveSession(sessionId) {
      workspaceArchived.delete(sessionId)
    },
    /** Simulate a Session title readable by the native query service. */
    setSessionTitle(sessionId, title) {
      sessionTitles.set(sessionId, title)
    },
    /**
     * Seed (or replace) one delegation record in the open Lite store without
     * going through the tools. Tests that need a record the public tools would
     * not produce (a pre-filled queue, a legacy record) use this instead of
     * poking `storage.tableMap('delegations')` and the core builders directly.
     */
    seedDelegation(record) {
      const table = storage.tableMap('delegations')
      if (table === undefined) throw new Error('fake-host: seedDelegation needs an open Lite storage domain')
      table.set(`${record.treeId}__${record.delegationId}`, structuredClone(record))
      return record
    },
    /**
     * Simulate a real process restart for the Lite role sessions: the
     * process-wide role-session registry is empty and every live Agent has lost
     * the scope Lite installed on its own fiber (the host restores a child's
     * native session, never another plugin's registrations). Native Agents,
     * sessions and host-owned events stay as they are.
     */
    resetSessionRegistry() {
      delete globalThis[Symbol.for('dsh-subagent-lite.role-sessions.v1')]
      for (const agent of agentsById.values()) {
        for (const [name, set] of [...listeners.entries()]) {
          for (const entry of [...set]) {
            if (entry.scope === agent) set.delete(entry)
          }
          if (set.size === 0) listeners.delete(name)
        }
        for (const dispose of [...(agentScopeDisposers.get(agent) ?? [])]) {
          try {
            dispose()
          } catch {
            // best effort, like the real fiber
          }
        }
        agentScopeDisposers.delete(agent)
        agentListeners.delete(agent)
        agent.restrictions.length = 0
        agentGuards.delete(agent)
      }
      return host
    },
    /** Simulate a workspace leaving the native registry. */
    removeWorkspace(workspaceId) {
      const index = workspaceList.findIndex(workspace => workspace.id === workspaceId)
      if (index >= 0) workspaceList.splice(index, 1)
    },
    /** Add another accessible project (workspace) with its own main directory. */
    addWorkspace({ id, title, path, defaultEnvironmentId }) {
      workspaceList.push({ id, title, path, defaultEnvironmentId: defaultEnvironmentId ?? `env-${id}`, sessions: new Set() })
    },
    /** Simulate a Lead tree losing its live root agent entirely. */
    removeAgent(agentId) {
      const agent = agentsById.get(agentId)
      if (agent === undefined) return
      agentsById.delete(agentId)
      const rootIndex = rootList.indexOf(agent)
      if (rootIndex >= 0) rootList.splice(rootIndex, 1)
      emit('agent/disposed', { agent })
    },
    /** The preset a child session records (host `presetForSession`). */
    presetOf(sessionId) {
      return sessionPresets.get(sessionId) ?? null
    },
    /** Every registered preset definition, for derivation/leak assertions. */
    registeredPresets() {
      return [...presetDefinitions.values()].map(entry => structuredClone(entry))
    },
    /** Registered presets owned by dsh-subagent-lite (the derived ones). */
    litePresetIds() {
      return [...presetDefinitions.keys()].filter(id => id.startsWith('lite:'))
    },
    /**
     * Call the native `sendMessage` path directly, bypassing Lite: this is the
     * cold resume a user or another plugin can trigger while Lite is unloaded.
     */
    async callNativeSendMessage(sender, targetId, text) {
      return subagents.sendMessage(sender, targetId, [{ type: 'text', text }], {})
    },
    /** Register count of one derived preset id across the process. */
    presetRegistrationCount(id) {
      return agentPresets.registrationCount(id)
    },
    /** The registrations in arrival order (`register` called once per lifecycle). */
    presetRegistrationLog() {
      return presetRegistrations.map(entry => entry.id)
    },
    get projectRoot() {
      return projectRoot
    },
    get homeDir() {
      return homeDir
    },
    roots: rootList,
    get root() {
      return rootList[0]
    },
    get disposed() {
      return disposed
    },
    addRoot,
    addSubagent,
    callTool,
    renderTool,
    emit,
    emitSessionEvent,
    preStep,
    runModelStep,
    settleChild,
    /** Emit native end evidence for a run without resolving its activation promise. */
    emitNativeEnd({ runId, id, stopReason = 'aborted', output = [] }) {
      const record = activations.find(item => item.runId === runId)
      emit('subagent/end', {
        runId,
        id: id ?? record?.childId,
        provider: record?.spec?.provider ?? 'spawn',
        parentSessionId: rootList[0]?.id,
        local: true,
        stopReason,
        lastAssistantMessage: output,
      })
    },
    /** Start a native (non-Lite) child to occupy a slot for race tests. */
    async nativeStart({ name, provider = 'spawn' } = {}) {
      const root = rootList[0]
      const spec = {
        provider,
        label: 'native',
        ...(name === undefined ? {} : { name }),
        prompt: [{ type: 'text', text: 'native work' }],
        parent: root,
        signal,
        delivery: 'caller',
      }
      return subagents.startActivation(spec)
    },
    addConversationMessage(text, { open = false } = {}) {
      conversation.push({ text, open: open === true })
      return conversation.length
    },
    addTask(task, { root = defaultBoardRoot() } = {}) {
      const id = task.id
      if (findTask(root, id) !== undefined) throw new Error(`fake-host: task ${id} already exists`)
      const stored = {
        id,
        revision: task.revision ?? 1,
        subject: task.subject ?? id,
        description: task.description ?? '',
        status: task.status ?? 'pending',
        blockedBy: [...(task.blockedBy ?? [])],
        writeScopes: [...(task.writeScopes ?? [])],
        ownerId: task.ownerId ?? null,
      }
      taskBoardOf(root).push(stored)
      emitTeamTask(root, stored, 'create')
      return taskView(root, stored)
    },
    updateTask(id, patch, { root = defaultBoardRoot() } = {}) {
      const task = findTask(root, id)
      if (task === undefined) throw new Error(`fake-host: no task ${id}`)
      return bumpTask(root, task, patch, patch.action ?? 'edit')
    },
    claimTask(id, agent, { root } = {}) {
      let boardRoot = root
      if (boardRoot === undefined && agent !== undefined && agent !== null && typeof agent === 'object') {
        try {
          boardRoot = rootOfAgent(agent)
        } catch {
          boardRoot = defaultBoardRoot()
        }
      }
      if (root === undefined) boardRoot = boardRoot ?? defaultBoardRoot()
      const task = findTask(boardRoot, id)
      if (task === undefined) throw new Error(`fake-host: no task ${id}`)
      return bumpTask(boardRoot, task, { ownerId: agent?.id ?? agent, status: 'in_progress' }, 'claim')
    },
    completeTask(id, { root = defaultBoardRoot() } = {}) {
      const task = findTask(root, id)
      if (task === undefined) throw new Error(`fake-host: no task ${id}`)
      return bumpTask(root, task, { status: 'completed' }, 'complete')
    },
    getTask(id, { root = defaultBoardRoot() } = {}) {
      const task = findTask(root, id)
      return task === undefined ? undefined : taskView(root, task)
    },
    /** Test hook: force the next native task update into a persistence-unknown or rejected outcome. */
    failNextTaskUpdate(rule = {}) {
      taskUpdateRules.push({
        mode: rule.mode ?? 'unknown',
        ...(rule.code === undefined ? {} : { code: rule.code }),
        ...(rule.action === undefined ? {} : { action: rule.action }),
        remaining: rule.times ?? 1,
      })
      return host
    },
    /** Test hook: force the next native team task read (getTask) to fail. */
    failNextTaskRead(rule = {}) {
      taskReadRules.push({ code: rule.code ?? 'TEAM_STATE_CORRUPT', remaining: rule.times ?? 1 })
      return host
    },
    /** Test hook: pause the next native task update (claim) until released. */
    holdNextTaskUpdate() {
      let release
      const promise = new Promise((resolve) => { release = resolve })
      pendingTaskUpdateHold = { promise }
      return {
        release: () => {
          pendingTaskUpdateHold = null
          release()
        },
      }
    },
    /** Test hook: run one mutation just before the next native task update checks its CAS revision. */
    beforeNextTaskUpdate(hook) {
      pendingBeforeTaskUpdate = hook
      return host
    },
    /** Test hook: run once right after the next board listing snapshot is computed. */
    afterNextTaskList(hook) {
      pendingAfterTaskList = hook
      return host
    },
    setTeamsEnabled(enabled) {
      for (const root of rootList) {
        teamsEnabledByRoot.set(root.id, enabled === true)
        emitSessionEvent(root, 'team/mode', { enabled: enabled === true })
      }
      return enabled === true
    },
    /** Make the next descendant catalog reads fail (native facts unavailable). */
    failNextListDescendants(error, times = 1) {
      listDescendantsFailure = error instanceof Error ? error : hostError('SubagentError', 'SUBAGENT_CONTROL_QUERY_UNAVAILABLE', String(error))
      listDescendantsFailures = times
      return host
    },
    clearListDescendantsFailure() {
      listDescendantsFailures = 0
      listDescendantsFailure = null
      return host
    },
    /** Make the next Lead notification (root.followup) fail explicitly. */
    failNextNotification(error) {
      notificationFailure = error instanceof Error ? error : hostError('Error', 'NOTIFY_FAILED', String(error))
    },
    failNextInterrupt(error) {
      interruptFailure = error instanceof Error ? error : hostError('SubagentError', 'HOST_ERROR', String(error))
    },
    callToolBypassingMask,
    leadStep,
    startToolCall,
    finishToolCall,
    pauseAgent,
    resumeAgent,
    setRoleFile(source, fileName, text, { projectRoot: root = projectRoot } = {}) {
      const dir = roleDirOf(source, root)
      let files = roleFiles.get(dir)
      if (files === undefined) {
        files = new Map()
        roleFiles.set(dir, files)
      }
      files.set(fileName, text)
      return `${dir}/${fileName}`
    },
    deleteRoleFile(source, fileName, { projectRoot: root = projectRoot } = {}) {
      roleFiles.get(roleDirOf(source, root))?.delete(fileName)
    },
    afterRoleRead(hook) {
      roleReadHooks.push(hook)
      return () => {
        const index = roleReadHooks.indexOf(hook)
        if (index >= 0) roleReadHooks.splice(index, 1)
      }
    },
    setSkills,
    setSkill(name, definition = {}) {
      const skill = normalizeSkill({ ...definition, name })
      skills.set(name, skill)
      return skill
    },
    removeSkill(name) {
      skills.delete(name)
    },
    setModelAllowlist(routes) {
      modelAllowlist = routes === null ? undefined : routes
    },
    setProjectRoot(next) {
      projectRoot = next
    },
    setForkProvider(next) {
      forkProvider = next
    },
    checkGuards,
    visibleToolNames,
    toolNames: () => [...toolRegistry.keys()],
    hasTool: name => toolRegistry.has(name),
    tool: name => toolRegistry.get(name),
    guardCount: () => toolGuards.size,
    /** Guards scoped to one agent's own fiber (role hard constraints). */
    agentGuardCount: agent => (agentGuards.get(agent)?.size ?? 0),
    listenerCount: event => (listeners.get(event)?.size ?? 0),
    listenerTotal: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
    assembleSystemPrompt,
    rootOf: agent => rootOfAgent(agent),
    holdNextStart() {
      let release
      const promise = new Promise((resolve) => { release = resolve })
      pendingHold = { promise }
      return {
        release: () => {
          pendingHold = null
          release()
        },
      }
    },
    /** Pause after the host created the child and published its run, before startActivation returns. */
    holdNextStartResult() {
      let release
      const promise = new Promise((resolve) => { release = resolve })
      pendingResultHold = { promise }
      return {
        release: () => {
          pendingResultHold = null
          release()
        },
      }
    },
    /** Pause a continuation message before the host accepts it. */
    holdNextSend() {
      let release
      const promise = new Promise((resolve) => { release = resolve })
      pendingSendHold = { promise }
      return {
        release: () => {
          pendingSendHold = null
          release()
        },
      }
    },
    /** Pause a continuation message after inbox acceptance, before sendMessage returns its id. */
    holdNextSendResult() {
      let release
      const promise = new Promise((resolve) => { release = resolve })
      pendingSendResultHold = { promise }
      return {
        release: () => {
          pendingSendResultHold = null
          release()
        },
      }
    },
    failNextStart(error) {
      pendingStartFailure = error instanceof Error ? error : hostError('SubagentError', 'HOST_ERROR', String(error))
    },
    settleActivation(index, result) {
      const record = activations[index]
      if (record === undefined) throw new Error(`fake-host: no activation ${index}`)
      record.settle(result)
    },
    rejectActivation(index, error) {
      const record = activations[index]
      if (record === undefined) throw new Error(`fake-host: no activation ${index}`)
      record.reject(error)
    },
    async waitFor(predicate, { attempts = 400 } = {}) {
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (await predicate()) return
        await new Promise(resolve => setImmediate(resolve))
      }
      throw new Error('fake-host: waitFor condition was not reached')
    },
    setProvider(next) {
      const previous = provider
      provider = next
      if (previous !== null && previous !== undefined
        && (next === null || next === undefined || next.name !== previous.name)) {
        emit('subagent/provider-removed', previous)
      }
      if (next !== null && next !== undefined
        && (previous === null || previous === undefined || previous.name !== next.name)) {
        emit('subagent/provider-added', next)
      }
      return host
    },
    async dispose() {
      // A graceful plugin unload: every registration currently owned by loaded
      // plugins is released, in reverse order, so plugin cleanup effects (the
      // T09 shutdown pass) still run. Repeated unload/reload cycles (e.g.
      // `restart()` followed by another unload) must each release what the
      // latest apply registered.
      disposed = true
      // Mirror cordis `Fiber._unload`: disposers run concurrently, in reverse
      // registration order (`DisposableList.clear()` reverses). Effects that
      // must observe another disposer's completion have to await it
      // explicitly — ordering alone is not a guarantee.
      await Promise.all(disposers.splice(0).reverse().map(async (dispose) => {
        await Promise.resolve()
        await dispose()
      }))
      manualTimers.clear()
    },
    /**
     * Simulate process death rather than a graceful unload: the in-memory
     * registrations of the running process are gone (no listener, timer, tool,
     * guard or service survives), but no plugin cleanup effect runs — exactly
     * what a crash or a killed process does. Durable storage and native host
     * facts survive, and still-live native Agents keep their own scopes (the
     * Agent's fiber is the host's, not the plugin's).
     */
    /**
     * Simulate process death rather than a graceful unload: the in-memory
     * registrations of the running process are gone (no listener, timer, tool,
     * guard, route, prompt section or service survives), but no plugin cleanup
     * effect runs — exactly what a crash or a killed process does. Durable
     * storage and native host facts survive, and still-live native Agents keep
     * their own scopes (the Agent's fiber belongs to the host, not the plugin).
     */
    async crash() {
      disposed = true
      // The dying process stops executing: in-flight Lite promise chains are
      // silenced through the service's in-memory dispose (no durable shutdown
      // pass runs — that belongs to a graceful unload only).
      const dying = services.subagentLiteService
      if (dying !== undefined && typeof dying.dispose === 'function') {
        try {
          dying.dispose()
        } catch {
          // The old instance is gone either way.
        }
      }
      disposers.length = 0
      for (const name of pluginToolNames) toolRegistry.delete(name)
      pluginToolNames.clear()
      toolGuards.clear()
      for (const name of [...listeners.keys()]) listeners.delete(name)
      fetchRoutes.clear()
      // The plugin's prompt registrations die with the process. Host-native ones
      // (another plugin's `team:policy`) and still-live Agents' own scopes stay,
      // just like the real host.
      globalPromptLayer.sections.clear()
      globalPromptLayer.contexts.clear()
      for (const name of Object.keys(services)) {
        if (baseServiceNames.has(name)) continue
        delete services[name]
        delete ctx[name]
      }
      // The dying process drops its storage handle without its cleanup effect.
      await storageDomain.closeAll()
      manualTimers.clear()
      return host
    },
    /** Snapshot of host-owned facts a test can compare before/after a call. */
    facts() {
      return {
        activations: activations.length,
        startCalls: startCalls.length,
        messageCalls: messageCalls.length,
        notifications: notifications.length,
        tasks: JSON.stringify(taskBoardOf(defaultBoardRoot())),
        writes: storage.writes.length,
        agentCount: agentsById.size,
      }
    },
  }

  // The native Agent Teams plugin loads before the Lite plugin, so its global
  // `team:policy` section exists first and Lite has something to override.
  registerNativePromptSections()
  const initialRoots = options.roots ?? 1
  // The delegating root runs under a preset its profile declares (a web-app
  // preset row). Without one the host is preset-free and Lite must degrade.
  if (rootPreset !== null) {
    // The Loader keeps a declared row's values as they are (a `!!js` expression
    // can resolve to a function), so this fixture must not assume clonability.
    presetDefinitions.set(rootPreset, { id: rootPreset, plugins: rootPresetPlugins })
  }
  for (let index = 0; index < initialRoots; index++) {
    const root = addRoot()
    if (rootPreset !== null) {
      sessionPresets.set(root.id, rootPreset)
      composedPresets.set(root.ctx, rootPreset)
      root.session.header.agentPreset = rootPreset
    }
  }
  return host
}

// ---- storage fake --------------------------------------------------------

function createFakeStorage(options) {
  const writes = []
  /** Domain name -> table map, surviving close()/open() like a durable backend. */
  const durableTables = new Map()
  /** Records seeded directly into the medium; validated at the next open. */
  const seededRecords = new Map()
  const failureRules = []
  const listFailureRules = []
  const openCalls = []
  let writeHold = null
  let updateHold = null

  /** Consume a matching one-shot hold (`put` or `update`, selected by kind). */
  async function takeHold(table, key, kind) {
    const hold = kind === 'update' ? updateHold : writeHold
    if (hold === null) return
    if (hold.table !== undefined && hold.table !== table) return
    if (hold.key !== undefined && hold.key !== key) return
    if (kind === 'update') updateHold = null
    else writeHold = null
    hold.markStarted()
    await hold.gate
  }
  const storage = {
    writes,
    openCalls,
    failNextWrite(rule) {
      failureRules.push({
        table: rule.table,
        key: rule.key,
        mode: rule.mode ?? 'known',
        apply: rule.apply ?? (rule.mode === 'unknown'),
        remaining: rule.times ?? 1,
        skip: rule.skip ?? 0,
      })
      return storage
    },
    /**
     * Pause the next matching write inside `put` after the service has already
     * decided its record state. Tests use it to interleave a caller abort with
     * an in-flight result write.
     */
    /** Make the next table reads (`store.list`) fail, like a broken backend. */
    failNextList(rule = {}) {
      listFailureRules.push({ table: rule.table, remaining: rule.times ?? 1, code: rule.code ?? 'storage-list-failed' })
      return storage
    },
    clearListFailures() {
      listFailureRules.length = 0
      return storage
    },
    holdNextWrite(rule = {}) {
      let release
      let markStarted
      const gate = new Promise((resolve) => { release = resolve })
      const started = new Promise((resolve) => { markStarted = resolve })
      writeHold = { table: rule.table, key: rule.key, gate, markStarted }
      return {
        started,
        release: () => {
          writeHold = null
          release()
        },
      }
    },
    /**
     * Pause the next `update` (atomic read-modify-write) for a record BEFORE it
     * reads the current value, so a test can interleave another writer and
     * prove the transform decides on fresh state, not a stale snapshot.
     */
    holdNextUpdate(rule = {}) {
      let release
      let markStarted
      const gate = new Promise((resolve) => { release = resolve })
      const started = new Promise((resolve) => { markStarted = resolve })
      updateHold = { table: rule.table, key: rule.key, gate, markStarted }
      return {
        started,
        release: () => {
          updateHold = null
          release()
        },
      }
    },
    records(table) {
      const domain = currentDomain
      const map = domain?.tables.get(table)
      return map === undefined ? [] : [...map.values()].map(value => structuredClone(value))
    },
    get(table, key) {
      const map = currentDomain?.tables.get(table)
      return map?.get(key)
    },
    tableMap(table) {
      return currentDomain?.tables.get(table)
    },
    /**
     * Write a raw record straight into the durable medium, bypassing the
     * plugin. Like a hand-edited/corrupt backend file, it is only validated
     * when the domain is next opened (`invalid-record` rejects the open).
     */
    seed(table, key, value) {
      if (!durableTables.has('subagent_lite')) durableTables.set('subagent_lite', new Map())
      const tables = durableTables.get('subagent_lite')
      if (!tables.has(table)) tables.set(table, new Map())
      tables.get(table).set(key, structuredClone(value))
      let keys = seededRecords.get(table)
      if (keys === undefined) {
        keys = new Set()
        seededRecords.set(table, keys)
      }
      keys.add(key)
      return storage
    },
    /** The durable medium's table even while the domain is closed/unopened. */
    rawTable(table) {
      return durableTables.get('subagent_lite')?.get(table)
    },
    clearSeed(table, key) {
      durableTables.get('subagent_lite')?.get(table)?.delete(key)
      seededRecords.get(table)?.delete(key)
      return storage
    },
  }
  let currentDomain = null

  function nextFailure(table, key) {
    for (const rule of failureRules) {
      if (rule.table !== undefined && rule.table !== table) continue
      if (rule.key !== undefined && rule.key !== key) continue
      if (rule.skip > 0) {
        rule.skip -= 1
        continue
      }
      rule.remaining -= 1
      const failure = rule.mode === 'unknown'
        ? storageError('unknown-state', 'simulated unknown storage outcome')
        : storageError('storage-write-failed', 'simulated storage write failure')
      const applied = rule.apply
      if (rule.remaining <= 0) failureRules.splice(failureRules.indexOf(rule), 1)
      return { failure, applied }
    }
    return undefined
  }

  function nextListFailure(table) {
    for (const rule of listFailureRules) {
      if (rule.table !== undefined && rule.table !== table) continue
      rule.remaining -= 1
      if (rule.remaining <= 0) listFailureRules.splice(listFailureRules.indexOf(rule), 1)
      return rule
    }
    return undefined
  }

  function makeTable(name, map) {
    return {
      get(key) {
        return map.get(key)
      },
      entries() {
        const rule = nextListFailure(name)
        if (rule !== undefined) throw storageError(rule.code, `simulated list failure for table ${name}`)
        return map.entries()
      },
      keys() {
        return map.keys()
      },
      get size() {
        return map.size
      },
      async put(key, value) {
        writes.push({ table: name, key, value: structuredClone(value) })
        await takeHold(name, key, 'put')
        const failure = nextFailure(name, key)
        if (failure !== undefined) {
          if (failure.applied) map.set(key, structuredClone(value))
          throw failure.failure
        }
        map.set(key, structuredClone(value))
      },
      async delete(key) {
        return map.delete(key)
      },
      async deleteMany(keys) {
        let count = 0
        for (const key of keys) if (map.delete(key)) count += 1
        return count
      },
      async update(key, fn) {
        // Faithful to `KvTable.update`: the transform runs at the write-chain
        // slot, i.e. it reads the record AFTER any earlier queued write lands.
        await takeHold(name, key, 'update')
        if (!map.has(key)) throw new Error(`storage fake: missing key ${key}`)
        const next = fn(structuredClone(map.get(key)))
        map.set(key, structuredClone(next))
        return next
      },
    }
  }

  function makeDomain(spec) {
    if (spec === null || typeof spec !== 'object' || typeof spec.name !== 'string') {
      throw new Error('fake-host: invalid storage domain spec')
    }
    const handles = new Map()
    // Durable per-record backend: closing and reopening the same domain keeps
    // its tables (the real JSON backend persists to disk).
    let tables = durableTables.get(spec.name)
    if (tables === undefined) {
      tables = new Map()
      durableTables.set(spec.name, tables)
    }
    for (const name of Object.keys(spec.tables ?? {})) {
      if (!tables.has(name)) tables.set(name, new Map())
    }
    const domain = {
      spec,
      name: spec.name,
      tables,
      closed: false,
      table(name) {
        if (!tables.has(name)) throw new Error(`fake-host: unknown table ${name}`)
        if (!handles.has(name)) {
          const table = makeTable(name, tables.get(name))
          // Mirror the host: a closed domain rejects reads/writes with
          // `DomainError('closed')` (`dsh-storage-domain/src/domain.ts`).
          const guard = () => {
            if (!domain.closed) return
            const error = new Error(`domain '${spec.name}' is closed`)
            error.name = 'DomainError'
            error.code = 'closed'
            throw error
          }
          handles.set(name, {
            get: (key) => { guard(); return table.get(key) },
            entries: () => { guard(); return table.entries() },
            keys: () => { guard(); return table.keys() },
            get size() { return table.size },
            put: async (key, value) => { guard(); return table.put(key, value) },
            delete: async (key) => { guard(); return table.delete(key) },
            deleteMany: async (keys) => { guard(); return table.deleteMany(keys) },
            update: async (key, fn) => { guard(); return table.update(key, fn) },
          })
        }
        return handles.get(name)
      },
      async close() {
        this.closed = true
      },
    }
    return domain
  }

  const storageDomain = {
    async open(spec) {
      openCalls.push(spec)
      if (options?.openError !== undefined) {
        const error = options.openError
        if (typeof error === 'function') throw error(spec)
        throw error
      }
      if (currentDomain !== null && !currentDomain.closed) {
        throw new Error(`domain '${spec.name}' is already open`)
      }
      // Mirror the host domain facility: every stored record is validated
      // against the declared value schema at open; the default policy rejects
      // the whole open with `invalid-record` (domain error with its location).
      const tables = durableTables.get(spec.name)
      if (tables !== undefined) {
        for (const [tableName, schema] of Object.entries(spec.tables ?? {})) {
          const rows = tables.get(tableName)
          if (rows === undefined) continue
          const parse = schema?.valueSchema?.parse
          if (typeof parse !== 'function') continue
          for (const [key, value] of rows) {
            const seededForTable = seededRecords.get(tableName)
            if (seededForTable === undefined || !seededForTable.has(key)) continue
            try {
              parse(structuredClone(value))
            } catch (cause) {
              const error = new Error(`domain '${spec.name}' has an invalid record at ${tableName}/${key}: ${cause?.message ?? cause}`)
              error.name = 'DomainError'
              error.code = 'invalid-record'
              error.detail = { table: tableName, key }
              error.cause = cause
              throw error
            }
          }
        }
      }
      const domain = makeDomain(spec)
      currentDomain = domain
      return domain
    },
    get(name) {
      return currentDomain?.name === name ? currentDomain : undefined
    },
    async closeAll() {
      if (currentDomain !== null) await currentDomain.close()
    },
  }

  return { storage, storageDomain }
}
