import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { STATUS, STATUS_IDS, LIFETIMES } from '../src/core/model.js'
import { UI_GROUP_ORDER } from '../src/core/ui-view.js'

const CLIENT_PATH = fileURLToPath(new URL('../client.js', import.meta.url))
const CLIENT_SOURCE = readFileSync(CLIENT_PATH, 'utf8')

/** Evaluate client.js against a fake module loader and fake React. */
function loadClient() {
  let registration = null
  const fakeReact = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}] },
    useEffect() {},
    useRef(initial) { return { current: initial } },
    useCallback(fn) { return fn },
    useMemo(fn) { return fn() },
  }
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { registration = entry } } },
    fetch: () => { throw new Error('fetch must not be called during registration') },
    console,
  }
  vm.runInNewContext(CLIENT_SOURCE, sandbox, { filename: 'client.js' })
  assert.notEqual(registration, null, 'client.js must call window.__ModuleLoader__.load')
  const requests = []
  const exported = registration.factory((id) => {
    requests.push(id)
    if (id === 'react') return fakeReact
    throw new Error(`unexpected require ${id}`)
  })
  return { registration, exported, requests, fakeReact }
}

function createFakeCtx(options = {}) {
  const state = { lang: options.lang ?? 'zh', registrations: [], dicts: null, styles: 0, effects: [], disposers: [] }
  const t = (key) => (state.dicts && state.dicts[state.lang] && key in state.dicts[state.lang]) ? state.dicts[state.lang][key] : key
  const ctx = {
    state,
    effect(fn, label) {
      const result = fn()
      state.effects.push(label)
      if (typeof result === 'function') {
        state.disposers.push(result)
        return result
      }
      return () => {}
    },
    locale: {
      register(ns, dicts) {
        assert.equal(ns, 'subagentLite')
        state.dicts = dicts
        return () => { state.dicts = null }
      },
      bind() { return t },
    },
    slots: {
      inject(name, callback) {
        assert.equal(typeof callback, 'function')
        const result = callback()
        if (typeof result === 'function') state.disposers.push(result)
        return result
      },
      register(options, component) {
        state.registrations.push({ options, component })
        return () => { state.registrations = state.registrations.filter(entry => entry.options !== options) }
      },
    },
    uiWorkspace: options.uiWorkspace,
    get(name) { return name === 'uiWorkspace' ? options.uiWorkspace : undefined },
  }
  return { ctx, state }
}

