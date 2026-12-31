/**
 * Role catalog for the built-in general-purpose role. T02 replaces the
 * discovery providers with project/user Markdown and trust; the core only
 * depends on the small `roles` port (`list`, `get`) and a bounded view.
 */
import { boundText, LIMITS } from '../shared/text.js'

/** Built-in role; always available and never replaceable by a file. */
export const GENERAL_PURPOSE = Object.freeze({
  name: 'general-purpose',
  description: 'General-purpose subagent for any delegated work the Lead wants to offload.',
  source: 'builtin',
  available: true,
  trust: Object.freeze({ state: 'builtin', ref: null }),
  instructions: '',
})

/**
 * Build the role port. `extra` lets later tickets inject discovered roles;
 * the built-in name always wins.
 *
 * @param {readonly object[]} [extra] - additional role definitions.
 */
export function createRoleCatalog(extra = []) {
  const roles = [GENERAL_PURPOSE, ...extra.filter(role => role.name !== GENERAL_PURPOSE.name)]
  return {
    async list() {
      return roles
    },
    async get(name) {
      return roles.find(role => role.name === name)
    },
  }
}

/** Bounded model-facing view of one role (never the full instructions). */
export function roleView(role) {
  return {
    name: role.name,
    description: boundText(role.description ?? '', LIMITS.ROLE_DESCRIPTION_MAX),
    source: role.source,
    available: role.available !== false,
  }
}
