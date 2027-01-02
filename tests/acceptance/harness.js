/**
 * Acceptance evidence harness (T10).
 *
 * Every A-scenario, the cross-module walkthrough, the failure branch and the
 * failure-regression matrix runs through this module so it emits ONE
 * machine-readable record with the fields the ticket requires: scenario id,
 * host version, client, tree, delegation/execution ids, task id + revision,
 * the native actions actually observed, and pass/fail/unverified with reason.
 *
 * A tool receipt alone is never proof: scenarios assert on fake-host facts
 * (created agents, native starts/sends/claims, board revisions, storage
 * writes, notifications, timers, routes) and record those facts with the
 * verdict.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const HERE = dirname(fileURLToPath(import.meta.url))

/** DSH build this evidence was produced on. Never a formal 0.4.x release. */
export const RESEARCH_HOST = Object.freeze({
  dsh: '0.4.0-rc.2',
  kind: 'installed-0.4x',
  note: 'installed 0.4.x runtime (0.4.0-rc.2); other 0.4.x versions are not re-run here (see docs/COMPATIBILITY.md)',
})

/** Where per-scenario records are written when `LITE_ACCEPTANCE_OUT` is set. */
export const OUT_DIR = process.env.LITE_ACCEPTANCE_OUT ?? null

/** Detected DSH version beside the running Node binary, or the research host. */
export function detectedHostVersion() {
  try {
    const prefix = join(dirname(dirname(process.execPath)), 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
    if (existsSync(prefix)) return JSON.parse(readFileSync(prefix, 'utf8')).version ?? RESEARCH_HOST.dsh
  } catch {
    // Fall through to the recorded research version.
  }
  return RESEARCH_HOST.dsh
}

/** Collect the native side effects a scenario actually caused. */
export function nativeFacts(host) {
  return {
    start_calls: host.startCalls.length,
    continuation_sends: host.messageCalls.length,
    cold_resumes: host.messageCalls.filter(call => call.coldResume === true).length,
    interrupts: host.interruptCalls.length,
    activations: host.activations.length,
    task_updates: host.taskUpdates.map(update => ({ action: update.action, task_id: update.taskId, ok: update.ok !== false })),
    notifications: host.notifications.length,
    agents_created: host.facts().agentCount,
    storage_writes: host.storage.writes.length,
    business_side_effects: { ...host.sideEffects },
    routes: [...host.fetchRoutes.keys()],
    timers_pending: typeof host.scheduler.pendingCount === 'function' ? host.scheduler.pendingCount() : null,
  }
}

/**
 * Run one acceptance scenario and emit its evidence record.
 * @param {string} id - scenario id (`A01`, `W-1`, `F-3`, `R-2`, ...).
 * @param {{title: string, pass: string, client?: string, source: string, group?: string, unverified?: {part: string, reason: string}[]}} meta
 * @param {(record: object) => Promise<void>} body
 * @returns {Promise<object>} the finished record.
 */
export async function scenario(id, meta, body) {
  const record = {
    scenario: id,
    title: meta.title,
    group: meta.group ?? 'acceptance',
    source: meta.source,
    pass_condition: meta.pass,
    host: { ...RESEARCH_HOST, detected: detectedHostVersion() },
    client: meta.client ?? 'none',
    fake_host: true,
    tree: null,
    delegations: [],
    executions: [],
    tasks: [],
    native_actions: [],
    observed: [],
    unverified: [...(meta.unverified ?? [])],
    status: 'unverified',
    reason: null,
  }

  record.identity = ({ treeId, tree, delegationId, executionId, childSessionId, taskId, taskRevision }) => {
    if (treeId !== undefined) record.tree = treeId
    if (tree !== undefined) record.tree = tree.id
    if (delegationId !== undefined && !record.delegations.includes(delegationId)) record.delegations.push(delegationId)
    if (executionId !== undefined && !record.executions.includes(executionId)) record.executions.push(executionId)
    if (childSessionId !== undefined && !record.child_sessions) record.child_sessions = []
    if (childSessionId !== undefined && !record.child_sessions.includes(childSessionId)) record.child_sessions.push(childSessionId)
    if (taskId !== undefined) {
      const existing = record.tasks.find(task => task.task_id === taskId)
      if (existing === undefined) record.tasks.push({ task_id: taskId, revision: taskRevision ?? null })
      else if (taskRevision !== undefined) existing.revision = taskRevision
    }
  }
  /** Record a native host action that the assertion actually observed. */
  record.native = (action, detail) => {
    record.native_actions.push({ action, ...(detail === undefined ? {} : { detail }) })
  }
  /** Record one verified observation (the evidence behind the verdict). */
  record.saw = (claim) => {
    record.observed.push(claim)
  }
  /** Mark a part of the scenario that this environment cannot reach. */
  record.cannotVerify = (part, reason) => {
    record.unverified.push({ part, reason })
  }
  record.attach = host => {
    record.native_actions.push({ action: 'host-facts', detail: nativeFacts(host) })
    record.identity({ tree: host.root })
  }

  try {
    await body(record)
    record.status = 'pass'
    record.reason = record.unverified.length === 0
      ? 'all documented pass conditions verified on the fake host'
      : `reachable pass conditions verified; ${record.unverified.length} part(s) unverified in this environment`
  } catch (error) {
    record.status = 'fail'
    record.reason = `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`
    writeRecord(record)
    throw error
  }
  writeRecord(record)
  return record
}

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

/**
 * Evidence must be repeatable: fake-host session ids are random per run, so the
 * record stores stable aliases (`session-1`, `session-2`, ...) instead of the
 * raw UUIDs. Nothing in a record depends on wall-clock time or a local path.
 */
export function normalizeRecord(record) {
  const aliases = new Map()
  const aliasFor = (raw) => {
    const key = raw.toLowerCase()
    if (!aliases.has(key)) aliases.set(key, `session-${aliases.size + 1}`)
    return aliases.get(key)
  }
  const walk = (value) => {
    if (typeof value === 'string') {
      if (!UUID_PATTERN.test(value)) return value
      UUID_PATTERN.lastIndex = 0
      return value.replace(UUID_PATTERN, match => aliasFor(match))
    }
    if (Array.isArray(value)) return value.map(walk)
    if (value !== null && typeof value === 'object') {
      const output = {}
      for (const [key, child] of Object.entries(value)) output[key] = walk(child)
      return output
    }
    return value
  }
  const copy = walk(record)
  delete copy.stack
  delete copy.started_at
  delete copy.finished_at
  return copy
}

function writeRecord(record) {
  if (OUT_DIR === null) return
  mkdirSync(OUT_DIR, { recursive: true })
  const name = record.scenario.replace(/[^A-Za-z0-9_.-]+/g, '-')
  writeFileSync(join(OUT_DIR, `${name}.json`), `${JSON.stringify(normalizeRecord(record), null, 2)}\n`, 'utf8')
}

// ---- shared scenario helpers -------------------------------------------

/** Build a role Markdown file from the supported frontmatter subset. */
export function roleFile({ name, description = `The ${name} role.`, tools, skills, preload, model, thinking, maxSteps, body = `Instructions for ${name}.` }) {
  const lines = ['---', `name: ${name}`, `description: ${description}`]
  if (tools !== undefined) lines.push(`tools: ${JSON.stringify(tools)}`)
  if (skills !== undefined) lines.push(`skills: ${JSON.stringify(skills)}`)
  if (preload !== undefined) lines.push(`preload_skills: ${JSON.stringify(preload)}`)
  if (model !== undefined) lines.push(`model: ${model}`)
  if (thinking !== undefined) lines.push(`thinking: ${thinking}`)
  if (maxSteps !== undefined) lines.push(`max_steps: ${maxSteps}`)
  lines.push('---', '', body)
  return lines.join('\n')
}

/** Read the model-facing role list through the public AgentControl tool. */
export async function roleList(host, caller) {
  return host.callTool('AgentControl', { action: 'roles' }, caller ?? host.root)
}

export function roleEntry(list, name, source) {
  return list.roles.find(role => role.name === name && (source === undefined || role.source === source))
}

/**
 * Install a role file and approve it as the user would (the host-side user
 * action, never a model path). Returns the discovered role entry.
 */
export async function trustedRole(host, definition, { source = 'project' } = {}) {
  host.setRoleFile(source, `${definition.name}.md`, roleFile(definition))
  const list = await roleList(host)
  const entry = roleEntry(list, definition.name, source)
  if (entry === undefined) throw new Error(`acceptance harness: role ${definition.name} was not discovered`)
  await host.ctx.subagentLite.approveRoleTrust({
    roleName: definition.name,
    fingerprint: entry.fingerprint,
    projectRoot: host.projectRoot,
    approvedBy: 'user',
  })
  return entry
}

export function recordOf(host, delegationId) {
  return host.storage.records('delegations').find(record => record.delegationId === delegationId)
}

export function treeOf(host, root) {
  return host.storage.records('trees').find(tree => tree.treeId === (root?.id ?? root))
}

export function notificationText(note) {
  return note.message.content
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

export { assert }
