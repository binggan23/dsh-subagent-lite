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
