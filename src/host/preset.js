/**
 * Lite-owned agent presets (B1 follow-up).
 *
 * A cold resume of a child session is restored by the host from the preset the
 * session recorded, not from any plugin registration. That is the one mechanism
 * this plugin can use to keep a role hard constraint in force after it is
 * unloaded: the child is created under a Lite-managed preset, and the host
 * refuses to resume it once that preset is unregistered
 * (`agent-preset/not-found` -> `SubagentError('…is unavailable', 'NOT_RESUMABLE')`).
 * The resume therefore fails closed instead of reviving the child with wider
 * grants.
 *
 * Derivation is deliberately dumb and total: the derived preset copies the
 * parent preset's `plugins` rows verbatim, so the composition (prompt sections,
 * tools, skills) is the one the delegating Lead already runs. Only the id, name
 * and description differ.
 */

/**
 * Stable prefix for every preset this plugin owns. The derived id is always
 * `lite:<parentId>`, so it is deterministic per parent preset and the same child
 * resumes again after a re-enable (the definition is registered before any
 * resume can happen).
 */
export const LITE_PRESET_PREFIX = 'lite:'

/** Bounded description shown in the host preset roster. */
export const LITE_PRESET_DESCRIPTION =
  'Managed by dsh-subagent-lite. Child sessions created under this preset refuse a cold resume once the preset is unregistered (fail-closed role hard constraints).'

/** The stable derived preset id for a parent preset id. */
export function derivedPresetId(parentId) {
  return `${LITE_PRESET_PREFIX}${parentId}`
}

/** Whether a preset id belongs to this plugin. */
export function isLitePresetId(id) {
  return typeof id === 'string' && id.startsWith(LITE_PRESET_PREFIX)
}

/**
 * Build the `PresetDefinition` for a parent preset.
 *
 * Rows are copied as-is (never rewritten): the registry audits the mount for
 * leaked services, and a derived preset that changed a row would be a second
 * composition that the audit never saw. A parent preset with no discoverable
 * rows is not derivable at all — the caller must degrade rather than register an
 * empty preset, which would strip the child down instead of bounding it.
 *
 * @param {{ id: string, rows: unknown[] }} parent - discovered parent preset.
 * @returns the definition, or undefined when it cannot be derived safely.
 */
export function derivePresetDefinition(parent) {
  if (parent === undefined || parent === null) return undefined
  const parentId = parent.id
  if (typeof parentId !== 'string' || parentId === '') return undefined
  if (isLitePresetId(parentId)) return undefined
  if (!Array.isArray(parent.rows) || parent.rows.length === 0) return undefined
  // A profile row may hold a value `structuredClone` rejects (`!!js` in the
  // shipped web-app presets can resolve to a function). Copying is the only
  // thing this plugin does to a row, so a row it cannot copy is a parent preset
  // it cannot bound: return undefined and let the caller degrade rather than
  // hand the registry a half-copied composition.
  let plugins
  try {
    plugins = parent.rows.map(row => structuredClone(row))
  } catch {
    return undefined
  }
  return {
    id: derivedPresetId(parentId),
    name: `Lite delegation (${parentId})`,
    description: LITE_PRESET_DESCRIPTION,
    plugins,
  }
}

/** The profile row name the installed web app uses for one preset declaration. */
const PRESET_ROW_NAME = '@deepseek-ai/dsh-agent-preset'

/**
 * Read the preset a delegating root currently runs under.
 *
 * `composedPreset` is the live binding (an Agent composed under a preset), and
 * `presetForSession` is the recorded selection the session log holds. Either is
 * enough; the live one wins because it is what the child will inherit.
 *
 * @returns the preset id, or null when the host composes no preset for it.
 */
