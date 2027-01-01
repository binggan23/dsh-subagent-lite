/**
 * The Lite state payload and action handling behind the host's exact Fetch
 * routes (T08). Everything here is authorized twice: the route is owner-only
 * in the real host, and this module additionally checks that the requested
 * project, Lead tree and delegation are reachable from the host's native facts
 * before any data is returned or changed. Nothing in this file mutates native
 * state.
 */
import { describeError, LiteError } from '../core/errors.js'
import { DEFAULT_SETTINGS } from '../core/model.js'
import {
  groupOf,
  treeCollection,
  trustEntry,
} from '../core/ui-view.js'

/** Stable route/action ids; the client dictionary owns every label. */
export const LITE_UI_API = Object.freeze({
  statePath: '/api/subagent-lite/state',
  actionPath: '/api/subagent-lite/action',
})

/** Bounded settings description the settings page renders and validates against. */
export function settingsUiView(settings) {
  const value = settings ?? {}
  return {
    revision: value.revision ?? 0,
    updated_by: value.updated_by ?? 'default',
    updated_at: value.updated_at ?? null,
    writable: true,
    values: {
      max_unstarted_per_tree: value.max_unstarted_per_tree,
      capacity_wait_reminder_ms: value.capacity_wait_reminder_ms,
      dependency_wait_reminder_ms: value.dependency_wait_reminder_ms,
      retention_min_lead_steps: value.retention_min_lead_steps,
      watchdog_check_ms: value.watchdog_check_ms,
      watchdog_no_progress_ms: value.watchdog_no_progress_ms,
      watchdog_same_tool_ms: value.watchdog_same_tool_ms,
      watchdog_auto_stop_enabled: value.watchdog_auto_stop_enabled === true,
      watchdog_auto_stop_min_wait_ms: value.watchdog_auto_stop_min_wait_ms,
      watchdog_auto_stop_checks: value.watchdog_auto_stop_checks,
      stop_escalation_ms: value.stop_escalation_ms,
    },
    defaults: {
      max_unstarted_per_tree: DEFAULT_SETTINGS.maxUnstartedPerTree,
      capacity_wait_reminder_ms: DEFAULT_SETTINGS.capacityWaitReminderMs,
      dependency_wait_reminder_ms: DEFAULT_SETTINGS.dependencyWaitReminderMs,
      retention_min_lead_steps: DEFAULT_SETTINGS.retentionMinLeadSteps,
      watchdog_check_ms: DEFAULT_SETTINGS.watchdogCheckMs,
      watchdog_no_progress_ms: DEFAULT_SETTINGS.watchdogNoProgressMs,
      watchdog_same_tool_ms: DEFAULT_SETTINGS.watchdogSameToolMs,
      watchdog_auto_stop_enabled: DEFAULT_SETTINGS.watchdogAutoStopEnabled,
      watchdog_auto_stop_min_wait_ms: DEFAULT_SETTINGS.watchdogAutoStopMinWaitMs,
      watchdog_auto_stop_checks: DEFAULT_SETTINGS.watchdogAutoStopChecks,
      stop_escalation_ms: DEFAULT_SETTINGS.stopEscalationMs,
    },
    // Ranges/defaults mirrored from core validation so the form can explain a
    // bad value before saving; the server still validates every write.
    fields: [
      { key: 'max_unstarted_per_tree', group: 'queue', kind: 'integer', min: 1, max: 1000, unit: 'requests' },
      { key: 'capacity_wait_reminder_ms', group: 'queue', kind: 'milliseconds', min: 1, max: 2_592_000_000, unit: 'ms' },
      { key: 'dependency_wait_reminder_ms', group: 'queue', kind: 'milliseconds', min: 1, max: 2_592_000_000, unit: 'ms' },
      { key: 'retention_min_lead_steps', group: 'retention', kind: 'integer', min: 0, max: 100000, unit: 'steps' },
      { key: 'watchdog_check_ms', group: 'watchdog', kind: 'milliseconds', min: 1, unit: 'ms' },
      { key: 'watchdog_no_progress_ms', group: 'watchdog', kind: 'milliseconds', min: 1, unit: 'ms' },
      { key: 'watchdog_same_tool_ms', group: 'watchdog', kind: 'milliseconds', min: 1, unit: 'ms' },
      { key: 'watchdog_auto_stop_enabled', group: 'watchdog', kind: 'boolean' },
      { key: 'watchdog_auto_stop_min_wait_ms', group: 'watchdog', kind: 'milliseconds', min: 600000, unit: 'ms' },
      { key: 'watchdog_auto_stop_checks', group: 'watchdog', kind: 'integer', min: 2, max: 100 },
      { key: 'stop_escalation_ms', group: 'watchdog', kind: 'milliseconds', min: 1, unit: 'ms' },
    ],
  }
}

