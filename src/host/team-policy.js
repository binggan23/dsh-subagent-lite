/**
 * The Agent Teams policy text managed mode shows instead of the native one.
 *
 * `@deepseek-ai/dsh-tool-agent-team` registers one global `team:policy` prompt
 * section whose text tells the model to use names returned by `subagent` /
 * `subagent_fork` as task owners. Managed mode disables both creation tools, so
 * that sentence is stale and points at tools the model cannot call.
 *
 * DSH resolves prompt sections per scope: `visibleLayers = [global, ...scope
 * layers]` and a later layer replaces an earlier one of the same name, so a
 * section registered on an Agent's own scope overrides the global section for
 * that Agent. Managed mode therefore registers this text as `team:policy` on
 * every managed Agent's scope, mirroring the native registration exactly (same
 * order, same retirement, empty text when Teams is not enabled for the Agent)
 * and changing only the stale sentence.
 */

/** The one stale native sentence managed mode corrects. */
export const NATIVE_OWNER_SENTENCE = 'Use the names returned by subagent, subagent_fork, or list_agents as owner when assigning or filtering shared tasks.'

/** The sentence the model must read instead while managed mode owns creation. */
export const MANAGED_OWNER_SENTENCE = 'Use the `member_name` returned by `Agent`, a name from `list_agents`, or an existing task\'s owner when assigning or filtering shared tasks.'

/**
 * The native `TEAM_POLICY` text with its one stale sentence corrected. Every
 * other line is preserved verbatim; `tests/b2-team-policy.test.js` guards the
 * correspondence against the installed native source.
 */
export const MANAGED_TEAM_POLICY = `Agent Teams is available in this session.

The Team Lead and all teammates share the same working directory and filesystem. Edits are immediately visible to every member. Split write work into disjoint scopes, record expected write scopes on shared tasks, and use task dependencies when work must be ordered. Write-scope overlap is advisory, not a lock.

${MANAGED_OWNER_SENTENCE} The root can reassign tasks to itself or any continuable descendant; other agents claim ready tasks themselves. Shared-task workflow is list, get, claim with the current revision, perform the work, then complete. Task readiness never starts an owner. The root agent must wait for required teammates before giving the final answer.

Task changes do not end wait_agent calls, add inbox messages, or start idle agents. Use send_message when another agent needs to act on a task.`

/** Section name owned by the native plugin; a same-name Agent-scope section overrides it. */
export const TEAM_POLICY_SECTION = 'team:policy'

/** The native section's retirement notice, kept identical so retirement reads the same. */
export const TEAM_POLICY_RETIREMENT = 'The shared task board is no longer available. Its instructions no longer apply.'

/** Fallback order when the host cannot report the canonical TEAM_POLICY placement. */
export const TEAM_POLICY_FALLBACK_ORDER = 600

/**
 * Read the canonical TEAM_POLICY section order from the host, falling back to
 * the documented constant when the service cannot answer.
 * @param {object|undefined} systemPrompt - host `systemPrompt` service.
 * @returns {number} the section order to register with.
 */
export function teamPolicyOrder(systemPrompt) {
  try {
    if (typeof systemPrompt?.getSectionOrder === 'function') {
      const order = systemPrompt.getSectionOrder('TEAM_POLICY')
      if (Number.isFinite(order)) return order
    }
  } catch {
    // A host that cannot answer keeps the documented placement.
  }
  return TEAM_POLICY_FALLBACK_ORDER
}

/**
 * Whether Agent Teams is enabled for one Agent, mirroring the native predicate
 * exactly: no Agent, no service or a missing live root all render nothing, and
 * an independently resumed child without a live root throws UNAUTHORIZED and
 * must not fail the prompt assembly.
 * @param {object|undefined} ctx - the context to read the service from.
 * @param {object|undefined} agent - the Agent whose mode is read.
 * @returns {boolean} whether the policy text applies to this Agent.
 */
export function teamsEnabledFor(ctx, agent) {
  if (agent === undefined || agent === null) return false
  let teams
  try {
    teams = typeof ctx?.get === 'function' ? ctx.get('agentTeams') : ctx?.agentTeams
  } catch {
    return false
  }
  if (teams === undefined || teams === null || typeof teams.isEnabled !== 'function') return false
  try {
    return teams.isEnabled(agent) === true
  } catch {
    return false
  }
}

/**
 * The text this section contributes for one Agent: the corrected policy while
 * Teams is enabled, otherwise nothing (the native contract).
 * @param {object|undefined} ctx - the context to read the service from.
 * @param {object|undefined} agent - the Agent whose mode is read.
 * @returns {string} the section text, possibly empty.
 */
export function managedTeamPolicyText(ctx, agent) {
  return teamsEnabledFor(ctx, agent) ? MANAGED_TEAM_POLICY : ''
}
