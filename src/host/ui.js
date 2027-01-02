/**
 * Host adapter for the Lite UI API (T08): derives the accessible projects and
 * Lead trees from native facts (`workspaceRegistry`, live `agents`, session
 * headers/titles, session persistence), the role catalog and the live tree
 * caller, then registers the two exact Fetch routes. No typert generator is
 * involved; the client calls these routes same-origin with the page cookie.
 */
import { describeError } from '../core/errors.js'
import {
  LITE_UI_API,
  buildStatePayload,
  errorPayload,
  requestIsSameOrigin,
  runUiAction,
} from './ui-routes.js'

function readService(ctx, name) {
  if (ctx === undefined || ctx === null) return undefined
  if (typeof ctx.get === 'function') return ctx.get(name)
  return ctx[name]
}

function projectTitleOf(path) {
  if (typeof path !== 'string' || path === '') return ''
  const parts = path.split('/').filter(Boolean)
  return parts.length === 0 ? path : parts[parts.length - 1]
}

/** Build the host-fact port used by the state/action handlers. */
export function createUiHostPorts(ctx, { service, hostPort, catalog }) {
  function liveRoot(treeId) {
    const agents = readService(ctx, 'agents')
    const subagents = readService(ctx, 'subagents')
    if (agents === undefined || typeof agents.get !== 'function') return undefined
    const agent = agents.get(treeId)
    if (agent === undefined || agent === null) return undefined
    if (subagents === undefined || typeof subagents.rootOf !== 'function') return agent
    try {
      return subagents.rootOf(agent) === agent ? agent : undefined
    } catch {
      return undefined
    }
  }

  function archived(treeId) {
    const registry = readService(ctx, 'workspaceRegistry')
    if (registry === undefined || registry === null) return false
    const ids = registry.archivedSessionIds
    return Array.isArray(ids) && ids.includes(treeId)
  }

  function registryOf() {
    const registry = readService(ctx, 'workspaceRegistry')
    if (registry === undefined || registry === null || typeof registry.list !== 'function') return undefined
    return registry
  }

  function workspaceMainDirectory(workspace) {
    const registry = registryOf()
    try {
      if (registry?.environments !== undefined && typeof registry.environments.mainDirectory === 'function') {
        return registry.environments.mainDirectory(workspace.defaultEnvironmentId)
      }
    } catch {
      // fall through to the path field
    }
    return typeof workspace.path === 'string' ? workspace.path : undefined
  }

  function projectOfTree(treeId, header) {
    const registry = registryOf()
    let workspace
    if (registry !== undefined && typeof registry.resolveBySession === 'function') {
      try {
        workspace = registry.resolveBySession(treeId)
      } catch {
        workspace = undefined
      }
    }
    const cwd = typeof header?.cwd === 'string' && header.cwd !== '' ? header.cwd : undefined
    const path = cwd ?? (workspace === undefined ? undefined : workspaceMainDirectory(workspace)) ?? ''
    const title = workspace !== undefined && typeof workspace.title === 'string' && workspace.title !== ''
      ? workspace.title
      : projectTitleOf(path)
    return { projectId: path, projectTitle: title }
  }

  async function titlesOf(ids) {
    const query = readService(ctx, 'sessionQuery')
    const titles = new Map()
    if (query === undefined || query === null || typeof query.readTitleSnapshots !== 'function' || ids.length === 0) {
      return titles
    }
    try {
      const results = await query.readTitleSnapshots(ids)
      for (const item of Array.isArray(results) ? results : []) {
        if (item?.status !== 'fulfilled') continue
        const title = item.value?.title?.title
        if (typeof title === 'string' && title !== '') titles.set(item.sessionId, title)
      }
    } catch {
      // Titles are presentation only.
    }
    return titles
  }

  function countDescendants(treeId) {
    const subagents = readService(ctx, 'subagents')
    if (subagents === undefined || typeof subagents.listDescendants !== 'function') return Promise.resolve(0)
    try {
      return Promise.resolve(subagents.listDescendants(treeId))
        .then(rows => (Array.isArray(rows) ? rows.length : 0))
        .catch(() => 0)
    } catch {
      return Promise.resolve(0)
    }
  }

  /**
   * Accessible projects and Lead trees. A Lead tree is visible only while a
   * live root agent exists for it and its session is not archived; a tree that
   * becomes inaccessible (root gone, session archived) and its counts
   * disappear from the payload.
   */
  async function listVisibleTrees() {
    const agents = readService(ctx, 'agents')
    if (agents === undefined || typeof agents.list !== 'function') return []
    const roots = []
    for (const agent of agents.list()) {
      if (agent === undefined || agent === null || agent.id === undefined) continue
      if (liveRoot(agent.id) !== agent) continue
      if (archived(agent.id)) continue
      roots.push(agent)
    }
    const registry = registryOf()
    const accounted = registry === undefined
      ? null
      : roots.filter((agent) => {
        try {
          return registry.resolveBySession(agent.id) !== undefined
        } catch {
          return false
        }
      })
    const visibleRoots = accounted === null ? roots : accounted
    const titles = await titlesOf(visibleRoots.map(agent => agent.id))
    const trees = []
    for (const agent of visibleRoots) {
      const project = projectOfTree(agent.id, agent.session?.header)
      trees.push({
        treeId: agent.id,
        title: titles.get(agent.id) ?? null,
        projectId: project.projectId,
        projectTitle: project.projectTitle,
        childSessionCount: await countDescendants(agent.id),
        updatedAt: agent.session?.header?.createdAt ?? null,
      })
    }
    return trees
  }

  async function visibleTree(treeId) {
    if (typeof treeId !== 'string' || treeId === '') return undefined
    const trees = await listVisibleTrees()
    return trees.find(tree => tree.treeId === treeId)
  }

  /** A project is visible only while at least one of its Lead trees is. */
  async function visibleProject(projectId) {
    if (typeof projectId !== 'string' || projectId === '') return undefined
    const trees = await listVisibleTrees()
    return trees.find(tree => tree.projectId === projectId)
  }

  /**
   * Whether one child session is real (live agent, native catalog or durable
   * session persistence) and accessible (its tree is visible and the session
   * is not archived).
   */
  /** Native child session ids of a tree once, or null when the catalog is unavailable. */
  async function treeChildIds(treeId) {
    const subagents = readService(ctx, 'subagents')
    if (subagents === undefined || typeof subagents.listDescendants !== 'function') return null
    try {
      const rows = await subagents.listDescendants(treeId)
      if (!Array.isArray(rows)) return null
      return rows.filter(row => row !== null && row !== undefined && typeof row.id === 'string').map(row => row.id)
    } catch {
      return null
    }
  }

  async function sessionAccess(childSessionId, options = {}) {
    if (typeof childSessionId !== 'string' || childSessionId === '') {
      return { real: false, accessible: false }
    }
    const agents = readService(ctx, 'agents')
    let real = agents !== undefined && typeof agents.get === 'function' && agents.get(childSessionId) !== undefined
    if (!real) {
      const seam = readService(ctx, 'liteSessionFacts')
      if (seam !== undefined && seam !== null && typeof seam.sessionFacts === 'function') {
        try {
          const facts = await seam.sessionFacts(childSessionId)
          real = facts !== undefined && facts !== null && facts.exists === true
        } catch {
          real = false
        }
      }
    }
    if (!real) {
      const persistence = readService(ctx, 'sessionPersistence')
      if (persistence !== undefined && persistence !== null && typeof persistence.stat === 'function') {
        try {
          const snapshot = await persistence.stat(childSessionId)
          real = snapshot !== undefined && snapshot !== null
        } catch {
          real = false
        }
      }
    }
    if (!real) return { real: false, accessible: false }
    if (archived(childSessionId)) return { real: true, accessible: false }
    if (typeof options.treeId === 'string' && options.treeId !== '') {
      // The caller may already have resolved the visible tree set for this
      // request; otherwise resolve it once here.
      if (options.treeAccessible !== true) {
        const tree = await visibleTree(options.treeId)
        if (tree === undefined) return { real: true, accessible: false }
      }
      const known = Array.isArray(options.descendants) ? options.descendants : await treeChildIds(options.treeId)
      if (known === null) {
        // The native descendant catalog cannot answer. Fail closed: only a
        // session that a Lite record of this visible tree tracks may be
        // opened; a real session from another tree must not pass.
        const tracked = Array.isArray(options.tracked) ? options.tracked : []
        if (!tracked.includes(childSessionId)) return { real: true, accessible: false }
      } else if (!known.includes(childSessionId)) {
        return { real: true, accessible: false }
      }
    }
    return { real: true, accessible: true }
  }

  async function roleCatalog(projectRoot) {
    const facts = await hostPort.roleFacts(undefined, projectRoot)
    return catalog.list({ projectRoot, knownTools: facts.knownTools, knownSkills: facts.knownSkills })
  }

  async function treeCaller(treeId) {
    if (typeof hostPort.treeCaller !== 'function') return undefined
    try {
      const caller = hostPort.treeCaller(treeId)
      return caller ?? undefined
    } catch {
      return undefined
    }
  }

  /**
   * Native descendants of a tree that have no Lite delegation record. They
   * are exposed as monitored-only entries: no delegation id, no queue
   * position, and no user action is ever offered for them.
   */
  async function listNativeChildren(treeId, knownChildIds) {
    const subagents = readService(ctx, 'subagents')
    if (subagents === undefined || typeof subagents.listDescendants !== 'function') return []
    let rows
    try {
      rows = await subagents.listDescendants(treeId)
    } catch {
      return []
    }
    const known = new Set(Array.isArray(knownChildIds) ? knownChildIds : [])
    return (Array.isArray(rows) ? rows : [])
      .filter(row => row !== null && row !== undefined && typeof row.id === 'string' && !known.has(row.id))
      .slice(0, 50)
      .map(row => ({
        session_id: row.id,
        member_name: typeof row.path === 'string' && row.path !== '' ? row.path : null,
        depth: Number.isInteger(row.depth) ? row.depth : null,
        external_only: true,
      }))
  }

  return {
    listVisibleTrees,
    visibleTree,
    visibleProject,
    sessionAccess,
    treeChildIds,
    roleCatalog,
    treeCaller,
    listNativeChildren,
  }
}