function boundedId(value) {
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * Build the complete state payload for a caller.
 *
 * @param {object} ports
 * @param {object} ports.service - the Lite service.
 * @param {object} ports.host - `listVisibleTrees`, `sessionAccess`, `roleCatalog`,
 *   `projectIdFor`.
 * @param {(code: string, message: string, status: number) => never} ports.refuse
 * @returns {Promise<object>} the JSON payload.
 */
export async function buildStatePayload({ ports, query = {} }) {
  const { service, host } = ports
  const trees = await host.listVisibleTrees()
  const overview = await service.uiRecords()
  const countsByTree = new Map()
  for (const record of overview.delegations ?? []) {
    // Only records of visible trees are counted: inaccessible trees disappear
    // together with their summaries and counts.
    if (!trees.some(tree => tree.treeId === record.treeId)) continue
    const group = groupOf(record)
    const counts = countsByTree.get(record.treeId) ?? { verify: 0, running: 0, waiting: 0, review: 0, handled: 0, total: 0 }
    counts[group] += 1
    counts.total += 1
    countsByTree.set(record.treeId, counts)
  }
  const capabilities = await service.getCapabilities()
  const settings = await service.getSettings()
  const recovery = await service.getRecoveryStatus()
  const notices = (capabilities?.notices ?? []).slice(0, 8).map(notice => ({
    code: notice.code,
    severity: notice.severity ?? 'warning',
    ...(notice.capability === undefined ? {} : { capability: notice.capability }),
    message: typeof notice.message === 'string' ? notice.message.slice(0, 400) : '',
  }))

  const requestedTree = boundedId(query.tree)
  const projectsById = new Map()
  for (const tree of trees) {
    const projectId = tree.projectId ?? ''
    if (!projectsById.has(projectId)) {
      projectsById.set(projectId, {
        id: projectId,
        title: tree.projectTitle ?? (projectId === '' ? '' : projectId.split('/').filter(Boolean).pop() ?? projectId),
        path: projectId === '' ? null : projectId,
        leads: [],
      })
    }
    projectsById.get(projectId).leads.push({
      tree_id: tree.treeId,
      title: tree.title ?? null,
      session_id: tree.treeId,
      accessible: true,
      child_session_count: tree.childSessionCount ?? 0,
      counts: countsByTree.get(tree.treeId) ?? { verify: 0, running: 0, waiting: 0, review: 0, handled: 0, total: 0 },
      updated_at: tree.updatedAt ?? null,
    })
  }
  const projects = [...projectsById.values()].slice(0, 50)
  projects.forEach(project => { project.leads = project.leads.slice(0, 100) })

  const payload = {
    version: 1,
    generated_at: Date.now(),
    read_only: false,
    capabilities: {
      mode: capabilities?.mode ?? 'degraded',
      auto_stop_allowed: capabilities?.auto_stop_allowed === true,
      critical: (capabilities?.critical ?? []).slice(0, 8),
      optional: (capabilities?.optional ?? []).slice(0, 8),
    },
    notices,
    recovery,
    projects,
    tree: null,
    settings: settingsUiView(settings),
    cleanup: null,
    actions: {
      // Only these user actions exist. Lead-only model actions are absent by
      // construction: no route or payload exposes dispatch, resume
      // confirmation, accept, close or handoff.
      cancel: true,
      stop: true,
      trust_approve: true,
      trust_revoke: true,
      settings_update: true,
      cleanup: true,
      open_session: true,
      lead_only: [],
    },
  }

  const selected = requestedTree === null
    ? null
    : trees.find(tree => tree.treeId === requestedTree)
  if (requestedTree !== null && selected === undefined) {
    throw new LiteError('TREE_NOT_ACCESSIBLE', 'That Lead tree is not accessible from this user session. Select one of the visible projects and Leads.')
  }
  const requestedProject = boundedId(query.project)
  const projectScope = requestedProject !== null
    ? requestedProject
    : selected !== null ? selected.projectId : null
  if (requestedProject !== null && !projects.some(project => project.path === requestedProject)) {
    throw new LiteError('TREE_NOT_ACCESSIBLE', 'That project is not accessible from this user session. Select one of the visible projects.')
  }
  if (selected !== null || requestedProject !== null || query.roles === '1' || query.cleanup === '1') {
    const scopeTreeIds = trees
      .filter(tree => projectScope === null || tree.projectId === projectScope)
      .map(tree => tree.treeId)
    const scopeProject = projects.find(project => project.path === projectScope) ?? null
    payload.cleanup = await cleanupView({
      service,
      projectRoot: projectScope ?? null,
      projectTitle: scopeProject?.title ?? null,
      treeIds: scopeTreeIds,
      visibleProjects: projects.map(project => project.path).filter(path => typeof path === 'string' && path !== ''),
    })
    payload.roles = await rolesView({ ports, projectRoot: projectScope ?? null })
  }
  if (selected !== null) {
    const view = await service.uiTreeView(selected.treeId)
    const records = view.records.filter(record => record.treeId === selected.treeId)
    // Resolve session access up front: the pure view-model is synchronous.
    const accessById = new Map()
    const sessionIds = [...new Set(records.map(record => record.childSessionId).filter(id => typeof id === 'string' && id !== ''))]
    // Resolve the native catalog and the visible-tree decision once per
    // request; a row never re-scans the registry or the agent list.
    const descendants = typeof host.treeChildIds === 'function' ? await host.treeChildIds(selected.treeId) : null
    const tracked = records.map(record => record.childSessionId).filter(id => typeof id === 'string' && id !== '')
    const resolved = await Promise.all(sessionIds.map(async (id) => [id, await host.sessionAccess(id, {
      treeId: selected.treeId,
      treeAccessible: true,
      descendants,
      tracked,
    })]))
    for (const [id, access] of resolved) accessById.set(id, access)
    const collection = treeCollection(records, {
      leadSteps: view.leadSteps,
      queue: view.queue,
      sessionAccessOf: record => accessById.get(record.childSessionId) ?? { real: false, accessible: false },
    })
    const project = projects.find(item => item.id === (selected.projectId ?? ''))
    const lead = project?.leads.find(item => item.tree_id === selected.treeId)
    const external = typeof host.listNativeChildren === 'function'
      ? await host.listNativeChildren(selected.treeId, records.map(record => record.childSessionId).filter(id => typeof id === 'string'))
      : []
    payload.tree = {
      tree_id: selected.treeId,
      title: lead?.title ?? null,
      project_id: project?.id ?? '',
      project_title: project?.title ?? '',
      queue_length: Array.isArray(view.queue) ? view.queue.length : 0,
      counts: collection.counts,
      groups: collection.groups,
      truncated: collection.truncated,
      external,
    }
  }
  return payload
}

async function cleanupView({ service, projectRoot, projectTitle, treeIds, visibleProjects }) {
  const plan = await service.cleanupPlan({
    projectRoot: projectRoot ?? undefined,
    treeIds,
    trustProjectIds: visibleProjects,
  })
  const available = typeof projectRoot === 'string' && projectRoot !== ''
  const actions = plan.actions ?? {}
  return {
    available,
    eligible: available && plan.eligible === true,
    blocked: (plan.blocked ?? []).slice(0, 8).map(item => ({
      reason: item.reason,
      count: item.count ?? 0,
      delegation_ids: Array.isArray(item.delegation_ids) ? item.delegation_ids.slice(0, 20) : [],
    })),
    removable: plan.removable,
    actions: {
      ended: { allowed: available && actions.ended?.allowed === true, count: actions.ended?.count ?? 0 },
      trust: { allowed: available && actions.trust?.allowed === true, count: actions.trust?.count ?? 0 },
      all: { allowed: available && actions.all?.allowed === true, count: actions.all?.count ?? 0 },
    },
    // The scope is stated in the payload so the settings page can name it: only
    // Lite rows of the Lead trees this user can see in this project (and, for
    // trust, this project) are planned or removed. Nothing outside that scope
    // is counted, named or blocked on, and shared Lite settings are
    // configuration, not a cleanup target.
    scope: {
      kind: 'project',
      project_id: projectRoot ?? null,
      project_title: projectTitle ?? null,
      tree_ids: (treeIds ?? []).slice(0, 200),
      includes_inaccessible: false,
    },
    targets: {
      scope: 'lite-only',
      native_sessions: false,
      native_boards: false,
      role_files: false,
      lite_settings: false,
    },
  }
}

async function rolesView({ ports, projectRoot }) {
  if (projectRoot === null) {
    return { available: false, reason: 'NO_PROJECT', entries: [], change: null }
  }
  const catalog = await ports.host.roleCatalog(projectRoot)
  const entries = (catalog?.roles ?? []).slice(0, 100).map(role => trustEntry(role, catalog.projectId ?? projectRoot))
  return {
    available: true,
    project_id: catalog?.projectId ?? projectRoot,
    entries,
    // The UI must always re-read a definition before approving it, so a
    // changed fingerprint is reported with the entry, not remembered here.
    editable: false,
  }
}

/** Defence in depth for the browser transport (the host also fences /api). */
export function requestIsSameOrigin(request) {
  const site = typeof request.headers?.get === 'function' ? request.headers.get('sec-fetch-site') : null
  if (site === 'cross-site') return false
  const origin = typeof request.headers?.get === 'function' ? request.headers.get('origin') : null
  if (origin === null || origin === undefined || origin === '') return true
  if (origin === 'null') return false
  try {
    return origin === new URL(request.url).origin
  } catch {
    return false
  }
}

/** Normalize one `action` request body into { action, payload }. */
export function parseActionBody(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new LiteError('INVALID_REQUEST', 'The action body must be a JSON object.')
  }
  const action = body.action
  if (typeof action !== 'string' || action === '') {
    throw new LiteError('INVALID_REQUEST', 'The action body requires an "action" string.')
  }
  return { action, body }
}

