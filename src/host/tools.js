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
      description: 'A native team task id on this agent tree\'s board (for example "task-3"). Requires the native Agent Teams board; without it the request is rejected, never converted into plain work. The board is read at submission and at every dequeue: an unknown, deleted, completed, or already-owned task rejects with no side effects; a task whose dependencies are incomplete waits outside the ready queue (no capacity, no task owner reserved) and enters the ready FIFO when upstream completes. Duplicate concurrent delegations for the same task are rejected. task text, when also given, only supplements this task. After the child is created, Lite claims the task natively under that child identity with the current revision; business tools and skills are blocked until the claim is confirmed, and a claim failure/conflict ends the execution without business side effects and reports the native error code once. A bound member may only complete its authorized task through team_task_update; the task snapshot and revision are refreshed after the claim.',
    },
    name: {
      type: 'string',
      description: 'Optional member name: 1-32 lower-case letters, digits, or hyphens starting with a letter, not "lead". Omit it to let DSH choose a name.',
    },
    inherit_context: {
      type: 'boolean',
      description: 'True starts a real native Fork of the current context (provider "fork") with the same role enforcement. The Fork inherits history at its actual start (excluding the unfinished step and its tool batch), so a queued Fork may include messages added while it waits; the receipt warns about this. If the host cannot provide a genuine Fork, or cannot guarantee its hard constraints at dequeue, the request is rejected/frozen and never converted to Spawn. Default false starts a fresh Spawn.',
    },
    run_in_background: {
      type: 'boolean',
      description: 'Defaults to true: return after the host accepts the initial prompt (or after the request is queued) and deliver the final result to the Lead once. Set false for a foreground delegation that starts immediately: the call waits for the final result (or a handoff question) and returns it as the one terminal delivery. If it cannot start immediately because of capacity or task dependencies, the call returns an immediate background-conversion receipt (delegation id, queue reason, next actor) instead of hanging; the eventual result is then delivered once as a background notification.',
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
    queue_reason: { type: 'string' },
    converted_to_background: { type: 'boolean' },
    warning: { type: 'string' },
    fork_protection_warning: { type: 'string' },
    preset_protection: { type: 'boolean' },
    preset_id: { type: 'string' },
    preset_state: { type: 'string' },
    preset_unprotected_reason: { type: 'string' },
    ready_at: { type: 'number' },
    waiting_since: { type: 'number' },
    frozen_reason: { type: 'string' },
    frozen_detail: { type: 'string' },
    task_id: { type: 'string' },
    task_revision: { type: 'integer' },
    outcome: { type: 'string' },
    result_version: { type: 'integer' },
    stop_reason: { type: 'string' },
    summary: { type: 'string' },
    diagnostic: { type: 'string' },
    question: { type: 'string' },
    error_code: { type: 'string' },
    error: { type: 'string' },
    message: { type: 'string' },
    failure_kind: { type: 'string' },
    task_returns: { type: 'array', items: { type: 'object' } },
    open_tasks: { type: 'array', items: { type: 'object' } },
    task_blocks: { type: 'array', items: { type: 'object' } },
    task_claim: { type: 'object' },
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
      description: 'Query or manage delegations in this agent tree. Lead-only except "handoff", which only the calling subagent may use for its own current work. roles returns bounded names, descriptions, sources, availability, and trust states without role instructions. cancel only revokes a request that was never dispatched; a start race reports the real state and never becomes a stop. stop targets one execution_id and a successful request is not end evidence. resume continues the same delegation and child session in a new execution after a handoff reply or cold resume, revalidating role, trust, authorization and model. accept matches the latest successful result_version; close ends a temporary failure/refusal/output-limit/step-budget result that has no successful result without rewriting it as success.',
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
      description: 'handoff: the pending question the Lead must decide. Also accepted as the resume reply text when message is omitted.',
    },
    message: {
      type: 'string',
      description: 'resume: the Lead decision replying to a handoff question, or the new instruction for a cold resume of the same child session.',
    },
    delegation_ids: {
      type: 'array',
      items: { type: 'string' },
      description: 'resume: batch-confirm provably-unstarted requests after a restart. Only requests whose recovery category is "unstarted" (no dispatch evidence) are accepted; anything that may have executed is rejected and must be verified item by item with delegation_id and confirm:true. Each confirmed request is revalidated and re-enters the ready queue with a new ready time.',
    },
    confirm: {
      type: 'boolean',
      description: 'resume: the Lead confirms that an individual recovery record classified "possibly-executed" was checked against native evidence (member/session, run, task owner and revision). Required for that category; never resends or recreates automatically.',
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
    error_code: { type: 'string' },
    error: { type: 'string' },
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
    background: { type: 'boolean' },
    wait_reason: { type: 'string' },
    queue_reason: { type: 'string' },
    converted_to_background: { type: 'boolean' },
    warning: { type: 'string' },
    fork_protection_warning: { type: 'string' },
    preset_protection: { type: 'boolean' },
    preset_id: { type: 'string' },
    preset_state: { type: 'string' },
    preset_unprotected_reason: { type: 'string' },
    ready_at: { type: 'number' },
    waiting_since: { type: 'number' },
    frozen_reason: { type: 'string' },
    frozen_detail: { type: 'string' },
    task_id: { type: 'string' },
    task_revision: { type: 'integer' },
    cancellation: { type: 'string' },
    accepted_version: { type: 'integer' },
    closed_version: { type: 'integer' },
    accepted: { type: 'boolean' },
    accepted_at: { type: 'number' },
    closed: { type: 'boolean' },
    closed_at: { type: 'number' },
    question: { type: 'string' },
    cancelled: { type: 'boolean' },
    task_returns: { type: 'array', items: { type: 'object' } },
    open_tasks: { type: 'array', items: { type: 'object' } },
    task_blocks: { type: 'array', items: { type: 'object' } },
    task_claim: { type: 'object' },
    failure_kind: { type: 'string' },
    delegation_ids: { type: 'array', items: { type: 'string' } },
    confirmed: { type: 'array', items: { type: 'object' } },
    retention: { type: 'object' },
    watchdog: { type: 'object' },
    stop_requested_by: { type: 'string' },
    stop_escalated_at: { type: 'number' },
    stop_escalated_execution_id: { type: 'string' },
    reclaimed_total: { type: 'integer' },
    recovery: { type: 'object' },
    recovery_run_id: { type: 'string' },
    recovery_category: { type: 'string' },
    capabilities: { type: 'object' },
    notices: { type: 'array', items: { type: 'object' } },
    recovery_status: { type: 'object' },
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
  if (value.queue_reason !== undefined) lines.push(`Queue reason: ${value.queue_reason}${value.converted_to_background === true ? ' (converted to background)' : ''}.`)
  if (value.member_name !== undefined) lines.push(`Member: ${value.member_name}.`)
  if (value.child_session_id !== undefined) lines.push(`Child session: ${value.child_session_id}.`)
  if (value.execution_id !== undefined) lines.push(`Execution: ${value.execution_id}.`)
  if (value.warning !== undefined) lines.push(`Warning: ${value.warning}`)
  if (value.preset_protection === true) lines.push(`Cold-resume: protected by preset ${value.preset_id ?? '(derived)'} (fails closed if the plugin unloads).`)
  else if (value.preset_state === 'unprotected' && value.preset_unprotected_reason !== undefined) lines.push(`Cold-resume: NOT protected (${value.preset_unprotected_reason}).`)
  if (value.fork_protection_warning !== undefined) lines.push(`Fork warning: ${value.fork_protection_warning}`)
  if (value.error_code !== undefined) lines.push(`Error: ${value.error_code}${value.error !== undefined ? ` - ${value.error}` : ''}.`)
  if (value.result_version !== undefined) lines.push(`Result: ${value.outcome ?? 'unknown'} (version ${value.result_version}${value.stop_reason !== undefined ? `, ${value.stop_reason}` : ''}).`)
  if (value.task_claim !== undefined) lines.push(`Task claim: ${value.task_claim.state}${value.task_claim.code !== undefined ? ` (${value.task_claim.code})` : ''}${value.task_claim.persistence !== undefined ? `; persistence ${value.task_claim.persistence}` : ''}.`)
  for (const item of value.task_returns ?? []) {
    lines.push(`Task return ${item.taskId}: ${item.outcome}${item.reason !== undefined ? ` - ${item.reason}` : ''}.`)
  }
  if ((value.open_tasks ?? []).length > 0) {
    lines.push(`Still in progress and owned by the member (not auto-completed or returned): ${value.open_tasks.map(task => task.taskId).join(', ')}.`)
  }
  if (value.question !== undefined) lines.push(`Question for the Lead:\n${value.question}`)
  if (value.summary !== undefined) lines.push(`Summary:\n${value.summary}`)
  if (value.diagnostic !== undefined) lines.push(`Diagnostic:\n${value.diagnostic}`)
  lines.push(value.message)
  return [{ type: 'text', text: boundText(lines.join('\n'), LIMITS.RENDER_MAX) }]
}

