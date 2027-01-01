/**
 * Agent and AgentControl argument validation. Validation runs before any
 * storage write or host action, so every rejection leaves no side effects.
 */
import { LiteError } from './errors.js'
import { LIMITS } from '../shared/text.js'
import { LIFETIMES } from './model.js'

const AGENT_FIELDS = new Set([
  'role', 'lifetime', 'task', 'task_id', 'name', 'inherit_context', 'run_in_background', 'model', 'thinking',
])

const NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u

/** All AgentControl actions the public contract defines. */
export const CONTROL_ACTIONS = ['roles', 'status', 'cancel', 'stop', 'resume', 'handoff', 'accept', 'close', 'result']

/** Actions this build implements. */
export const IMPLEMENTED_CONTROL_ACTIONS = ['roles', 'status', 'cancel', 'stop', 'resume', 'handoff', 'accept', 'close', 'result']

const CONTROL_FIELDS = new Set(['action', 'delegation_id', 'delegation_ids', 'execution_id', 'result_version', 'question', 'message', 'confirm'])

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate and normalize Agent arguments.
 * @param {unknown} raw - model-supplied arguments.
 * @returns normalized arguments.
 * @throws {LiteError} with an actionable message and stable code.
 */
export function validateAgentArgs(raw) {
  if (!isRecord(raw)) {
    throw new LiteError('INVALID_ARGUMENT', 'Agent expects an object of arguments: role, lifetime, and task and/or task_id.')
  }
  for (const key of Object.keys(raw)) {
    if (!AGENT_FIELDS.has(key)) {
      throw new LiteError('INVALID_ARGUMENT', `Unknown field ${JSON.stringify(key)} for Agent. Supported fields: ${[...AGENT_FIELDS].join(', ')}.`)
    }
  }

  if (typeof raw.role !== 'string' || raw.role.trim() === '') {
    throw new LiteError('INVALID_ARGUMENT', 'role is required. Pick a role name; use AgentControl {"action":"roles"} to list available roles (general-purpose is always available).')
  }
  const role = raw.role.trim()

  if (raw.lifetime === undefined || raw.lifetime === null || raw.lifetime === '') {
    throw new LiteError('INVALID_ARGUMENT', "lifetime is required: specify 'temporary' (one-off work) or 'persistent' (keep the child session for follow-up).")
  }
  if (!LIFETIMES.includes(raw.lifetime)) {
    throw new LiteError('INVALID_ARGUMENT', `lifetime ${JSON.stringify(raw.lifetime)} is not valid; use 'temporary' or 'persistent'.`)
  }
  const lifetime = raw.lifetime

  let taskText = null
  if (raw.task !== undefined) {
    if (typeof raw.task !== 'string') {
      throw new LiteError('INVALID_ARGUMENT', 'task must be a string containing the work description.')
    }
    const trimmed = raw.task.trim()
    if (trimmed === '') {
      throw new LiteError('INVALID_ARGUMENT', 'task must be a non-empty work description; omit task only when task_id is provided.')
    }
    if (raw.task.length > LIMITS.TASK_TEXT_MAX) {
      throw new LiteError('INVALID_ARGUMENT', `task is too long (${raw.task.length} characters); keep it under ${LIMITS.TASK_TEXT_MAX} characters.`)
    }
    taskText = raw.task
  }

  let taskId = null
  if (raw.task_id !== undefined) {
    if (typeof raw.task_id !== 'string' || raw.task_id.trim() === '') {
      throw new LiteError('INVALID_ARGUMENT', 'task_id must be a non-empty team task id such as "task-3".')
    }
    taskId = raw.task_id.trim()
  }
  if (taskText === null && taskId === null) {
    throw new LiteError('INVALID_ARGUMENT', 'A work goal is required: provide task (work description) and/or task_id (a team task id in this tree). Nothing was started.')
  }

  let name = null
  if (raw.name !== undefined) {
    if (typeof raw.name !== 'string' || !NAME_PATTERN.test(raw.name) || raw.name === 'lead') {
      throw new LiteError('INVALID_MEMBER_NAME', `Invalid member name ${JSON.stringify(raw.name)}. Use 1-32 lower-case letters, digits, or hyphens starting with a letter, and not "lead"; omit name to let DSH choose one.`)
    }
    name = raw.name
  }

  for (const field of ['inherit_context', 'run_in_background']) {
    if (raw[field] !== undefined && typeof raw[field] !== 'boolean') {
      throw new LiteError('INVALID_ARGUMENT', `${field} must be true or false.`)
    }
  }
  let model = null
  if (raw.model !== undefined && raw.model !== null) {
    if (typeof raw.model !== 'string' || raw.model.trim() === '' || /\s/u.test(raw.model.trim())) {
      throw new LiteError('INVALID_MODEL_FORMAT', `model ${JSON.stringify(raw.model)} is invalid. Use "provider/model" (for example "openai/gpt-5") or a plain model id resolved against the current provider.`)
    }
    const trimmed = raw.model.trim()
    const slash = trimmed.indexOf('/')
    if (slash !== -1 && (slash === 0 || slash === trimmed.length - 1 || trimmed.slice(slash + 1).startsWith('/'))) {
      throw new LiteError('INVALID_MODEL_FORMAT', `model ${JSON.stringify(raw.model)} is invalid. Use "provider/model" with both parts non-empty.`)
    }
    model = trimmed
  }
  let thinking = null
  if (raw.thinking !== undefined && raw.thinking !== null) {
    if (typeof raw.thinking !== 'string' || raw.thinking.trim() === '' || /\s/u.test(raw.thinking.trim())) {
      throw new LiteError('INVALID_THINKING', `thinking ${JSON.stringify(raw.thinking)} is invalid; use a model reasoning effort id such as "low", "medium", or "high".`)
    }
    thinking = raw.thinking.trim()
  }

  return {
    role,
    lifetime,
    task: { text: taskText, teamTaskId: taskId },
    name,
    inheritContext: raw.inherit_context === true,
    runInBackground: raw.run_in_background !== false,
    model,
    thinking,
  }
}