/** Lead-only model actions must never be reachable through the UI route. */
export const LEAD_ONLY_ACTIONS = Object.freeze([
  'create', 'dispatch', 'agent', 'resume', 'accept', 'close', 'handoff', 'reconcile', 'confirm',
])

/**
 * Run one authorized user action.
 * @returns {Promise<{ status: number, payload: object }>}
 */
export async function runUiAction({ ports, body }) {
  const { action } = parseActionBody(body)
  if (LEAD_ONLY_ACTIONS.includes(action)) {
    throw new LiteError('LEAD_ONLY', `${action} is a Lead model action and is not available from the Lite UI. Nothing changed.`)
  }
  switch (action) {
    case 'cancel_queued': return cancelQueued({ ports, body })
    case 'stop_execution': return stopExecution({ ports, body })
    case 'approve_role_trust': return approveTrust({ ports, body })
    case 'revoke_role_trust': return revokeTrust({ ports, body })
    case 'update_settings': return updateSettings({ ports, body })
    case 'cleanup': return cleanup({ ports, body })
    case 'open_session': return openSession({ ports, body })
    default:
      throw new LiteError('UNKNOWN_ACTION', `Unknown Lite UI action ${JSON.stringify(action)}; nothing changed.`)
  }
}

function requireTreeField(body) {
  const treeId = boundedId(body.tree_id)
  if (treeId === null) throw new LiteError('INVALID_REQUEST', 'This action requires tree_id: the Lead tree it operates on.')
  return treeId
}