function renderDelegationLine(item) {
  const parts = [`${item.delegation_id}: ${item.status} (next: ${item.next_actor})`]
  if (item.member_name !== undefined) parts.push(`member ${item.member_name}`)
  if (item.child_session_id !== undefined) parts.push(`session ${item.child_session_id}`)
  if (item.execution_id !== undefined) parts.push(`execution ${item.execution_id}`)
  if (item.next_step !== undefined && item.next_step !== '') parts.push(item.next_step)
  if ((item.open_tasks ?? []).length > 0) parts.push(`open tasks: ${item.open_tasks.map(task => task.taskId).join(', ')}`)
  return parts.join('; ')
}

function renderRetentionLines(retention) {
  if (retention === undefined || retention === null) return []
  const lines = [`Retention: ${retention.state}`]
  if (retention.remaining_lead_steps !== undefined && retention.remaining_lead_steps !== null) {
    lines[0] += `; ${retention.remaining_lead_steps} more Lead step(s) of the minimum ${retention.min_lead_steps ?? 0} outstanding`
  }
  if (retention.reviewed === true) lines[0] += `; reviewed by ${retention.review_kind ?? 'lead'}`
  else lines[0] += '; the Lead must accept or close it'
  lines[0] += '.'
  return lines
}

function renderWatchdogLines(watchdog, view) {
  if (watchdog === undefined || watchdog === null) return []
  const lines = []
  if (watchdog.alert !== undefined) {
    lines.push(`Watchdog alert: ${watchdog.alert.kind}${watchdog.alert.tool !== undefined ? ` (${watchdog.alert.tool})` : ''}; one alert per anomaly until real progress.`)
  }
  if (watchdog.wait !== undefined) lines.push(`Watchdog excluded wait: ${watchdog.wait}.`)
  if (view?.stop_requested_by === 'watchdog') lines.push('The Watchdog requested this stop; it is not end evidence by itself.')
  if (watchdog.stop_escalated_at !== undefined) lines.push(`Stop escalation reminder sent at ${watchdog.stop_escalated_at}; it is not end evidence.`)
  return lines
}

