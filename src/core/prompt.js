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
  }
  return parts.join('\n\n')
}

/**
 * Prompt for an explicit continuation (handoff reply or cold resume) of an
 * existing child session. The role instructions are re-appended as context;
 * the Lead's decision, when present, is last.
 * @param {{ instructions?: string }} role - latest resolved role definition.
 * @param {{ delegationId: string, executionId: string, question?: string|null }} record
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
  return parts.join('\n\n')
}