/** A degraded (no managed mode) state payload with capability notices only. */
export function degradedStatePayload({ capabilities, failure, generatedAt }) {
  const view = capabilities ?? {}
  return {
    version: 1,
    generated_at: generatedAt ?? Date.now(),
    degraded: true,
    read_only: true,
    ...(failure === undefined || failure === null ? {} : {
      failure: {
        code: typeof failure.code === 'string' ? failure.code.slice(0, 120) : 'CAPABILITY_UNAVAILABLE',
        detail: typeof failure.detail === 'string' ? failure.detail.slice(0, 400) : '',
      },
    }),
    capabilities: {
      mode: 'degraded',
      auto_stop_allowed: false,
      critical: (view.critical ?? []).slice(0, 8),
      optional: (view.optional ?? []).slice(0, 8),
    },
    notices: (view.notices ?? []).slice(0, 8).map(notice => ({
      code: notice.code,
      severity: notice.severity ?? 'error',
      ...(notice.capability === undefined ? {} : { capability: notice.capability }),
      message: typeof notice.message === 'string' ? notice.message.slice(0, 400) : '',
    })),
    projects: [],
    tree: null,
    settings: null,
    cleanup: null,
    roles: { available: false, reason: 'NO_MANAGED_MODE', entries: [] },
    actions: { cancel: false, stop: false, trust_approve: false, trust_revoke: false, settings_update: false, cleanup: false, open_session: false, lead_only: [] },
  }
}

