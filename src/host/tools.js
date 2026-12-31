/**
 * Public tool definitions (`Agent` and `AgentControl`). Plain objects that
 * structurally satisfy the host ToolDefinition contract: raw JSON Schema
 * parameters, an output contract with render, and defensive validation inside
 * execute (the host wraps only its own defineTool with argument validation).
 */
import { LiteError } from '../core/errors.js'
import { validateControlArgs } from '../core/validation.js'
import { boundText, LIMITS } from '../shared/text.js'

const AGENT_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['role', 'lifetime'],
  properties: {
    role: {
      type: 'string',
      description: 'Role name for this delegation. Use AgentControl action "roles" to list effective roles by name, description, source, availability, and trust state. Prefer a dedicated role the user configured when it matches the work; an explicitly chosen role is never silently replaced or merged into general-purpose. Unavailable roles (invalid, untrusted, or missing skills) reject without starting anything.',
    },
    lifetime: {
      type: 'string',
      enum: ['temporary', 'persistent'],
      description: '"temporary" for one-off work that can be logically reclaimed after the Lead reviews it; "persistent" to keep the child session for follow-up contact.',
    },
    task: {
      type: 'string',
      description: 'The work description for the subagent. Provide task and/or task_id; plain consultation needs no team task.',
    },
    task_id: {
      type: 'string',
      description: 'A native team task id in this agent tree (for example "task-3"). task text, when also given, only supplements this task.',
    },
    name: {
      type: 'string',
      description: 'Optional member name: 1-32 lower-case letters, digits, or hyphens starting with a letter, not "lead". Omit it to let DSH choose a name.',
    },
    inherit_context: {
      type: 'boolean',
      description: 'True starts a real native Fork of the current context (provider "fork") with the same role enforcement. If the host cannot provide a genuine Fork, the request is rejected and never converted to Spawn. Default false starts a fresh Spawn.',
    },
    run_in_background: {
      type: 'boolean',
      description: 'Defaults to true: return after the host accepts the initial prompt and deliver the final result to the Lead once. Foreground waits are not available in this build.',
    },
    model: {
      type: 'string',
      description: 'Single-run model override for this execution only: "provider/model", or a plain model id resolved against the current provider. Checked against the host model allowlist, model catalog, and reasoning capability before creation; it never changes the role or later runs. Omit to use the role model or the inherited route.',
    },
    thinking: {
      type: 'string',
      description: 'Single-run reasoning effort override for this execution only (for example "low", "medium", "high"). A new model without thinking uses that model\'s default effort, never the parent\'s effort. Omit to use the role thinking or the model default.',
    },
  },
}

const AGENT_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['delegation_id', 'status', 'next_actor', 'message'],
  properties: {
    delegation_id: { type: 'string' },
    status: { type: 'string' },
    role: { type: 'string' },
    lifetime: { type: 'string' },
    background: { type: 'boolean' },
    member_name: { type: 'string' },
    child_session_id: { type: 'string' },
    execution_id: { type: 'string' },
    next_actor: { type: 'string' },
    wait_reason: { type: 'string' },
    error_code: { type: 'string' },
    error: { type: 'string' },
    message: { type: 'string' },
  },
}

const AGENT_CONTROL_ACTIONS = ['roles', 'status', 'cancel', 'stop', 'resume', 'handoff', 'accept', 'close', 'result']

const CONTROL_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: AGENT_CONTROL_ACTIONS,
      description: 'Query or manage delegations in this agent tree. This build implements "roles", "status", and "result"; other actions fail clearly without changing anything. roles returns bounded names, descriptions, sources, availability, and trust states without role instructions.',
    },
    delegation_id: {
      type: 'string',
      description: 'Tree-local delegation id such as "d-1". Required for result; optional for status (omit to list this tree).',
    },
    execution_id: {
      type: 'string',
      description: 'Execution id such as "r-1-1", for actions that address one execution.',
    },
    result_version: {
      type: 'integer',
      description: 'Result version to match for acceptance or close.',
    },
    question: {
      type: 'string',
      description: 'Pending question for a handoff to the Lead.',
    },
  },
}

const CONTROL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action', 'state', 'message'],
  properties: {
    action: { type: 'string' },
    state: { type: 'string' },
    message: { type: 'string' },
    delegation_id: { type: 'string' },
    delegation: { type: 'object' },
    delegations: { type: 'array', items: { type: 'object' } },
    total: { type: 'integer' },
    truncated: { type: 'boolean' },
    roles: { type: 'array', items: { type: 'object' } },
    status: { type: 'string' },
    next_actor: { type: 'string' },
    next_step: { type: 'string' },
    role: { type: 'string' },
    lifetime: { type: 'string' },
    outcome: { type: 'string' },
    result_version: { type: 'integer' },
    stop_reason: { type: 'string' },
    summary: { type: 'string' },
    diagnostic: { type: 'string' },
    member_name: { type: 'string' },
    child_session_id: { type: 'string' },
    execution_id: { type: 'string' },
  },
}

function requireCaller(exec, toolName) {
  const agent = exec?.agent
  if (agent === undefined || agent === null) {
    throw new LiteError('CALLER_REQUIRED', `${toolName} requires a calling agent (exec.agent was undefined).`)
  }
  return agent
}

