/**
 * Role authority vocabulary shared by discovery, trust comparison and runtime
 * enforcement. Pure core: just names and set operations.
 */

/** Tools a subagent may always use for minimal collaboration, outside the business whitelist. */
export const COLLABORATION_TOOL_NAMES = Object.freeze([
  'send_message',
  'list_agents',
  'wait_agent',
  'team_task_list',
  'team_task_get',
])

/** Native board mutation tool that stays hidden unless a member is bound to its task. */
export const TASK_TOOL_UPDATE_NAME = 'team_task_update'

/** Board actions a bound member may perform on its own authorized task. */
export const AUTHORIZED_TASK_ACTIONS = Object.freeze(['complete'])

/** Management authority a role can never grant and a subagent can never hold. */
export const MANAGEMENT_TOOL_NAMES = Object.freeze([
  'Agent',
  'AgentControl',
  'interrupt_agent',
  'subagent',
  'subagent_fork',
  'team_task_create',
  TASK_TOOL_UPDATE_NAME,
])

/**
 * Tools a managed subagent can never call. `AgentControl` is deliberately not
 * here: T03's handoff path keeps it visible for a subagent, and the service
 * enforces per-action caller scope (only a subagent's own handoff is allowed).
 */
export const SUBAGENT_DENIED_TOOL_NAMES = Object.freeze([
  'Agent',
  'interrupt_agent',
  'team_task_create',
  TASK_TOOL_UPDATE_NAME,
  'subagent',
  'subagent_fork',
])

/** The model-facing skill loader; governed by the role's `skills` scope, not `tools`. */
export const SKILL_TOOL_NAME = 'skill'

/** Names a role file may mention without them counting as business tools. */
export const NON_BUSINESS_TOOL_NAMES = Object.freeze([
  ...COLLABORATION_TOOL_NAMES,
  SKILL_TOOL_NAME,
  ...MANAGEMENT_TOOL_NAMES,
])

export function isBusinessToolName(name) {
  return !NON_BUSINESS_TOOL_NAMES.includes(name)
}

export function isCollaborationToolName(name) {
  return COLLABORATION_TOOL_NAMES.includes(name)
}

export function isManagementToolName(name) {
  return MANAGEMENT_TOOL_NAMES.includes(name)
}

function toSet(names) {
  return names === null || names === undefined ? null : new Set(names)
}

/**
 * Intersect a permission grant captured at execution start with the latest
 * role scope. `null` means "all host business tools/skills" (inherit).
 * @param {{ mode: string, names: Set<string>|null }} granted
 * @param {{ mode: string, names: Set<string>|null }} latest
 * @returns {Set<string>|null} effective set, or null for the full host catalog.
 */
export function intersectPermission(granted, latest) {
  const a = granted.mode === 'inherit' ? null : toSet(granted.names)
  const b = latest.mode === 'inherit' ? null : toSet(latest.names)
  if (a === null && b === null) return null
  if (a === null) return new Set(b)
  if (b === null) return new Set(a)
  return new Set([...a].filter(name => b.has(name)))
}

/** Whether a business tool name is within an effective permission set. */
export function permissionAllows(effectiveSet, name) {
  return effectiveSet === null || effectiveSet.has(name)
}

/** Whether a skill name is within an effective permission set. */
export function skillAllows(effectiveSet, name) {
  return effectiveSet === null || effectiveSet.has(name)
}

/** Intersection of two concrete name sets. */
export function intersectSet(left, right) {
  return new Set([...left].filter(name => right.has(name)))
}

/** Model-invocable skill names from a host catalog summary list. */
export function catalogSkillNames(knownSkills) {
  return (knownSkills ?? [])
    .filter(skill => skill?.invocation?.modelInvocable !== false)
    .map(skill => skill.name)
}