/**
 * Validate and normalize AgentControl arguments.
 * @param {unknown} raw - model-supplied arguments.
 * @returns normalized control request.
 * @throws {LiteError} with an actionable message and stable code.
 */
export function validateControlArgs(raw) {
  if (!isRecord(raw)) {
    throw new LiteError('INVALID_ARGUMENT', `AgentControl expects an object with an action (${CONTROL_ACTIONS.join(', ')}).`)
  }
  for (const key of Object.keys(raw)) {
    if (!CONTROL_FIELDS.has(key)) {
      throw new LiteError('INVALID_ARGUMENT', `Unknown field ${JSON.stringify(key)} for AgentControl. Supported fields: ${[...CONTROL_FIELDS].join(', ')}.`)
    }
  }
  if (typeof raw.action !== 'string' || raw.action === '') {
    throw new LiteError('INVALID_ARGUMENT', `action is required. Use one of: ${CONTROL_ACTIONS.join(', ')}.`)
  }
  if (!CONTROL_ACTIONS.includes(raw.action)) {
    throw new LiteError('INVALID_ACTION', `Unknown AgentControl action ${JSON.stringify(raw.action)}. Use one of: ${CONTROL_ACTIONS.join(', ')}. Nothing was changed.`)
  }
  let delegationId
  if (raw.delegation_id !== undefined) {
    if (typeof raw.delegation_id !== 'string' || raw.delegation_id.trim() === '') {
      throw new LiteError('INVALID_ARGUMENT', 'delegation_id must be a non-empty string such as "d-1".')
    }
    delegationId = raw.delegation_id.trim()
  }
  let executionId
  if (raw.execution_id !== undefined) {
    if (typeof raw.execution_id !== 'string' || raw.execution_id.trim() === '') {
      throw new LiteError('INVALID_ARGUMENT', 'execution_id must be a non-empty string such as "r-1-1".')
    }
    executionId = raw.execution_id.trim()
  }
  let resultVersion
  if (raw.result_version !== undefined) {
    if (!Number.isInteger(raw.result_version) || raw.result_version < 0) {
      throw new LiteError('INVALID_ARGUMENT', 'result_version must be a non-negative integer.')
    }
    resultVersion = raw.result_version
  }
  let question
  if (raw.question !== undefined) {
    if (typeof raw.question !== 'string') {
      throw new LiteError('INVALID_ARGUMENT', 'question must be a string.')
    }
    question = raw.question
  }
  let message
  if (raw.message !== undefined) {
    if (typeof raw.message !== 'string') {
      throw new LiteError('INVALID_ARGUMENT', 'message must be a string containing the Lead reply or new instruction.')
    }
    message = raw.message
  }
  let delegationIds
  if (raw.delegation_ids !== undefined) {
    if (raw.action !== 'resume') {
      throw new LiteError('INVALID_ARGUMENT', 'delegation_ids is only valid for AgentControl action "resume" (batch-confirm provably-unstarted requests after a restart).')
    }
    if (!Array.isArray(raw.delegation_ids) || raw.delegation_ids.length === 0) {
      throw new LiteError('INVALID_ARGUMENT', 'delegation_ids must be a non-empty array of delegation ids such as ["d-1","d-2"].')
    }
    if (raw.delegation_ids.length > 100) {
      throw new LiteError('INVALID_ARGUMENT', 'delegation_ids is limited to 100 ids per batch.')
    }
    if (delegationId !== undefined) {
      throw new LiteError('INVALID_ARGUMENT', 'Use either delegation_id or delegation_ids for resume, not both.')
    }
    if ((typeof raw.message === 'string' && raw.message.trim() !== '') || (typeof raw.question === 'string' && raw.question.trim() !== '')) {
      throw new LiteError('INVALID_ARGUMENT', 'Batch confirmation (delegation_ids) only confirms provably-unstarted requests and accepts no message or question.')
    }
    delegationIds = []
    for (const id of raw.delegation_ids) {
      if (typeof id !== 'string' || id.trim() === '') {
        throw new LiteError('INVALID_ARGUMENT', 'delegation_ids must contain non-empty delegation id strings.')
      }
      if (!delegationIds.includes(id.trim())) delegationIds.push(id.trim())
    }
  }
  let confirm
  if (raw.confirm !== undefined) {
    if (typeof raw.confirm !== 'boolean') {
      throw new LiteError('INVALID_ARGUMENT', 'confirm must be true or false (it confirms an individually verified recovery record).')
    }
    if (raw.action !== 'resume') {
      throw new LiteError('INVALID_ARGUMENT', 'confirm is only valid for AgentControl action "resume".')
    }
    confirm = raw.confirm
  }
  return { action: raw.action, delegationId, delegationIds, executionId, resultVersion, question, message, confirm }
}
