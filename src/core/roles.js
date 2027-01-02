/**
 * Role catalog: built-in `general-purpose`, project/user Markdown discovery,
 * project-vs-user precedence, trust evaluation and the bounded model-facing
 * view.
 *
 * Trust rules (binding contract; canonicalization documented in README):
 * - A project role is effective only while a stored approval matches the
 *   exact authorization fingerprint: tools/skills/preload scope + model +
 *   thinking + max_steps + normalized body. Description and body formatting
 *   are excluded so display-only or formatting-only edits do not re-ask.
 * - A previous approval is carried forward automatically only when the new
 *   scope is a strict narrowing of the approved scope (tool set subset, skill
 *   set subset, preload subset, body unchanged, same model provider/route and
 *   thinking). Anything else is `stale` and needs the user again.
 * - `general-purpose` is built in, always available, and any same-name file is
 *   diagnosed and ignored.
 */
import { boundText, LIMITS } from '../shared/text.js'
import { TABLES, createTrustRecord, trustKey } from './model.js'
import {
  authorizationFingerprint,
  bodyDigest,
  normalizeBody,
  parseRoleFile,
  roleScopeOf,
  scopeDigest,
  BUILTIN_ROLE_NAME,
} from './role-file.js'
import { MANAGEMENT_TOOL_NAMES, isBusinessToolName } from './authority.js'

/** Built-in role; always available and never replaceable by a file. */
export const GENERAL_PURPOSE = Object.freeze({
  name: BUILTIN_ROLE_NAME,
  description: 'General-purpose subagent for any delegated work the Lead wants to offload.',
  source: 'builtin',
  available: true,
  effective: true,
  trust: 'builtin',
  preload_skills: Object.freeze([]),
  model: null,
  thinking: null,
  max_steps: null,
  scopeDigest: null,
  scope: Object.freeze({
    tools: Object.freeze({ mode: 'inherit', names: null }),
    skills: Object.freeze({ mode: 'inherit', names: null }),
    preload: Object.freeze([]),
    model: null,
    thinking: null,
    maxSteps: null,
    skillSources: Object.freeze({}),
  }),
  instructions: '',
  fingerprint: null,
})

function sortRoles(list) {
  return [...list].sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source))
}

/**
 * Compare a previously trusted scope with the current one.
 * @returns {'same'|'narrowing'|'sensitive'}
 */
export function classifyScopeChange(approved, current, approvedBody, currentBody) {
  if (approvedBody !== currentBody) return 'sensitive'
  if (approved.model !== current.model || approved.thinking !== current.thinking) return 'sensitive'
  if (approved.maxSteps !== current.maxSteps) {
    // A lower (or newly introduced) step budget narrows the run; removing it
    // or raising it widens the authorization scope.
    if (current.maxSteps === null) return 'sensitive'
    if (approved.maxSteps !== null && current.maxSteps > approved.maxSteps) return 'sensitive'
  }
  if (scopeDigest(approved.skillSources ?? {}) !== scopeDigest(current.skillSources ?? {})) return 'sensitive'

  const narrowing = (before, after) => {
    if (before.mode === 'inherit') return true
    if (after.mode === 'inherit') return false
    return after.names.every(name => before.names.includes(name))
  }
  if (!narrowing(approved.tools, current.tools)) return 'sensitive'
  if (!narrowing(approved.skills, current.skills)) return 'sensitive'
  if (!current.preload.every(name => approved.preload.includes(name))) return 'sensitive'
  return scopeDigest(approved) === scopeDigest(current) ? 'same' : 'narrowing'
}

function skillFacts(knownSkills) {
  const byName = new Map()
  for (const skill of knownSkills ?? []) {
    if (skill === null || typeof skill !== 'object' || typeof skill.name !== 'string') continue
    byName.set(skill.name, {
      name: skill.name,
      source: skill.source ?? 'unknown',
      modelInvocable: skill.invocation?.modelInvocable !== false,
    })
  }
  return byName
}

/**
 * Validate catalog references of one structurally valid role and build its
 * normalized authorization scope.
 * @returns {{ ok: true, scope: object } | { ok: false, message: string }}
 */