/**
 * Resolve the Lead caller for a tree-scoped user action. Fails closed: the
 * tree must be visible (live, non-archived root in an accessible project)
 * before any action may touch it, using the same check as trust, cleanup and
 * open_session.
 */
async function callerFor({ ports, treeId }) {
  const tree = await ports.host.visibleTree(treeId)
  if (tree === undefined || tree === null) {
    throw new LiteError('TREE_NOT_ACCESSIBLE', 'That Lead tree is not accessible from this user session. Select one of the visible projects and Leads; nothing changed.')
  }
  const caller = await ports.host.treeCaller(treeId)
  if (caller === undefined || caller === null) {
    throw new LiteError('TREE_NOT_ACCESSIBLE', 'That Lead tree is not accessible (no live Lead). Nothing changed.')
  }
  return caller
}

async function cancelQueued({ ports, body }) {
  const treeId = requireTreeField(body)
  const delegationId = boundedId(body.delegation_id)
  if (delegationId === null) throw new LiteError('INVALID_REQUEST', 'cancel_queued requires delegation_id.')
  const caller = await callerFor({ ports, treeId })
  const receipt = await ports.service.userCancelQueued({ caller, delegationId })
  if (receipt.state !== 'cancelled') {
    throw new LiteError('CANCEL_NOT_APPLIED', receipt.message ?? 'The request was not a cancellable queued request; nothing changed.')
  }
  return { status: 200, payload: { ok: true, receipt } }
}