function jsonResponse(payload, status) {
  return Response.json(payload, {
    status,
    headers: { 'cache-control': 'no-store' },
  })
}

/**
 * Register the two exact routes on a context that has `connection`. The host
 * fence makes exact routes owner-only; every resource is re-checked here too.
 */
export function registerLiteUiRoutes(scope, options) {
  const { service, ports, degraded, failure } = options
  scope.effect(() => scope.connection.fetch.register({
    path: LITE_UI_API.statePath,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      try {
        if (!requestIsSameOrigin(request)) {
          return jsonResponse({ ok: false, error: { code: 'FORBIDDEN', message: 'Cross-site Lite state requests are refused.' } }, 403)
        }
        if (degraded !== undefined) {
          return jsonResponse(degradedStatePayload({ capabilities: degraded, failure, generatedAt: Date.now() }), 200)
        }
        const url = new URL(request.url)
        const query = {
          tree: url.searchParams.get('tree') ?? undefined,
          project: url.searchParams.get('project') ?? undefined,
          roles: url.searchParams.get('roles') ?? undefined,
          cleanup: url.searchParams.get('cleanup') ?? undefined,
        }
        const payload = await buildStatePayload({ ports: { service, host: ports }, query })
        return jsonResponse(payload, 200)
      } catch (error) {
        const { status, payload } = errorPayload(error)
        return jsonResponse(payload, status)
      }
    },
  }), 'subagent-lite:ui-state-route')

  scope.effect(() => scope.connection.fetch.register({
    path: LITE_UI_API.actionPath,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      try {
        if (!requestIsSameOrigin(request)) {
          return jsonResponse({ ok: false, error: { code: 'FORBIDDEN', message: 'Cross-site Lite action requests are refused.' } }, 403)
        }
        if (degraded !== undefined) {
          return jsonResponse({
            ok: false,
            error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Managed delegation is off; no Lite UI action is available.' },
          }, 403)
        }
        let body
        try {
          body = await request.json()
        } catch {
          return jsonResponse({ ok: false, error: { code: 'INVALID_REQUEST', message: 'The request body must be valid JSON.' } }, 400)
        }
        const result = await runUiAction({ ports: { service, host: ports }, body })
        return jsonResponse(result.payload, result.status)
      } catch (error) {
        const { status, payload } = errorPayload(error)
        return jsonResponse(payload, status)
      }
    },
  }), 'subagent-lite:ui-action-route')
}
