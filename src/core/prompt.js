/**
 * Build the native prompt for a delegation. The role instructions (when the
 * role supplies them, T02) are appended to the host's instructions; the task
 * text is always last so the child sees the concrete work order.
 */

/**
 * @param {{ instructions?: string }} role - resolved role definition.
 * @param {{ text: string|null, teamTaskId: string|null }} task - work goal.
 * @returns prompt text; non-empty because validation requires a goal.
 */
export function buildPromptText(role, task) {
  const parts = []
  const instructions = typeof role?.instructions === 'string' ? role.instructions.trim() : ''
  if (instructions !== '') parts.push(instructions)
  if (task.text !== null) parts.push(task.text)
  if (task.teamTaskId !== null) {
    parts.push(task.text === null
      ? `Work on team task ${task.teamTaskId}.`
      : `Team task: ${task.teamTaskId}`)
    parts.push(`Lite claims team task ${task.teamTaskId} for you before any business tool becomes available. Business tools and skills stay blocked until that native claim is confirmed; if the claim cannot be confirmed, no business work may run. Complete only after all business work is finished: read the latest revision with team_task_get and call team_task_update with action "complete" on ${task.teamTaskId}. That is the only board action allowed for this task; completing it ends business-tool access for this execution.`)
  }
  return parts.join('\n\n')
}

/**
 * Prompt for an explicit continuation (handoff reply or cold resume) of an
 * existing child session. The role instructions are re-appended as context;
 * the Lead's decision, when present, is last.
 * @param {{ instructions?: string }} role - latest resolved role definition.
 * @param {{ delegationId: string, executionId: string, question?: string|null, taskId?: string|null }} record
 * @param {string|null} message - Lead decision or new instruction.
 */
export function buildContinuationPrompt(role, record, message) {
  const parts = []
  const instructions = typeof role?.instructions === 'string' ? role.instructions.trim() : ''
  if (instructions !== '') parts.push(instructions)
  const question = typeof record?.question === 'string' ? record.question.trim() : ''
  if (question !== '') parts.push(`Your earlier question handed to the Lead:\n${question}`)
  const text = typeof message === 'string' ? message.trim() : ''
  if (text !== '') parts.push(`Lead decision or new instruction:\n${text}`)
  parts.push(`Continue the same delegation ${record?.delegationId ?? 'unknown'} in this session (new execution ${record?.executionId ?? 'unknown'}). This is a new execution of the existing work; the previous execution ended.`)
  if (typeof record?.taskId === 'string' && record.taskId !== '') {
    parts.push(`This execution is bound to team task ${record.taskId}. The native task ownership is re-checked before any business tool; if the task is no longer owned by you, business work is blocked and reported. Only completing ${record.taskId} is allowed through team_task_update, and only after all business work is finished.`)
  }
  return parts.join('\n\n')
}