async function stopExecution({ ports, body }) {
  const treeId = requireTreeField(body)
  const delegationId = boundedId(body.delegation_id)
  const executionId = boundedId(body.execution_id)
  if (delegationId === null || executionId === null) {
    throw new LiteError('INVALID_REQUEST', 'stop_execution requires delegation_id and the exact execution_id the user saw.')
  }
  const caller = await callerFor({ ports, treeId })
  const receipt = await ports.service.userStopExecution({ caller, delegationId, executionId })
  return { status: 200, payload: { ok: true, receipt } }
}

async function projectRootForAction({ ports, body }) {
  const treeId = boundedId(body.tree_id)
  if (treeId !== null) {
    const tree = await ports.host.visibleTree(treeId)
    if (tree === undefined || tree === null) {
      throw new LiteError('TREE_NOT_ACCESSIBLE', 'That Lead tree is not accessible. Select one of the visible projects and Leads.')
    }
    if (typeof tree.projectId !== 'string' || tree.projectId === '') {
      throw new LiteError('PROJECT_ROOT_UNAVAILABLE', 'This Lead tree has no project directory, so role trust cannot be managed for it.')
    }
    return tree.projectId
  }
  const projectId = boundedId(body.project_id)
  if (projectId === null) {
    throw new LiteError('INVALID_REQUEST', 'This action requires project_id (an accessible project) or tree_id.')
  }
  const tree = await ports.host.visibleProject(projectId)
  if (tree === undefined || tree === null) {
    throw new LiteError('TREE_NOT_ACCESSIBLE', 'That project is not accessible from this user session.')
  }
  return tree.projectId
}

async function approveTrust({ ports, body }) {
  const roleName = boundedId(body.role_name)
  const fingerprint = boundedId(body.fingerprint)
  if (roleName === null || fingerprint === null) {
    throw new LiteError('INVALID_REQUEST', 'approve_role_trust requires the role_name and the exact fingerprint the user reviewed.')
  }
  const projectRoot = await projectRootForAction({ ports, body })
  // The user action is the only path that may approve; the server forces the
  // actor and re-reads the catalog so a changed definition is rejected.
  const receipt = await ports.service.approveRoleTrust({
    roleName,
    fingerprint,
    projectRoot,
    approvedBy: 'user',
  })
  return { status: 200, payload: { ok: true, receipt } }
}