function validateCatalogReferences(role, { knownTools, knownSkills }) {
  // `null` means the host tool scope could not be read (no live agent for the
  // project); it is not the same as "no business tools exist". A role with an
  // explicit tool list cannot be validated then and stays unavailable with a
  // diagnosable reason instead of claiming every tool name is unknown.
  const toolNames = Array.isArray(knownTools) ? new Set(knownTools) : null
  if (role.tools !== undefined && role.tools !== 'all') {
    for (const tool of role.tools) {
      if (MANAGEMENT_TOOL_NAMES.includes(tool)) {
        return { ok: false, message: `Tool ${JSON.stringify(tool)} is management authority and cannot be granted by a role.` }
      }
      if (toolNames === null) {
        return { ok: false, message: 'The host tool scope is unavailable in this project, so this role\'s tool list cannot be validated.' }
      }
      if (!toolNames.has(tool)) {
        return { ok: false, message: `Tool ${JSON.stringify(tool)} is not a known host tool in this project.` }
      }
    }
  }
  const skills = skillFacts(knownSkills)
  const allowedSkills = role.skills === undefined
    ? [...skills.values()].filter(skill => skill.modelInvocable).map(skill => skill.name).sort()
    : [...new Set(role.skills)].sort()
  if (role.skills !== undefined) {
    for (const name of allowedSkills) {
      const skill = skills.get(name)
      if (skill === undefined) return { ok: false, message: `Skill ${JSON.stringify(name)} is not available in the host skill catalog.` }
      if (!skill.modelInvocable) return { ok: false, message: `Skill ${JSON.stringify(name)} is not available for model invocation.` }
    }
  }
  for (const name of role.preload_skills ?? []) {
    if (!allowedSkills.includes(name)) {
      return { ok: false, message: `preload_skills entry ${JSON.stringify(name)} is not allowed by this role's skills scope.` }
    }
    const skill = skills.get(name)
    if (skill === undefined) return { ok: false, message: `preload_skills entry ${JSON.stringify(name)} is not available in the host skill catalog.` }
    if (!skill.modelInvocable) return { ok: false, message: `preload_skills entry ${JSON.stringify(name)} is not available for model invocation.` }
  }
  const scope = roleScopeOf(role)
  if (scope.tools.mode === 'list') {
    scope.tools = { mode: 'list', names: scope.tools.names.filter(isBusinessToolName) }
  }
  // Only explicit skill pins (the skills list and preload_skills) participate
  // in the authorization fingerprint. An omitted `skills` field inherits the
  // live host catalog, so unrelated catalog changes must not invalidate an
  // approval.
  const sources = {}
  const sourceNames = new Set(role.skills === undefined ? [] : allowedSkills)
  for (const name of role.preload_skills ?? []) sourceNames.add(name)
  for (const name of sourceNames) {
    const skill = skills.get(name)
    if (skill !== undefined) sources[name] = skill.source
  }
  scope.skillSources = sources
  return { ok: true, scope }
}

/**
 * Build the role catalog over injected ports.
 * @param {object} ports
 * @param {{ list(table: string): Promise<object[]>, write(table: string, key: string, value: object): Promise<void> }} ports.store
 * @param {{ homeDir(): string, readDir(dir: string): Promise<{fileName:string,text:string}[]>|{fileName:string,text:string}[] }} ports.rolesFs
 * @param {{ now(): number }} ports.clock
 * @param {(level: string, message: string, error?: unknown) => void} [ports.log]
 */