export function currentPresetOf(agentPresets, rootAgent) {
  if (agentPresets === undefined || agentPresets === null) return null
  if (rootAgent === undefined || rootAgent === null) return null
  if (typeof agentPresets.composedPreset === 'function') {
    try {
      const composed = agentPresets.composedPreset(rootAgent.ctx)
      if (typeof composed === 'string' && composed !== '') return composed
    } catch {
      // Fall through to the recorded selection.
    }
  }
  if (typeof agentPresets.presetForSession === 'function') {
    try {
      const recorded = agentPresets.presetForSession(rootAgent.session)
      if (typeof recorded === 'string' && recorded !== '') return recorded
    } catch {
      // No recorded selection: the tree is preset-free.
    }
  }
  return null
}

/**
 * Find the `plugins` rows a profile declares for one preset id.
 *
 * `configEditor.configuration()` returns `[{ entry, inherited, override, inserted }]`
 * where a preset declaration is a row named `@deepseek-ai/dsh-agent-preset`
 * whose `config.id` is the preset id and whose `config.plugins` are the child
 * rows. The installed web app declares presets exactly this way
 * (`dsh-web-app/presets/*.patch.yml`).
 *
 * @returns the rows, or undefined when the preset is not declared in the profile.
 */
export function presetRowsOf(configEditor, presetId) {
  if (configEditor === undefined || configEditor === null) return undefined
  if (typeof presetId !== 'string' || presetId === '') return undefined
  if (typeof configEditor.configuration !== 'function') return undefined
  let configuration
  try {
    configuration = configEditor.configuration()
  } catch {
    return undefined
  }
  if (!Array.isArray(configuration)) return undefined
  for (const item of configuration) {
    const options = item?.entry?.options
    if (options === undefined || options === null) continue
    if (options.name !== PRESET_ROW_NAME) continue
    const config = options.config
    if (config === undefined || config === null || config.id !== presetId) continue
    if (!Array.isArray(config.plugins)) continue
    return config.plugins
  }
  return undefined
}

  /**
   * Register the Lite-owned presets this process needs, once per parent preset.
 *
 * Registration is tied to the plugin lifecycle by the caller: the whole manager
 * is created inside the activation and its `close()` runs from a teardown
 * effect, so unloading the plugin unregisters every derived preset and the
 * fail-closed property holds (the host then refuses every cold resume of a child
 * that recorded one).
 *
 * `register` is called at most once per parent preset per lifecycle. A failure
 * to derive or register is never fatal to a delegation: the Spawn simply goes
 * out unprotected and says so.
 */