async function revokeTrust({ ports, body }) {
  const roleName = boundedId(body.role_name)
  if (roleName === null) throw new LiteError('INVALID_REQUEST', 'revoke_role_trust requires role_name.')
  const projectRoot = await projectRootForAction({ ports, body })
  const receipt = await ports.service.revokeRoleTrust({ roleName, projectRoot })
  return { status: 200, payload: { ok: true, receipt } }
}

async function updateSettings({ ports, body }) {
  const patch = body.patch ?? body.values ?? {}
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new LiteError('INVALID_REQUEST', 'update_settings requires a "values" object with Lite settings fields.')
  }
  const allowed = new Set([
    'max_unstarted_per_tree', 'capacity_wait_reminder_ms', 'dependency_wait_reminder_ms',
    'retention_min_lead_steps', 'watchdog_check_ms', 'watchdog_no_progress_ms',
    'watchdog_same_tool_ms', 'watchdog_auto_stop_enabled', 'watchdog_auto_stop_min_wait_ms',
    'watchdog_auto_stop_checks', 'stop_escalation_ms',
  ])
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) {
      // A normal save must never carry a trust approval.
      throw new LiteError('INVALID_SETTINGS', `Unknown settings field ${JSON.stringify(key)}. Role trust is approved separately and is never part of a settings save.`)
    }
  }
  if (body.revision !== undefined && !Number.isInteger(body.revision)) {
    throw new LiteError('INVALID_SETTINGS', 'revision must be the integer the form was loaded with.')
  }
  try {
    const values = await ports.service.updateSettings({ ...patch, ...(body.revision === undefined ? {} : { revision: body.revision }) })
    return { status: 200, payload: { ok: true, settings: settingsUiView(values) } }
  } catch (error) {
    if (error instanceof LiteError && (error.code === 'SETTINGS_CONFLICT' || error.code === 'INVALID_SETTINGS')) {
      // The client keeps its draft: return the authoritative values with the
      // conflicting revision so a newer value is never overwritten.
      const current = await ports.service.getSettings()
      return {
        status: error.code === 'SETTINGS_CONFLICT' ? 409 : 422,
        payload: {
          ok: false,
          error: { code: error.code, message: error.message },
          settings: settingsUiView(current),
        },
      }
    }
    throw error
  }
}

async function cleanup({ ports, body }) {
  const kind = body.kind
  let projectRoot
  let treeIds
  let trustProjectIds
  if (kind === 'trust') {
    projectRoot = await projectRootForAction({ ports, body })
  } else {
    // ended/all stay inside the caller's accessible scope: never plan, count or
    // remove a tree the user cannot see.
    const trees = await ports.host.listVisibleTrees()
    const projectId = boundedId(body.project_id)
    if (projectId !== null && !trees.some(tree => tree.projectId === projectId)) {
      throw new LiteError('TREE_NOT_ACCESSIBLE', 'That project is not accessible from this user session.')
    }
    if (projectId !== null) projectRoot = projectId
    treeIds = trees
      .filter(tree => projectRoot === undefined || tree.projectId === projectRoot)
      .map(tree => tree.treeId)
    trustProjectIds = [...new Set(trees.map(tree => tree.projectId).filter(path => typeof path === 'string' && path !== ''))]
    if (projectRoot !== undefined) trustProjectIds = [projectRoot]
  }
  try {
    const result = await ports.service.runCleanup({
      kind,
      confirmed: body.confirmed === true,
      projectRoot,
      treeIds,
      trustProjectIds,
    })
    return { status: 200, payload: { ok: true, cleanup: result } }
  } catch (error) {
    if (error instanceof LiteError && error.code === 'CLEANUP_BLOCKED') {
      const plan = await ports.service.cleanupPlan({ projectRoot, treeIds, trustProjectIds })
      return {
        status: 409,
        payload: {
          ok: false,
          error: { code: error.code, message: error.message },
          cleanup: {
            eligible: plan.eligible === true,
            blocked: (plan.blocked ?? []).slice(0, 8),
            removable: plan.removable,
            actions: plan.actions,
          },
        },
      }
    }
    throw error
  }
}