function renderPresetLines(view) {
  if (view === undefined || view === null) return []
  const lines = []
  if (view.preset_protection === true) lines.push(`Cold-resume: protected by preset ${view.preset_id ?? '(derived)'} (fails closed if the plugin unloads).`)
  else if (view.preset_state === 'unprotected' && view.preset_unprotected_reason !== undefined) lines.push(`Cold-resume: NOT protected (${view.preset_unprotected_reason}).`)
  if (view.fork_protection_warning !== undefined) lines.push(`Fork warning: ${view.fork_protection_warning}`)
  return lines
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
      if (value.delegation.task_claim !== undefined) {
        lines.push(`Task claim: ${value.delegation.task_claim.state}${value.delegation.task_claim.code !== undefined ? ` (${value.delegation.task_claim.code})` : ''}.`)
      }
      for (const item of value.delegation.task_returns ?? []) {
        lines.push(`Task return ${item.taskId}: ${item.outcome}${item.reason !== undefined ? ` - ${item.reason}` : ''}.`)
      }
      for (const block of value.delegation.task_blocks ?? []) {
        lines.push(`Blocked old work on ${block.taskId}: ${block.reason}.`)
      }
      lines.push(...renderRetentionLines(value.delegation.retention))
      lines.push(...renderWatchdogLines(value.delegation.watchdog, value.delegation))
      lines.push(...renderPresetLines(value.delegation))
    } else {
      lines.push(`${value.total ?? 0} active delegation(s)${value.truncated === true ? `, showing ${value.delegations?.length ?? 0}` : ''}${value.reclaimed_total !== undefined ? `; ${value.reclaimed_total} logically reclaimed` : ''}:`)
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
    if (value.accepted === true) lines.push(`Accepted: result version ${value.accepted_version ?? 'unknown'}${value.accepted_at !== undefined ? ` at ${value.accepted_at}` : ''}.`)
    if (value.closed === true) lines.push(`Closed: result version ${value.closed_version ?? 'unknown'}${value.closed_at !== undefined ? ` at ${value.closed_at}` : ''}.`)
    if (value.task_claim !== undefined) lines.push(`Task claim: ${value.task_claim.state}${value.task_claim.code !== undefined ? ` (${value.task_claim.code})` : ''}.`)
    for (const item of value.task_returns ?? []) {
      lines.push(`Task return ${item.taskId}: ${item.outcome}${item.reason !== undefined ? ` - ${item.reason}` : ''}.`)
    }
    if ((value.open_tasks ?? []).length > 0) {
      lines.push(`Still in progress and owned by the member (not auto-completed or returned): ${value.open_tasks.map(task => task.taskId).join(', ')}.`)
    }
    for (const block of value.task_blocks ?? []) {
      lines.push(`Blocked old work on ${block.taskId}: ${block.reason}.`)
    }
    lines.push(...renderRetentionLines(value.retention))
    lines.push(...renderWatchdogLines(value.watchdog, value))
    lines.push(...renderPresetLines(value))
  } else if (value.action === 'handoff') {
    lines.push(`Handoff: ${value.state}; delegation ${value.delegation_id}, status ${value.status}, execution ${value.execution_id ?? 'unknown'}.`)
    if (value.question !== undefined) lines.push(`Question for the Lead:\n${value.question}`)
  } else if (value.action === 'resume') {
    lines.push(`Resume: ${value.state}; delegation ${value.delegation_id}, status ${value.status}, execution ${value.execution_id ?? 'unknown'}.`)
    if (value.child_session_id !== undefined) lines.push(`Child session: ${value.child_session_id}.`)
    if (value.queue_reason !== undefined) lines.push(`Queue reason: ${value.queue_reason}.`)
    if (value.frozen_reason !== undefined) lines.push(`Frozen reason: ${value.frozen_reason}${value.frozen_detail !== undefined ? ` - ${value.frozen_detail}` : ''}.`)
  } else if (value.action === 'cancel') {
    lines.push(`Cancel: ${value.state}${value.cancellation !== undefined ? ` (${value.cancellation})` : ''}; delegation ${value.delegation_id} is ${value.status}.`)
  } else if (value.action === 'stop') {
    lines.push(`Stop: ${value.state}; delegation ${value.delegation_id} is ${value.status} for execution ${value.execution_id ?? 'unknown'}.`)
  } else if (value.action === 'accept') {
    lines.push(`Accept: ${value.state}; delegation ${value.delegation_id} is ${value.status}, result version ${value.accepted_version ?? value.result_version ?? 'unknown'}.`)
    if (value.status === 'reclaimed') lines.push('The minimum retention had already elapsed, so the delegation is now logically reclaimed; its native session and history remain.')
  } else if (value.action === 'close') {
    lines.push(`Close: ${value.state}; delegation ${value.delegation_id} is ${value.status}, result version ${value.closed_version ?? value.result_version ?? 'unknown'}${value.stop_reason !== undefined ? `, failure ${value.stop_reason}` : ''}.`)
    if (value.status === 'reclaimed') lines.push('The minimum retention had already elapsed, so the closed delegation is now logically reclaimed; its native session, failure and history remain.')
    if (value.diagnostic !== undefined) lines.push(`Failure diagnostic:\n${value.diagnostic}`)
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
      + 'When the tree has no free subagent slot or the bound team task dependencies are incomplete, the request is persisted and queued per tree (new delegations and cold resumes share one ready FIFO); it is never silently dropped or failed for capacity. '
      + 'A queued Fork inherits the Lead conversation history at its actual start, so queued time may add history; a Fork is never converted to Spawn. '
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
      + 'cancel revokes a queued (unstarted) request, stop targets one execution and is not end evidence, resume continues the same child session (or confirms a frozen queued request without a message, re-queueing it with a new ready time), handoff is the only subagent action, and accept/close govern results. '
      + 'Queueing, waiting and freezing are visible through status; a frozen request needs the Lead\'s explicit resume confirmation after its condition recovers. '
      + 'A task-bound member claims its task under its own identity before business tools work; a confirmed terminal failure (error, refusal, max-tokens, step-budget-exhausted, or a Watchdog-confirmed stop) attempts an itemized, CAS-protected return of the failed member\'s in-progress tasks (including third-party members), reported through result/status as task_returns; a normal end only reminds the Lead about still in-progress tasks and never auto-completes or returns them.',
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
      return service.control(input, caller, exec)
    },
  }

  return { agentTool, controlTool }
}

// Exported for tests that assert the published parameter contract.
export { AGENT_PARAMETERS, AGENT_OUTPUT_SCHEMA, CONTROL_PARAMETERS, CONTROL_OUTPUT_SCHEMA }