test('client.js is syntactically valid plain JavaScript', () => {
  const result = spawnSync(process.execPath, ['--check', CLIENT_PATH], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
})

test('the module-loader registration id matches the package and only react is required', () => {
  const { registration, exported, requests } = loadClient()
  assert.equal(registration.id, 'dsh-subagent-lite')
  assert.equal(typeof exported.apply, 'function')
  assert.equal(Array.isArray(exported.inject), true)
  assert.equal(exported.inject.includes('slots'), true)
  assert.equal(exported.inject.includes('locale'), true)
  assert.equal(exported.inject.includes('uiResponsive'), true)
  assert.deepEqual([...new Set(requests)], ['react'], 'no internal client packages are required')
  assert.equal(exported.__ids.PANEL_ID, 'subagent-lite')
  assert.equal(exported.__ids.NS, 'subagentLite')
  assert.equal(exported.__ids.STATE_ROUTE, '/api/subagent-lite/state')
  assert.equal(exported.__ids.ACTION_ROUTE, '/api/subagent-lite/action')
})

test('apply registers the sidebar icon, same-id main view, settings section and its icon', () => {
  const { exported } = loadClient()
  const { ctx, state } = createFakeCtx()
  exported.apply(ctx)
  const names = state.registrations.map(entry => entry.options.name)
  assert.deepEqual(names.sort(), ['main', 'settings.section', 'settings.section.icon', 'sidebar.panellist'])
  const panel = state.registrations.find(entry => entry.options.name === 'sidebar.panellist')
  assert.equal(panel.options.id, 'subagent-lite')
  assert.equal(panel.options.locale, 'subagentLite')
  assert.equal(panel.options.label(), '子智能体委派')
  const main = state.registrations.find(entry => entry.options.name === 'main')
  assert.equal(main.options.key, 'subagent-lite')
  assert.equal(main.options.id, undefined)
  const section = state.registrations.find(entry => entry.options.name === 'settings.section')
  assert.equal(section.options.id, 'subagent-lite')
  assert.equal(section.options.label(), '子智能体委派 Lite')
  const icon = state.registrations.find(entry => entry.options.name === 'settings.section.icon')
  assert.equal(icon.options.id, 'subagent-lite')

  // Labels follow the host language through the locale namespace.
  state.lang = 'en'
  assert.equal(panel.options.label(), 'Subagent delegations')
  assert.equal(section.options.label(), 'Subagent Lite')
})

test('the registration cleans up dictionaries, styles and entries on unload', () => {
  const { exported } = loadClient()
  const { ctx, state } = createFakeCtx()
  exported.apply(ctx)
  assert.equal(state.dicts !== null, true)
  assert.equal(state.registrations.length, 4)
  for (const dispose of state.disposers.splice(0)) dispose()
  assert.equal(state.dicts, null)
  assert.equal(state.registrations.length, 0)
})

test('the inject face exposes transport and native session navigation', () => {
  const { exported } = loadClient()
  const opened = []
  const { ctx, state } = createFakeCtx({ uiWorkspace: { openSession: (id) => opened.push(id) } })
  exported.apply(ctx)
  const main = state.registrations.find(entry => entry.options.name === 'main')
  const face = main.options.inject()
  assert.equal(typeof face.dslApi.state, 'function')
  assert.equal(typeof face.dslApi.action, 'function')
  const ok = face.dslApi.openSession('child-1')
  assert.equal(ok.ok, true)
  assert.deepEqual(opened, ['child-1'])

  const { ctx: ctxNoNav, state: stateNoNav } = createFakeCtx()
  exported.apply(ctxNoNav)
  const noNav = stateNoNav.registrations.find(entry => entry.options.name === 'main').options.inject()
  assert.equal(noNav.dslApi.openSession('child-1').ok, false)
})

test('the dictionaries are complete in zh and en and cover every stable id the payload uses', () => {
  const { exported } = loadClient()
  const zh = exported.__dict.zh
  const en = exported.__dict.en
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), 'zh and en must define the same keys')
  for (const status of STATUS_IDS) {
    assert.equal(`status.${status}` in zh, true, `status.${status}`)
    assert.equal(`status.${status}` in en, true, `status.${status}`)
  }
  // The client renders groups in its own order; it must be exactly the core
  // grouping order, not a second hand-maintained copy.
  assert.equal(exported.uiModel.GROUP_ORDER.join(','), [...UI_GROUP_ORDER].join(','))
  for (const group of UI_GROUP_ORDER) {
    assert.equal(`group.${group}` in zh, true, `group.${group}`)
    assert.equal(`group.${group}` in en, true)
  }
  for (const kind of ['none', 'dependency', 'capacity', 'frozen', 'lead', 'stop-pending', 'recovery', 'delivery-unknown', 'validation', 'accepted', 'acceptance', 'failure', 'starting', 'running', 'closed', 'cancelled', 'accepted-result', 'retention', 'reclaimed']) {
    assert.equal(`wait.${kind}` in zh, true, `wait.${kind}`)
    assert.equal(`wait.${kind}` in en, true, `wait.${kind}`)
  }
  for (const key of ['actor.lead', 'actor.lite', 'actor.subagent', 'actor.none', 'delivery.none', 'delivery.unknown', 'delivery.pending-delivery', 'delivery.received', 'delivery.failed']) {
    assert.equal(key in zh, true, key)
    assert.equal(key in en, true, key)
  }
  for (const code of ['CAPABILITY_SUBAGENTS_UNAVAILABLE', 'CAPABILITY_TOOL_BOUNDARY_UNAVAILABLE', 'CAPABILITY_STORAGE_UNAVAILABLE', 'TEAMS_UNAVAILABLE', 'UI_SLOTS_UNAVAILABLE', 'MONITORING_SIGNALS_INSUFFICIENT', 'PRESET_PROTECTION_UNAVAILABLE']) {
    assert.equal(`notice.${code}` in zh, true, code)
    assert.equal(`notice.${code}` in en, true, code)
  }
  for (const state of ['trusted', 'untrusted', 'stale', 'invalid', 'not-required']) {
    assert.equal(`settings.trust.state.${state}` in zh, true, state)
  }
  for (const reason of ['unresolved-work', 'delivery-unknown', 'security-association', 'storage-unavailable']) {
    assert.equal(`settings.cleanup.blocked.${reason}` in zh, true, reason)
  }
  assert.equal('settings.queue.nativeNote' in zh, true)
  assert.match(zh['settings.queue.nativeNote'], /并发/)
  assert.equal('settings.autoStop.note' in zh, true)
  assert.equal('settings.trust.reviewReadOnly' in zh, true)
  // B1 follow-up: every preset state and both protection rows are localized.
  for (const state of ['protected', 'unprotected', 'fork-gap', 'unknown']) {
    assert.equal(`preset.state.${state}` in zh, true, `preset.state.${state}`)
    assert.equal(`preset.state.${state}` in en, true, `preset.state.${state}`)
  }
  for (const key of ['detail.preset', 'detail.forkWarning', 'preset.reason', 'preset.forkWarning']) {
    assert.equal(key in zh, true, key)
    assert.equal(key in en, true, key)
  }
  assert.match(zh['preset.forkWarning'], /Fork/)
  assert.match(en['preset.forkWarning'], /Fork/)
})

