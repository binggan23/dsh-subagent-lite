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
  'team_task_update',
]

/** Host business tools the fake offers for role whitelist tests. */
export const BUSINESS_TOOL_NAMES = ['read', 'write', 'grep', 'bash', 'web_search']

/** A native management tool that subagents must never reach. */
export const MANAGEMENT_TOOL_NAMES = ['interrupt_agent']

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
  const toolGuards = new Set()
  const agentsById = new Map()
  const agentRoots = new Map()
  const childrenOf = new Map()
  const notifications = []
  const startCalls = []
  const startWriteSnapshots = []
  const activations = []
  const concludedTurns = []
  const interruptCalls = []
  const agentParents = new Map()
  const rootList = []
  const tasks = [{ id: 'task-1', revision: 1, status: 'pending', ownerId: null }]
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
  let childSeq = 0
  let rootSeq = 0
  let pendingHold = null
  let pendingStartFailure = null
  let interruptFailure = null
  let disposed = false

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

  const storageState = createFakeStorage(hasStorage ? options.storage : undefined)
  const { storage, storageDomain } = storageState

  // ---- event bus ---------------------------------------------------------
  function addListener(event, listener, scope) {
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
    disposers.push(dispose)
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
      for (const [name, set] of [...listeners.entries()]) {
        for (const entry of [...set]) {
          if (entry.scope === payload.agent) {
            set.delete(entry)
          }
        }
        if (set.size === 0) listeners.delete(name)
      }
    }
  }

  function effect(execute, _label) {
    const result = execute()
    const owned = []
    if (typeof result === 'function') owned.push(result)
    else if (result !== undefined && result !== null && typeof result[Symbol.iterator] === 'function') {
      for (const item of result) if (typeof item === 'function') owned.push(item)
    }
    disposers.push(...owned)
    return async () => {
      for (const dispose of owned.reverse()) await dispose()
    }
  }

  // ---- agents ------------------------------------------------------------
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
    }
    return {
      tools: scoped,
      effect,
      on(event, listener, _options) {
        return addListener(event, listener, agent)
      },
      get: getService,
    }
  }

  function addAgent({ id, parent = null, memberName = null } = {}) {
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
          cwd: projectRoot,
          ...(parent === null ? {} : { origin: 'subagent', parentSession: parent.id }),
        },
        events: [],
      },
      followup(message) {
        this.followups.push(message)
        notifications.push({ to: agentId, message })
      },
      steer(message) {
        this.steers.push(message)
      },
      inject(message) {
        this.injections.push(message)
      },
      cancel() {},
      whenIdle: async () => {},
    }
    agent.model = {
      current: () => agent.modelSelection,
      select: (next) => { agent.modelSelection = { ...next } },
    }
    agent.ctx = agentCtx(agent)
    agentsById.set(agentId, agent)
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
    if (root === undefined) throw hostError('SubagentError', 'UNAUTHORIZED', 'caller is not a live agent')
    return root
  }

  function addRoot({ id } = {}) {
    const agent = addAgent({ id: id ?? `root-${++rootSeq}`, parent: null })
    rootList.push(agent)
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
    for (const guard of toolGuards) {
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

  async function callTool(name, args, agent) {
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
      return () => {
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
    getAll() {
      return [...toolRegistry.values()]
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
      runId,
      settled: false,
      settle(resultValue) {
        if (record.settled) return
        record.settled = true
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
        rejectResult(error)
      },
    }
    activations.push(record)
    emit('subagent/start', {
      runId,
      provider: spec.provider,
      parentSessionId: parent.id,
      id: childId,
      local: true,
    })
    return activation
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
    if (!Array.isArray(spec.prompt) || typeof spec.label !== 'string' || spec.label === '') {
      throw hostError('SubagentError', 'UNSUPPORTED_CAPABILITY', 'prompt and label are required')
    }
    const parent = spec.parent
    if (parent === undefined || agentsById.get(parent.id) !== parent) {
      throw hostError('SubagentError', 'UNAUTHORIZED', 'subagent creation requires the exact live parent agent')
    }
    if (spec.childId !== undefined) {
      // Reserved child id: an existing member is cold-resumed; an unknown id
      // would be a reserved-id creation, which this fake also allows.
      const existing = agentsById.get(spec.childId)
      if (existing !== undefined) {
        if (activations.some(item => !item.settled && (item.child === existing || item.childId === existing.id))) {
          throw hostError('SubagentError', 'DUPLICATE_CHILD', `subagent "${spec.childId}" already exists`)
        }
        if (agentParents.get(existing) !== parent) {
          throw hostError('SubagentError', 'UNAUTHORIZED', `subagent "${spec.childId}" belongs to another parent`)
        }
        const active = activations.filter(item => !item.settled).length
        if (active >= capacityLimit) {
          throw hostError('SubagentError', 'ACTIVATION_LIMIT_REACHED', `subagent limit reached (active child limit: ${capacityLimit})`)
        }
        emit('agent/created', { agent: existing, source: 'resume' })
        return publishActivation({
          spec,
          parent,
          child: existing,
          name: existing.memberName ?? existing.id,
          childId: existing.id,
        })
      }
    }
    const running = activations.filter(item => !item.settled).length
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
    emit('agent/created', { agent: child, source: 'startup' })
    return publishActivation({ spec, parent, child, name: path, childId })
  }

  const subagents = {
    getProvider(name) {
      return providerOf(name)
    },
    rootOf(agent) {
      return rootOfAgent(agent)
    },
    capacityOf(caller) {
      rootOfAgent(caller)
      return { running: activations.filter(item => !item.settled).length, limit: capacityLimit }
    },
    namesOf(agent) {
      const root = rootOfAgent(agent)
      if (agent === root) return { self: 'lead' }
      const parent = [...childrenOf.entries()].find(([, set]) => set.has(agent))?.[0]
      return { self: agent.memberName ?? agent.id, ...(parent === undefined ? {} : { parent: parent === root ? 'lead' : (parent.memberName ?? parent.id) }) }
    },
    resolveName: async (_caller, name) => name,
    async sendMessage(sender, targetId, content, _options) {
      const target = agentsById.get(targetId)
      if (target === undefined) throw hostError('SubagentError', 'UNAUTHORIZED', `no member ${targetId}`)
      if (rootOfAgent(sender) !== rootOfAgent(target)) throw hostError('SubagentError', 'UNAUTHORIZED', 'target belongs to another subagent tree')
      target.steers.push({ content })
      return `msg-send-${target.steers.length}`
    },
    interrupt(targetSessionId, authority) {
      interruptCalls.push({ targetSessionId, authority })
      if (interruptFailure !== null) {
        const failure = interruptFailure
        interruptFailure = null
        throw failure
      }
    },
    listDescendants: async () => [],
    startActivation,
    async drainDescendants() {},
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

  // ---- working directory / skills / llm / role files --------------------
  const workingDirectory = {
    async ensure(_agent, _signal) {
      return projectRoot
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

  // ---- ctx ---------------------------------------------------------------
  const services = {
    ...(hasTools ? { tools } : {}),
    ...(hasSubagents ? { subagents } : {}),
    ...(hasStorage ? { storageDomain } : {}),
    agents: agentsService,
    workingDirectory,
    skills: skillService,
    llm,
    subagentModelSelection,
    liteRoleFs,
  }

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
    inject() {
      return undefined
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
    startWriteSnapshots,
    activations,
    concludedTurns,
    interruptCalls,
    tasks,
    executedTools,
    sideEffects,
    skills,
    models,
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
    failNextInterrupt(error) {
      interruptFailure = error instanceof Error ? error : hostError('SubagentError', 'HOST_ERROR', String(error))
    },
    callToolBypassingMask,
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
      provider = next
    },
    async dispose() {
      if (disposed) return
      disposed = true
      for (const dispose of disposers.splice(0).reverse()) await dispose()
    },
    /** Snapshot of host-owned facts a test can compare before/after a call. */
    facts() {
      return {
        activations: activations.length,
        startCalls: startCalls.length,
        notifications: notifications.length,
        tasks: JSON.stringify(tasks),
        writes: storage.writes.length,
        agentCount: agentsById.size,
      }
    },
  }

  const initialRoots = options.roots ?? 1
  for (let index = 0; index < initialRoots; index++) addRoot()
  return host
}

// ---- storage fake --------------------------------------------------------

function createFakeStorage(options) {
  const writes = []
  const failureRules = []
  const openCalls = []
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
      })
      return storage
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
  }
  let currentDomain = null

  function nextFailure(table, key) {
    for (const rule of failureRules) {
      if (rule.table !== undefined && rule.table !== table) continue
      if (rule.key !== undefined && rule.key !== key) continue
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

  function makeTable(name, map) {
    return {
      get(key) {
        return map.get(key)
      },
      entries() {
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
    const tables = new Map()
    const handles = new Map()
    for (const name of Object.keys(spec.tables ?? {})) tables.set(name, new Map())
    return {
      spec,
      name: spec.name,
      tables,
      closed: false,
      table(name) {
        if (!tables.has(name)) throw new Error(`fake-host: unknown table ${name}`)
        if (!handles.has(name)) handles.set(name, makeTable(name, tables.get(name)))
        return handles.get(name)
      },
      async close() {
        this.closed = true
      },
    }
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