async function openSession({ ports, body }) {
  const treeId = requireTreeField(body)
  const childSessionId = boundedId(body.child_session_id)
  if (childSessionId === null) throw new LiteError('INVALID_REQUEST', 'open_session requires child_session_id.')
  const tree = await ports.host.visibleTree(treeId)
  if (tree === undefined || tree === null) {
    throw new LiteError('TREE_NOT_ACCESSIBLE', 'That Lead tree is not accessible. Select one of the visible projects and Leads.')
  }
  // Lite-tracked children of this visible tree are the only fallback when the
  // native descendant catalog cannot answer (fail closed, see host/ui.js).
  const view = await ports.service.uiTreeView(treeId)
  const tracked = (view.records ?? []).map(record => record.childSessionId).filter(id => typeof id === 'string' && id !== '')
  const descendants = typeof ports.host.treeChildIds === 'function' ? await ports.host.treeChildIds(treeId) : null
  const access = await ports.host.sessionAccess(childSessionId, { treeId, treeAccessible: true, descendants, tracked })
  if (access?.real !== true) {
    throw new LiteError('SESSION_NOT_FOUND', 'That child session does not exist; a queued request has no session to open.')
  }
  if (access?.accessible !== true) {
    throw new LiteError('SESSION_NOT_ACCESSIBLE', 'That child session is not accessible from this project; nothing was opened.')
  }
  return {
    status: 200,
    payload: {
      ok: true,
      session: { id: childSessionId, real: true, accessible: true },
      // The client opens it through the host's own Session navigation; the
      // server never marks a navigation it did not perform.
      navigation: 'client',
    },
  }
}

/** Convert an error into the stable JSON error body of both routes. */
export function errorPayload(error) {
  const code = error instanceof LiteError ? error.code : (error?.code ?? 'INTERNAL')
  const status = statusForCode(code)
  return {
    status,
    payload: {
      ok: false,
      error: {
        code,
        message: error instanceof LiteError
          ? error.message.slice(0, 400)
          : `The Lite request failed: ${describeError(error).slice(0, 300)}`,
      },
    },
  }
}

function statusForCode(code) {
  switch (code) {
    case 'INVALID_REQUEST':
    case 'INVALID_SETTINGS':
    case 'INVALID_CLEANUP':
    case 'INVALID_ARGUMENT':
      return 400
    case 'TREE_NOT_ACCESSIBLE':
    case 'SESSION_NOT_ACCESSIBLE':
    case 'LEAD_ONLY':
    case 'CROSS_TREE_DENIED':
      return 403
    case 'FORBIDDEN':
      return 403
    case 'DELEGATION_NOT_FOUND':
    case 'SESSION_NOT_FOUND':
      return 404
    case 'SETTINGS_CONFLICT':
    case 'CLEANUP_BLOCKED':
    case 'CANCEL_NOT_APPLIED':
    case 'STALE_EXECUTION':
    case 'TRUST_STALE':
    case 'NOT_RUNNING':
    case 'INTERRUPT_FAILED':
    case 'NEEDS_VERIFICATION':
    case 'ACTIVE_EXECUTION':
    case 'STALE_RESULT_VERSION':
    case 'RESULT_NOT_SUCCESS':
    case 'NOT_CLOSABLE':
      return 409
    case 'CAPABILITY_UNAVAILABLE':
    case 'STORAGE_WRITE_FAILED':
    case 'STORAGE_READ_FAILED':
      return 503
    case 'CONFIRMATION_REQUIRED':
      return 428
    case 'USER_ONLY':
      return 403
    case 'UNKNOWN_ACTION':
      return 400
    default:
      return 500
  }
}