export function createPresetManager({ agentPresets, configEditor, log }) {
  /** parent preset id -> { presetId, registered } or { reason } */
  const derived = new Map()
  /** Recorded unregistrations, run on teardown. */
  const disposers = []
  let closed = false

  /** Derived ids currently registered in this lifecycle. */
  function registeredIds() {
    return [...derived.values()].filter(entry => entry.state === 'protected').map(entry => entry.presetId)
  }

  const available = agentPresets !== undefined && agentPresets !== null && typeof agentPresets.register === 'function'

  /** Why protection is unavailable, for the capability snapshot. */
  function unavailableReason() {
    if (!available) return 'the host exposes no agent-preset registry, so a Spawn child cannot record a Lite-owned preset'
    if (configEditor === undefined || configEditor === null) return 'the host exposes no configEditor, so the delegating preset\'s rows cannot be read'
    return undefined
  }

  /**
   * Resolve (and lazily register) the derived preset for one delegating root.
   *
   * @returns `{ state: 'protected', parentId, presetId }` or
   *          `{ state: 'unprotected', reason }`.
   */
  async function presetForRoot(rootAgent) {
    if (closed) return { state: 'unprotected', reason: 'the plugin is unloading, so no Lite preset may be registered' }
    const unavailable = unavailableReason()
    if (unavailable !== undefined) return { state: 'unprotected', reason: unavailable }
    const parentId = currentPresetOf(agentPresets, rootAgent)
    if (parentId === null) return { state: 'unprotected', reason: 'the delegating root records no agent preset, so no Lite preset can be derived' }
    if (isLitePresetId(parentId)) {
      // A Lead that is itself composed under a Lite preset: reuse it rather than
      // deriving a second generation (`lite:lite:…`) nobody would re-register.
      return { state: 'protected', parentId, presetId: parentId }
    }
    const cached = derived.get(parentId)
    if (cached !== undefined) return cached
    const rows = presetRowsOf(configEditor, parentId)
    const definition = derivePresetDefinition({ id: parentId, rows })
    if (definition === undefined) {
      const result = {
        state: 'unprotected',
        reason: rows === undefined
          ? `agent preset ${JSON.stringify(parentId)} is not declared in the profile, so its rows cannot be copied`
          : !Array.isArray(rows) || rows.length === 0
            ? `agent preset ${JSON.stringify(parentId)} declares no plugin rows, so a derived preset would strip the child instead of bounding it`
            : `the rows of agent preset ${JSON.stringify(parentId)} cannot be copied verbatim, so no equivalent Lite preset can be derived`,
      }
      derived.set(parentId, result)
      return result
    }
    let dispose
    try {
      dispose = await agentPresets.register(definition)
    } catch (error) {
      const result = { state: 'unprotected', reason: `the Lite preset ${definition.id} could not be registered: ${error?.message ?? String(error)}` }
      derived.set(parentId, result)
      if (typeof log === 'function') log('warn', `subagent-lite: the Lite preset ${definition.id} could not be registered; Spawn children stay unprotected`, error)
      return result
    }
    if (typeof dispose === 'function') disposers.push({ id: definition.id, dispose })
    const result = { state: 'protected', parentId, presetId: definition.id }
    derived.set(parentId, result)
    return result
  }

  /** Unregister every derived preset. Idempotent; safe during unload. */
  async function close() {
    closed = true
    const pending = disposers.splice(0)
    for (const entry of pending) {
      try {
        await entry.dispose()
      } catch (error) {
        if (typeof log === 'function') log('warn', `subagent-lite: could not unregister the Lite preset ${entry.id}`, error)
      }
    }
    derived.clear()
  }

  /**
   * Re-register the derived presets recorded by delegations that already exist.
   *
   * Without this, re-enabling the plugin would leave the fail-closed protection
   * one-way: the children persisted `lite:<parentId>`, and the first cold
   * resume would be refused until some new Spawn happened to derive the same id
   * again. Registration stays once per parent preset per lifecycle, so a cycle
   * never stacks definitions.
   *
   * @param {Array<{ preset?: { state?: string, parentId?: string|null } }>} records
   * @returns the derived ids that are registered after the pass.
   */
  async function restoreFromRecords(records) {
    if (closed) return []
    if (unavailableReason() !== undefined) return []
    if (!Array.isArray(records)) return []
    const parentIds = []
    for (const record of records) {
      const preset = record?.preset
      if (preset?.state !== 'protected') continue
      const parentId = preset.parentId
      if (typeof parentId !== 'string' || parentId === '') continue
      if (isLitePresetId(parentId)) continue
      if (!parentIds.includes(parentId)) parentIds.push(parentId)
    }
    for (const parentId of parentIds) {
      const rows = presetRowsOf(configEditor, parentId)
      const definition = derivePresetDefinition({ id: parentId, rows })
      if (definition === undefined) continue
      if (derived.has(parentId)) continue
      let dispose
      try {
        dispose = await agentPresets.register(definition)
      } catch (error) {
        if (typeof log === 'function') log('warn', `subagent-lite: could not re-register the Lite preset ${definition.id} on enable`, error)
        continue
      }
      if (typeof dispose === 'function') disposers.push({ id: definition.id, dispose })
      derived.set(parentId, { state: 'protected', parentId, presetId: definition.id })
    }
    return registeredIds()
  }

  return {
    presetForRoot,
    restoreFromRecords,
    close,
    unavailableReason,
    get closed() {
      return closed
    },
    /** Bounded capability entry for the host snapshot. */
    capability() {
      const reason = unavailableReason()
      if (reason === undefined) return { id: 'preset-protection', ok: true, detail: 'Spawn children record a Lite-owned preset; an unloaded plugin makes their cold resume fail closed' }
      return { id: 'preset-protection', ok: false, detail: reason }
    },
    /** Derived ids currently registered in this lifecycle (diagnostics/tests). */
    registeredIds,
  }
}