export function createRoleCatalog({ store, rolesFs, clock, log = () => {} }) {
  async function scan(dir, source) {
    let entries
    try {
      entries = await rolesFs.readDir(dir)
    } catch (error) {
      if (error !== null && typeof error === 'object' && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return []
      throw error
    }
    return entries ?? []
  }

  async function loadForProject(projectRoot, { knownTools, knownSkills }) {
    const home = rolesFs.homeDir()
    const projectEntries = projectRoot === null || projectRoot === undefined || projectRoot === ''
      ? []
      : await scan(`${projectRoot}/.dsh/agents_lite`, 'project')
    const userEntries = await scan(`${home}/.dsh/agents_lite`, 'user')
    const parsed = []
    for (const [source, entries] of [['project', projectEntries], ['user', userEntries]]) {
      for (const entry of entries) {
        if (!entry.fileName.endsWith('.md')) continue
        const base = entry.fileName.replace(/\.md$/u, '')
        const result = parseRoleFile(entry.fileName, entry.text, source)
        if (!result.ok) {
          parsed.push({
            name: base,
            description: '',
            source,
            available: false,
            effective: false,
            trust: 'invalid',
            reason: result.diagnostic.message,
            scope: null,
            scopeDigest: null,
            fingerprint: null,
            bodyDigest: null,
            instructions: '',
            invalid: true,
          })
          continue
        }
        const role = result.role
        const validation = validateCatalogReferences(role, { knownTools, knownSkills })
        if (!validation.ok) {
          parsed.push({
            ...role,
            available: false,
            effective: false,
            trust: 'invalid',
            reason: validation.message,
            scope: null,
            scopeDigest: null,
            fingerprint: null,
            bodyDigest: null,
            invalid: true,
          })
          continue
        }
        const scope = validation.scope
        const body = normalizeBody(role.instructions)
        parsed.push({
          ...role,
          instructions: body,
          scope,
          scopeDigest: scopeDigest(scope),
          available: true,
          effective: false,
          trust: source === 'user' ? 'not-required' : 'untrusted',
          fingerprint: authorizationFingerprint(scope, body),
          bodyDigest: bodyDigest(body),
          invalid: false,
        })
      }
    }

    const projectId = projectRoot === null || projectRoot === undefined ? '' : String(projectRoot)
    let trustRecords = []
    try {
      trustRecords = (await store.list(TABLES.trust)).filter(record => record.projectId === projectId && record.state === 'trusted')
    } catch (error) {
      log('warn', 'subagent-lite: could not read role trust records; project roles stay untrusted', error)
    }
    const trustByRole = new Map(trustRecords.map(record => [record.roleName, record]))

    for (const role of parsed) {
      if (role.source !== 'project' || role.invalid === true) continue
      const record = trustByRole.get(role.name)
      if (record === undefined) {
        role.available = false
        role.trust = 'untrusted'
        role.reason = `Project role "${role.name}" is untrusted. A user must approve it before it can be used or override a same-name user role.`
        continue
      }
      // The approved definition stays attached for the read-only trust review
      // (T08). It is never part of the model-facing roleView.
      role.approval = {
        fingerprint: record.fingerprint,
        scope: record.scope,
        bodyDigest: record.bodyDigest,
        approvedAt: record.approvedAt,
      }
      if (record.fingerprint === role.fingerprint) {
        role.trust = 'trusted'
        role.available = true
        role.approvedAt = record.approvedAt
        continue
      }
      let change = 'sensitive'
      try {
        change = classifyScopeChange(record.scope, role.scope, record.bodyDigest, role.bodyDigest)
      } catch (error) {
        log('warn', `subagent-lite: could not compare the approved scope of role ${role.name}`, error)
      }
      if (change === 'narrowing') {
        role.trust = 'trusted'
        role.available = true
        role.narrowedFrom = record.fingerprint
        role.approvedAt = record.approvedAt
        continue
      }
      role.available = false
      role.trust = 'stale'
      role.reason = `Project role "${role.name}" changed its authorization scope or body since it was approved. A user must re-confirm the new definition.`
      role.previousFingerprint = record.fingerprint
    }

    const byName = new Map()
    for (const role of parsed) {
      if (!byName.has(role.name)) byName.set(role.name, [])
      byName.get(role.name).push(role)
    }

    const resolved = []
    for (const [name, candidates] of byName) {
      if (name === BUILTIN_ROLE_NAME) {
        // Same-name files are diagnosed, never effective.
        for (const role of candidates) {
          role.effective = false
          role.available = false
        }
        resolved.push(...candidates)
        continue
      }
      const project = candidates.find(role => role.source === 'project')
      const user = candidates.find(role => role.source === 'user')
      if (project !== undefined && project.available === true) {
        project.effective = true
        if (user !== undefined) {
          user.effective = false
          user.available = false
          user.reason = `Replaced by the trusted project definition of "${name}".`
        }
        resolved.push(project)
        if (user !== undefined) resolved.push(user)
        continue
      }
      if (user !== undefined && user.available === true) {
        user.effective = true
        resolved.push(user)
        if (project !== undefined) {
          project.effective = false
          project.reason = project.reason ?? `Project role "${name}" is not usable; the user role remains effective.`
          resolved.push(project)
        }
        continue
      }
      if (user !== undefined) {
        user.effective = false
        resolved.push(user)
      }
      if (project !== undefined) {
        project.effective = false
        resolved.push(project)
      }
    }

    return { projectId, roles: [GENERAL_PURPOSE, ...sortRoles(resolved)] }
  }

  async function list({ projectRoot, knownTools, knownSkills }) {
    const { roles, projectId } = await loadForProject(projectRoot, { knownTools, knownSkills })
    return { roles, projectId }
  }

  async function get(name, { projectRoot, knownTools, knownSkills }) {
    const { roles, projectId } = await loadForProject(projectRoot, { knownTools, knownSkills })
    return { role: roles.find(role => role.name === name && role.effective === true), roles, projectId }
  }

  /**
   * Latest definition of one role from a specific source, regardless of
   * project/user precedence. The runtime recheck uses this to keep enforcing
   * the source the execution was started from.
   */
  async function getForSource(name, { source, projectRoot, knownTools, knownSkills }) {
    const { roles, projectId } = await loadForProject(projectRoot, { knownTools, knownSkills })
    return { role: roles.find(role => role.name === name && role.source === source), roles, projectId }
  }

  return {
    list,
    get,
    getForSource,
    async approve({ projectRoot, roleName, fingerprint, approvedBy, knownTools, knownSkills }) {
      if (approvedBy !== 'user') {
        const error = new Error('Only a host-side user action may approve role trust; the model cannot approve trust.')
        error.code = 'USER_ONLY'
        throw error
      }
      const { roles, projectId } = await loadForProject(projectRoot, { knownTools, knownSkills })
      if (projectId === '') {
        const error = new Error('Role trust requires a project root; none was resolved for this project.')
        error.code = 'NO_PROJECT'
        throw error
      }
      const project = roles.find(role => role.name === roleName && role.source === 'project' && role.invalid !== true)
      if (project === undefined) {
        const error = new Error(`No valid project role ${JSON.stringify(roleName)} exists to approve.`)
        error.code = 'ROLE_NOT_FOUND'
        throw error
      }
      if (project.fingerprint !== fingerprint) {
        const error = new Error(`Project role ${JSON.stringify(roleName)} changed after it was reviewed (fingerprint mismatch). Reload the role and review the new definition.`)
        error.code = 'TRUST_STALE'
        throw error
      }
      const at = clock.now()
      const record = createTrustRecord({
        projectId,
        roleName,
        fingerprint,
        scope: project.scope,
        bodyDigest: project.bodyDigest,
        previousFingerprint: project.previousFingerprint ?? null,
        approvedBy: 'user',
        at,
      })
      await store.write(TABLES.trust, trustKey(projectId, roleName), record)
      return { roleName, fingerprint, state: 'trusted', approvedAt: at }
    },
    async revoke({ projectRoot, roleName, knownTools, knownSkills }) {
      const { roles, projectId } = await loadForProject(projectRoot, { knownTools, knownSkills })
      const project = roles.find(role => role.name === roleName && role.source === 'project')
      if (projectId === '' || project === undefined) {
        const error = new Error(`No project role ${JSON.stringify(roleName)} exists to revoke.`)
        error.code = 'ROLE_NOT_FOUND'
        throw error
      }
      const at = clock.now()
      const record = {
        ...createTrustRecord({
          projectId,
          roleName,
          fingerprint: project.fingerprint ?? '',
          scope: project.scope ?? { tools: { mode: 'list', names: [] }, skills: { mode: 'list', names: [] }, preload: [], model: null, thinking: null, maxSteps: null, skillSources: {} },
          bodyDigest: project.bodyDigest ?? '',
          previousFingerprint: project.fingerprint ?? null,
          approvedBy: 'user',
          at,
        }),
        state: 'revoked',
      }
      await store.write(TABLES.trust, trustKey(projectId, roleName), record)
      return { roleName, state: 'revoked' }
    },
  }
}

/** Bounded model-facing view of one role (never instructions or raw scope). */
export function roleView(role) {
  const view = {
    name: role.name,
    description: boundText(role.description ?? '', LIMITS.ROLE_DESCRIPTION_MAX),
    source: role.source,
    available: role.available !== false,
    trust: role.trust,
    effective: role.effective === true,
  }
  if (role.fingerprint !== undefined && role.fingerprint !== null) view.fingerprint = role.fingerprint
  if (role.reason !== undefined) view.reason = boundText(role.reason, 400)
  return view
}