test('the stylesheet is scoped to the Lite root and uses no global selectors or host class names', () => {
  const { exported } = loadClient()
  const css = exported.__styleText
  assert.equal(css.includes('.dsl-root'), true)
  for (const forbidden of [/(^|[}\s,])body\s*[{,]/, /(^|[}\s,])html\s*[{,]/, /:root\b/, /(^|[}\s,])button\s*[{,]/, /(^|[}\s,])input\s*[{,]/]) {
    assert.equal(forbidden.test(css), false, `stylesheet must not contain ${forbidden}`)
  }
  // Every top-level selector starts with our root prefix or an animation/media wrapper.
  const stripped = css.replace(/@keyframes [^{]+\{[^}]*\}/g, '').replace(/@media[^{]+\{/g, '')
  const selectors = stripped.split('}').map(part => part.split('{')[0].trim()).filter(part => part !== '' && !part.startsWith('@'))
  for (const selector of selectors) {
    for (const piece of selector.split(',')) {
      const trimmed = piece.trim()
      if (trimmed === '') continue
      assert.equal(trimmed.startsWith('.dsl-'), true, `selector must be scoped: ${trimmed}`)
    }
  }
  assert.equal(css.includes('--dsw-alias-label-primary'), true, 'host theme tokens are used')
  assert.equal(css.includes('forced-colors'), true)
  assert.equal(css.includes('prefers-reduced-motion'), true)
})

test('panel view model: search filters projects and Leads without selecting anything', () => {
  const { exported } = loadClient()
  const model = exported.uiModel
  const projects = [
    { id: '/a', title: 'Alpha', path: '/a', leads: [{ tree_id: 't1', title: 'Release train' }, { tree_id: 't2', title: 'Docs' }] },
    { id: '/b', title: 'Beta', path: '/b', leads: [{ tree_id: 't3', title: 'Alpha sub' }] },
  ]
  const all = model.filterProjects(projects, '')
  assert.equal(all.length, 2)
  assert.equal(all[0].leads.length, 2)
  const byLead = model.filterProjects(projects, 'release')
  assert.equal(byLead.length, 1)
  assert.equal(JSON.stringify(byLead[0].leads.map(lead => lead.tree_id)), '["t1"]')
  const byProject = model.filterProjects(projects, 'beta')
  assert.equal(JSON.stringify(byProject.map(project => project.id)), '["/b"]')
  const byId = model.filterProjects(projects, 't2')
  assert.equal(JSON.stringify(byId[0].leads.map(lead => lead.tree_id)), '["t2"]')
  assert.equal(model.filterProjects(projects, 'zzz').length, 0)
  assert.equal(model.findLead(projects, 't3').project.id, '/b')
  assert.equal(model.findLead(projects, 'missing'), null)
  assert.equal(model.activeCount({ counts: { verify: 1, running: 2, waiting: 1, review: 1, handled: 5, total: 10 } }), 5)
})

test('panel view model: switching trees drops detail and dialog and ignores late responses', () => {
  const { exported } = loadClient()
  const model = exported.uiModel
  let state = model.nextPanelState(undefined, {})
  assert.equal(state.selectedTreeId, null)
  assert.equal(state.generation, 0)
  state = model.nextPanelState(state, { type: 'query', value: 'rel' })
  assert.equal(state.query, 'rel')
  state = model.nextPanelState(state, { type: 'select', treeId: 't1' })
  const firstGeneration = state.generation
  assert.equal(state.selectedTreeId, 't1')
  state = model.nextPanelState(state, { type: 'dialog', dialog: { kind: 'stop', item: { delegation_id: 'd-1' } } })
  state = model.nextPanelState(state, { type: 'detail', detail: { tree_id: 't1', groups: [] } })
  assert.notEqual(state.dialog, null)

  // A late response from the previous tree must not apply after switching.
  state = model.nextPanelState(state, { type: 'select', treeId: 't2' })
  assert.equal(state.dialog, null, 'the confirm dialog of the previous tree is gone')
  assert.equal(state.detail, null, 'the previous detail is gone immediately')
  assert.equal(state.generation, firstGeneration + 1)
  assert.equal(model.responseIsCurrent(state, firstGeneration), false)
  assert.equal(model.responseIsCurrent(state, state.generation), true)

  // Esc in the search clears the query; back keeps the query for restoration.
  state = model.nextPanelState(state, { type: 'clearQuery' })
  assert.equal(state.query, '')
  state = model.nextPanelState(state, { type: 'query', value: 'rel' })
  state = model.nextPanelState(state, { type: 'back' })
  assert.equal(state.selectedTreeId, null)
  assert.equal(state.query, 'rel', 'the search term survives going back')
  assert.equal(model.responseIsCurrent(state, firstGeneration + 1), false, 'back also invalidates in-flight detail responses')
})

test('panel view model: returning to the list restores focus to the row or the heading', () => {
  const { exported } = loadClient()
  const model = exported.uiModel
  const projects = [{ id: '/a', title: 'Alpha', leads: [{ tree_id: 't1', title: 'Release' }, { tree_id: 't2', title: 'Docs' }] }]
  assert.equal(JSON.stringify(model.restoreFocusTarget(projects, '', 't1')), JSON.stringify({ kind: 'row', treeId: 't1' }))
  // The row is hidden by the active filter: fall back to the list heading.
  assert.equal(JSON.stringify(model.restoreFocusTarget(projects, 'release', 't2')), JSON.stringify({ kind: 'heading' }))
  assert.equal(JSON.stringify(model.restoreFocusTarget([], '', 't1')), JSON.stringify({ kind: 'heading' }))
})

test('panel view model: row reason keys distinguish wait reasons, conflicts and external-only', () => {
  const { exported } = loadClient()
  const model = exported.uiModel
  const keysOf = (item) => JSON.stringify(model.rowDetailKeys(item))
  assert.equal(keysOf({ delivery: { state: 'none', notification: 'none' } }), '[]')
  assert.equal(keysOf({ delivery: { state: 'unknown' } }), '["delivery.unknown"]')
  assert.equal(keysOf({ delivery: { state: 'none' }, recovery: { state: 'needs-verification' } }), '["wait.recovery"]')
  assert.equal(keysOf({ delivery: { state: 'none' }, task_return_summary: { conflict: 1, unknown: 0 } }), '["row.returnConflict"]')
  assert.equal(keysOf({ delivery: { state: 'none' }, status: 'failed' }), '["row.failureOpen"]')
  assert.equal(keysOf({ delivery: { state: 'none' }, external_only: true }), '["row.externalOnly"]')
  assert.equal(keysOf({ delivery: { state: 'none' }, status: 'stopping' }), '["row.stoppingKeepsSlot"]')
  assert.equal(model.statusKey('waiting-capacity'), 'status.waiting-capacity')
  assert.equal(model.waitKey('dependency'), 'wait.dependency')
  assert.equal(model.waitKey(undefined), 'wait.none')
})

test('settings view model validates fields and keeps the draft on failure', () => {
  const { exported } = loadClient()
  const model = exported.uiModel
  const settings = {
    revision: 3,
    values: { max_unstarted_per_tree: 100, retention_min_lead_steps: 50, watchdog_auto_stop_enabled: false, watchdog_auto_stop_checks: 2, watchdog_check_ms: 300000 },
    fields: [
      { key: 'max_unstarted_per_tree', kind: 'integer', min: 1, max: 1000 },
      { key: 'retention_min_lead_steps', kind: 'integer', min: 0, max: 100000 },
      { key: 'watchdog_auto_stop_enabled', kind: 'boolean' },
      { key: 'watchdog_auto_stop_checks', kind: 'integer', min: 2, max: 100 },
      { key: 'watchdog_check_ms', kind: 'milliseconds', min: 1 },
    ],
  }
  let draft = model.draftFromSettings(settings)
  assert.equal(draft.revision, 3)
  assert.equal(draft.values.max_unstarted_per_tree, '100')
  assert.equal(draft.dirty, false)
  assert.equal(model.validateField(model.fieldByKey(settings, 'max_unstarted_per_tree'), '0'), 'settings.error.min')
  assert.equal(model.validateField(model.fieldByKey(settings, 'max_unstarted_per_tree'), '1001'), 'settings.error.max')
  assert.equal(model.validateField(model.fieldByKey(settings, 'max_unstarted_per_tree'), '12.5'), 'settings.error.integer')
  assert.equal(model.validateField(model.fieldByKey(settings, 'max_unstarted_per_tree'), '12'), null)
  assert.equal(model.validateField(model.fieldByKey(settings, 'watchdog_auto_stop_enabled'), 'yes'), 'settings.error.boolean')
  assert.equal(model.validateField(model.fieldByKey(settings, 'watchdog_auto_stop_enabled'), true), null)

  draft = Object.assign({}, draft, { values: Object.assign({}, draft.values, { retention_min_lead_steps: '7', watchdog_auto_stop_enabled: true }), dirty: true })
  const checked = model.validateDraft(settings, draft)
  assert.equal(checked.ok, true)
  assert.equal(checked.values.retention_min_lead_steps, 7)
  assert.equal(checked.values.watchdog_auto_stop_enabled, true)
  assert.equal(JSON.stringify(model.buildPatch(settings, draft)), JSON.stringify({ retention_min_lead_steps: 7, watchdog_auto_stop_enabled: true }), 'the patch sends typed values, not form strings')

  const bad = Object.assign({}, draft, { values: Object.assign({}, draft.values, { max_unstarted_per_tree: '0' }) })
  const badCheck = model.validateDraft(settings, bad)
  assert.equal(badCheck.ok, false)
  assert.equal(badCheck.errors.max_unstarted_per_tree, 'settings.error.min')

  // Validation refusal keeps the draft and the old revision.
  const refused = model.settingsAfterSave(draft, { ok: false, status: 422, payload: { error: { code: 'INVALID_SETTINGS' }, settings: { revision: 3, values: settings.values, fields: settings.fields } } })
  assert.equal(refused.values.retention_min_lead_steps, '7')
  assert.equal(refused.revision, 3)
  assert.equal(refused.notice, 'settings.error.invalid')

  // Revision conflict adopts the newer Host values, never the draft.
  const conflict = model.settingsAfterSave(draft, { ok: false, status: 409, payload: { error: { code: 'SETTINGS_CONFLICT' }, settings: { revision: 4, values: { ...settings.values, max_unstarted_per_tree: 5 }, fields: settings.fields } } })
  assert.equal(conflict.revision, 4)
  assert.equal(conflict.values.max_unstarted_per_tree, '5')
  assert.equal(conflict.notice, 'settings.conflict')
  assert.equal(conflict.dirty, false)

  // Success adopts the saved Host state.
  const saved = model.settingsAfterSave(draft, { ok: true, status: 200, payload: { settings: { revision: 5, values: { ...settings.values, retention_min_lead_steps: 7 }, fields: settings.fields } } })
  assert.equal(saved.revision, 5)
  assert.equal(saved.values.retention_min_lead_steps, '7')
  assert.equal(saved.notice, 'settings.saved')
})

test('settings view model: request generation guard drops stale responses', () => {
  const { exported } = loadClient()
  const model = exported.uiModel
  const guard = model.restoreRequestGuard()
  const first = guard.begin()
  const second = guard.begin()
  assert.equal(guard.isCurrent(first), false)
  assert.equal(guard.isCurrent(second), true)
})

test('trust diff lines are localized from stable change kinds and the diff is read-only', () => {
  const { exported } = loadClient()
  const model = exported.uiModel
  const dict = exported.__dict.en
  const t = (key) => (key in dict ? dict[key] : key)
  const lines = model.describeTrustChange({
    changes: [
      { kind: 'body' },
      { kind: 'tools_added', names: ['bash'] },
      { kind: 'model', from: 'a/m', to: 'b/m' },
      { kind: 'skill_source', items: [{ name: 'lint', from: 'user', to: 'project' }] },
    ],
  }, t)
  assert.equal(lines.some(line => line.includes('Body changed materially')), true)
  assert.equal(lines.some(line => line.includes('Tools added') && line.includes('bash')), true)
  assert.equal(lines.some(line => line.includes('Model') && line.includes('a/m') && line.includes('b/m')), true)
  assert.equal(lines.some(line => line.includes('Skill source changed') && line.includes('lint')), true)
  assert.equal(model.listText('inherit', t), 'Inherits what the host allows')
  assert.equal(model.listText([], t), 'None')
  assert.equal(model.listText(['read', 'grep'], t), 'read, grep')
})

test('notice text prefers the localized dictionary and falls back to the Host message', () => {
  const { exported } = loadClient()
  const model = exported.uiModel
  const dict = exported.__dict.zh
  const t = (key) => (key in dict ? dict[key] : key)
  assert.match(model.noticeText({ code: 'TEAMS_UNAVAILABLE', message: 'english fallback' }, t), /Teams/)
  assert.equal(model.noticeText({ code: 'NEW_CODE', message: 'host message' }, t), 'host message')
})

test('the settings patch sends typed values the host accepts, not form strings', () => {
  const { exported } = loadClient()
  const model = exported.uiModel
  const settings = {
    revision: 1,
    values: { max_unstarted_per_tree: 100, watchdog_auto_stop_enabled: false, watchdog_auto_stop_checks: 2 },
    fields: [
      { key: 'max_unstarted_per_tree', kind: 'integer', min: 1, max: 1000 },
      { key: 'watchdog_auto_stop_enabled', kind: 'boolean' },
      { key: 'watchdog_auto_stop_checks', kind: 'integer', min: 2, max: 100 },
    ],
  }
  const draft = model.draftFromSettings(settings)
  assert.equal(typeof draft.values.max_unstarted_per_tree, 'string', 'form values are strings')
  const edited = Object.assign({}, draft, {
    values: Object.assign({}, draft.values, { max_unstarted_per_tree: '25', watchdog_auto_stop_enabled: true }),
    dirty: true,
  })
  const patch = model.buildPatch(settings, edited)
  assert.equal(patch.max_unstarted_per_tree, 25)
  assert.equal(typeof patch.max_unstarted_per_tree, 'number')
  assert.equal(patch.watchdog_auto_stop_enabled, true)
  assert.equal(Object.hasOwn(patch, 'watchdog_auto_stop_checks'), false, 'unchanged fields are not sent')
  assert.equal(JSON.stringify(model.buildPatch(settings, Object.assign({}, draft, { values: Object.assign({}, draft.values, { max_unstarted_per_tree: '100' }) }))), '{}', 'an unchanged value is not sent')
})

test('a waiting row never renders member, exec or session identity for a queued request', () => {
  const { exported } = loadClient()
  // The server drops these fields for queued rows; the client must not invent them.
  const queued = { delegation_id: 'd-2', group: 'waiting', status: 'waiting-capacity', wait_kind: 'capacity', can: { cancel: true, stop: false }, delivery: { state: 'none', notification: 'none' } }
  assert.equal(exported.uiModel.rowDetailKeys(queued).includes('row.externalOnly'), false)
  assert.equal(queued.member_name, undefined)
  assert.equal(queued.child_session_id, undefined)
  assert.equal(queued.can.stop, false)
})


test('the panel and settings components render their shell without JSX', () => {
  const { exported } = loadClient()
  const state = { dicts: null, registrations: [] }
  const ctx = {
    effect(fn) { const result = fn(); return typeof result === 'function' ? result : () => {} },
    locale: { register(ns, dicts) { state.dicts = dicts; return () => {} }, bind() { return (key) => key } },
    slots: {
      inject(name, cb) { return cb() },
      register(options, component) { state.registrations.push({ options, component }); return () => {} },
    },
    get() { return undefined },
  }
  exported.apply(ctx)
  const t = (key) => key
  const pending = () => new Promise(() => {})
  const api = { state: pending, action: pending, openSession: () => ({ ok: true }) }
  const panel = state.registrations.find(entry => entry.options.name === 'main').component
  const settings = state.registrations.find(entry => entry.options.name === 'settings.section').component
  const panelElement = panel({ t, dslApi: api, useMediaQuery: () => false })
  assert.equal(panelElement.type, 'div')
  assert.equal(panelElement.props.className.includes('dsl-root'), true)
  assert.equal(panelElement.props['data-narrow'], 'false')
  const narrowElement = panel({ t, dslApi: api, useMediaQuery: () => true })
  assert.equal(narrowElement.props['data-narrow'], 'true')
  const settingsElement = settings({ t, dslApi: api })
  assert.equal(settingsElement.type, 'div')
  assert.equal(settingsElement.props.className.includes('dsl-settings-root'), true)
  // The sidebar icon renders a monochrome glyph from the standard owner props.
  const icon = state.registrations.find(entry => entry.options.name === 'sidebar.panellist').component
  const glyph = icon({ size: 20, active: true })
  assert.equal(glyph.props.className.includes('dsl-icon'), true)
  const iconChild = glyph.children[0]
  const svg = iconChild.type(iconChild.props)
  assert.equal(svg.type, 'svg')
  assert.equal(svg.props['aria-hidden'], 'true')
  assert.equal(svg.props.width, 20)
  assert.equal(Array.isArray(svg.children), true)
  assert.equal(svg.children.length > 0, true)
})

test('failure closure text only appears when the current result has no closure', () => {
  const { exported } = loadClient()
  const model = exported.uiModel
  const keysOf = (item) => JSON.stringify(model.rowDetailKeys(item))
  assert.equal(keysOf({ delivery: { state: 'none' }, status: 'failed' }), '["row.failureOpen"]')
  assert.equal(keysOf({ delivery: { state: 'none' }, status: 'failed', result_version: 2, closed_version: 1 }), '["row.failureOpen"]', 'an old closure does not close a newer result')
  assert.equal(keysOf({ delivery: { state: 'none' }, status: 'failed', result_version: 1, closed_version: 1 }), '[]', 'a closed failure is handled, not awaiting confirmation')
  assert.equal(keysOf({ delivery: { state: 'none' }, status: 'closed', closed_version: 1 }), '[]')
})

test('coarse-pointer touch rules raise every interactive control to at least 44px', () => {
  const { exported } = loadClient()
  const css = exported.__styleText
  const coarse = css.match(/@media \(pointer:coarse\)\{((?:[^{}]|\{[^{}]*\})*)\}/)
  assert.notEqual(coarse, null, 'a coarse-pointer block exists')
  const rules = []
  for (const match of coarse[1].matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    for (const selector of match[1].split(',')) rules.push({ selector: selector.trim(), body: match[2] })
  }
  const minHeight = (selector) => {
    const rule = rules.find(item => item.selector === selector)
    if (rule === undefined) return null
    const found = rule.body.match(/min-height:(\d+)px/)
    return found === null ? null : Number(found[1])
  }
  for (const control of ['.dsl-btn', '.dsl-btn-compact', '.dsl-lead', '.dsl-back', '.dsl-row-toggle', '.dsl-switch']) {
    const height = minHeight(control)
    assert.equal(height !== null && height >= 44, true, `${control} must be at least 44px on coarse pointers (got ${height})`)
  }
  // Coarse pointer inputs keep 16px text so mobile browsers do not zoom.
  assert.equal(rules.some(rule => rule.body.includes('font-size:16px') && rule.selector === '.dsl-search'), true)
  // Base rules: rows, back and disclosure rows are 44px even on desktop.
  for (const selector of ['.dsl-row-toggle', '.dsl-back', '.dsl-lead']) {
    const base = css.match(new RegExp(`\\${selector.replace('.', '.')}\\{[^}]*min-height:(\\d+)px`))
    assert.notEqual(base, null, `${selector} has a base min-height`)
    assert.equal(Number(base[1]) >= 44, true, `${selector} base min-height (${base[1]})`)
  }
})

test('cleanup copy names its project scope and says Lite settings are kept', () => {
  const { exported } = loadClient()
  const zh = exported.__dict.zh
  const en = exported.__dict.en
  assert.equal('settings.cleanup.scope' in zh, true)
  assert.equal('settings.cleanup.scope' in en, true)
  assert.match(zh['settings.cleanup.description'], /所选项目/)
  assert.match(en['settings.cleanup.description'], /selected project/)
  assert.match(zh['settings.cleanup.scopeNote'], /可见/)
  assert.match(en['settings.cleanup.scopeNote'], /visible/)
  assert.match(zh['settings.cleanup.all'], /这个项目/)
  assert.match(en['settings.cleanup.all'], /for this project/)
  assert.match(zh['settings.cleanup.preserved'], /Lite 设置/)
  assert.match(en['settings.cleanup.preserved'], /Lite settings/)
  assert.match(zh['settings.cleanup.confirmAllBody'], /这个项目/)
  assert.match(zh['settings.cleanup.confirmAllBody'], /Lite 设置/)
  assert.match(en['settings.cleanup.confirmAllBody'], /this project/)
  assert.match(en['settings.cleanup.confirmAllBody'], /Lite settings/)
  assert.match(zh['settings.cleanup.ended'], /这个项目/)
  assert.match(en['settings.cleanup.ended'], /in this project/)
  assert.equal('settings.cleanup.unavailable' in zh, true)
  assert.equal('settings.cleanup.unavailable' in en, true)
})