function renderAgentReceipt(_args, value) {
  const lines = [`Delegation ${value.delegation_id}: ${value.status} (next: ${value.next_actor}).`]
  if (value.role !== undefined) lines.push(`Role: ${value.role} (${value.lifetime}).`)
  if (value.member_name !== undefined) lines.push(`Member: ${value.member_name}.`)
  if (value.child_session_id !== undefined) lines.push(`Child session: ${value.child_session_id}.`)
  if (value.execution_id !== undefined) lines.push(`Execution: ${value.execution_id}.`)
  if (value.error_code !== undefined) lines.push(`Error: ${value.error_code}${value.error !== undefined ? ` - ${value.error}` : ''}.`)
  lines.push(value.message)
  return [{ type: 'text', text: boundText(lines.join('\n'), LIMITS.RENDER_MAX) }]
}

function renderDelegationLine(item) {
  const parts = [`${item.delegation_id}: ${item.status} (next: ${item.next_actor})`]
  if (item.member_name !== undefined) parts.push(`member ${item.member_name}`)
  if (item.child_session_id !== undefined) parts.push(`session ${item.child_session_id}`)
  if (item.execution_id !== undefined) parts.push(`execution ${item.execution_id}`)
  if (item.next_step !== undefined && item.next_step !== '') parts.push(item.next_step)
  return parts.join('; ')
}

function renderControlReceipt(_args, value) {
  const lines = []
  if (value.action === 'roles') {
    lines.push(`${value.roles?.length ?? 0} role(s) (${value.total ?? value.roles?.length ?? 0} total):`)
    for (const role of value.roles ?? []) {
      const availability = role.available === false ? 'unavailable' : 'available'
      const trust = role.trust === undefined ? '' : `; trust=${role.trust}`
      const effective = role.effective === true ? '; effective' : ''
      const reason = role.reason === undefined ? '' : ` - ${role.reason}`
      lines.push(`- ${role.name} [${role.source}; ${availability}${trust}${effective}]: ${role.description}${reason}`)
    }
  } else if (value.action === 'status') {
    if (value.delegation !== undefined) {
      lines.push(renderDelegationLine(value.delegation))
    } else {
      lines.push(`${value.total ?? 0} delegation(s)${value.truncated === true ? `, showing ${value.delegations?.length ?? 0}` : ''}:`)
      for (const item of value.delegations ?? []) lines.push(`- ${renderDelegationLine(item)}`)
    }
  } else if (value.action === 'result') {
    lines.push(`Result state: ${value.state}${value.outcome !== undefined ? ` (${value.outcome})` : ''}.`)
    if (value.status !== undefined) lines.push(`Delegation status: ${value.status}; next: ${value.next_actor ?? 'unknown'}.`)
    if (value.result_version !== undefined) lines.push(`Result version: ${value.result_version}${value.stop_reason !== undefined ? `; stop reason: ${value.stop_reason}` : ''}.`)
    if (value.member_name !== undefined) lines.push(`Member: ${value.member_name}.`)
    if (value.child_session_id !== undefined) lines.push(`Child session: ${value.child_session_id}.`)
    if (value.execution_id !== undefined) lines.push(`Execution: ${value.execution_id}.`)
    if (value.summary !== undefined) lines.push(`Summary:\n${value.summary}`)
    if (value.diagnostic !== undefined) lines.push(`Diagnostic:\n${value.diagnostic}`)
  }
  lines.push(value.message)
  return [{ type: 'text', text: boundText(lines.join('\n'), LIMITS.RENDER_MAX) }]
}

/**
 * Build the two public tool definitions.
 * @param {{ service: object, resolveCaller: (agent: object, toolName: string) => object }} deps
 * @returns `{ agentTool, controlTool }`.
 */
export function createToolDefinitions({ service, resolveCaller }) {
  const agentTool = {
    name: 'Agent',
    host: 'independent',
    description:
      'Delegate one piece of work to a new subagent in this agent tree (Lead only). '
      + 'The delegation is persisted before the host starts anything and returns a stable tree-local delegation id, '
      + 'the real member name and child session once creation is accepted, and who must act next. '
      + 'Runs in the background by default and reports the final result to the Lead exactly once. '
      + 'Provide role, lifetime, and task and/or task_id. Prefer a dedicated role the user configured when one fits; '
      + 'the system never replaces an explicitly chosen role with general-purpose.',
    parameters: AGENT_PARAMETERS,
    output: {
      schema: AGENT_OUTPUT_SCHEMA,
      render: renderAgentReceipt,
    },
    async execute(args, exec) {
      const agent = requireCaller(exec, 'Agent')
      const caller = resolveCaller(agent, 'Agent')
      return service.createDelegation(args, caller, exec?.signal)
    },
  }

  const controlTool = {
    name: 'AgentControl',
    host: 'independent',
    description:
      'Query and manage delegations in the current agent tree (Lead only). '
      + 'This build implements "roles" (bounded role names, descriptions, sources, and availability), '
      + '"status" (real state, identifiers only once they exist, and the next actor; omit delegation_id to list the tree), '
      + 'and "result" (distinguishes unfinished, unknown, unavailable, and final outcomes with a sanitized summary or failure diagnostic). '
      + 'Other defined actions report that they are not available in this build without changing anything.',
    parameters: CONTROL_PARAMETERS,
    output: {
      schema: CONTROL_OUTPUT_SCHEMA,
      render: renderControlReceipt,
    },
    async execute(args, exec) {
      const agent = requireCaller(exec, 'AgentControl')
      const caller = resolveCaller(agent, 'AgentControl')
      // Validate before the action-specific core checks so every malformed
      // call fails with one actionable error and no side effects.
      const input = validateControlArgs(args)
      return service.control(input, caller)
    },
  }

  return { agentTool, controlTool }
}

// Exported for tests that assert the published parameter contract.
export { AGENT_PARAMETERS, AGENT_OUTPUT_SCHEMA, CONTROL_PARAMETERS, CONTROL_OUTPUT_SCHEMA }
