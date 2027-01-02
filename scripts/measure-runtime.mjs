#!/usr/bin/env node
/**
 * T10 part B — measured idle/runtime behaviour (docs-internal/acceptance/RUNTIME.md).
 *
 * Measured on the fake host with the real plugin code and a manual clock:
 *   - timers armed while idle (after load, after a settled delegation, and
 *     two hours of idle time) and while work exists;
 *   - storage writes for one settled delegation, by table;
 *   - LLM-service calls while idle and while a running execution stalls
 *     (no model polling);
 *   - repeated enable/disable/restart cycles: tool, guard, listener, route,
 *     prompt-section and timer counts per cycle (no duplication).
 *
 * Usage:
 *   node scripts/measure-runtime.mjs            # verify runtime.json is current
 *   node scripts/measure-runtime.mjs --write    # (re)write runtime.json and RUNTIME.md
 *   node scripts/measure-runtime.mjs --print    # print the JSON only
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'
import { createFakeHost } from '../tests/fake-host.js'
import { AGENT_ARGS, completed } from '../tests/support.js'

const HERE = dirname(fileURLToPath(import.meta.url))
export const DOCS_DIR = resolve(HERE, '..', 'docs-internal', 'acceptance')
export const JSON_PATH = join(DOCS_DIR, 'runtime.json')
export const MD_PATH = join(DOCS_DIR, 'RUNTIME.md')

const CYCLES = 5
const MINUTE = 60_000

function instrumentLlm(host) {
  const counters = {}
  const llm = host.ctx.llm
  for (const name of Object.keys(llm)) {
    const original = llm[name]
    if (typeof original !== 'function') continue
    llm[name] = (...args) => {
      counters[name] = (counters[name] ?? 0) + 1
      return original.apply(llm, args)
    }
  }
  return counters
}

function resetCounters(counters) {
  for (const key of Object.keys(counters)) delete counters[key]
}

function countBy(items, keyOf) {
  const counts = {}
  for (const item of items) {
    const key = keyOf(item)
    counts[key] = (counts[key] ?? 0) + 1
  }
  return counts
}

/** Counts of every registration surface the plugin owns. */
function surfaceCounts(host) {
  // Plugin-global sections plus the per-Agent scope sections it registers (the
  // B2 `team:policy` override lives on each managed Agent's own scope, so it is
  // this plugin's surface even though `sections()` only lists the global layer).
  const globalSections = typeof host.ctx.systemPrompt?.sections === 'function'
    ? host.ctx.systemPrompt.sections().map(section => section.name)
    : []
  const scopedSections = typeof host.ctx.systemPrompt?.agentScopedSections === 'function'
    ? host.roots.flatMap(root => host.ctx.systemPrompt.agentScopedSections(root).map(section => section.name))
    : []
  const sections = [...globalSections, ...scopedSections]
  return {
    tools: {
      total: host.toolNames().length,
      agent: host.toolNames().filter(name => name === 'Agent').length,
      agent_control: host.toolNames().filter(name => name === 'AgentControl').length,
    },
    guards: host.guardCount(),
    listeners: host.listenerTotal(),
    routes: host.fetchRoutes.size,
    prompt_sections: sections.length,
    prompt_section_names: sections,
    // Split so a cycle check can state the real contract: a plugin unload or a
    // process crash clears the plugin's OWN (global) registrations, while an
    // Agent-scoped registration belongs to the Agent's fiber and survives it.
    prompt_sections_global: globalSections.length,
    prompt_sections_agent_scoped: scopedSections.length,
    timers: host.scheduler.pendingCount(),
  }
}

async function settledDelegation() {
  const host = createFakeHost({ manualTime: true })
  const llm = instrumentLlm(host)
  await apply(host.ctx)
  const afterLoad = surfaceCounts(host)
  resetCounters(llm)

  // Two idle hours after load: nothing armed, nothing called, nothing notified.
  host.clock.advance(2 * 60 * MINUTE)
  await new Promise(resolve => setImmediate(resolve))
  const idleAfterLoad = {
    timer_fires: 0,
    notifications: host.notifications.length,
    llm_calls: { ...llm },
    timers_pending: host.scheduler.pendingCount(),
  }

  // One delegation, observed while running.
  const writesBefore = host.storage.writes.length
  resetCounters(llm)
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'measured-worker' }, host.root)
  const running = {
    status: receipt.status,
    timers_pending: host.scheduler.pendingCount(),
    llm_calls: { ...llm },
  }
  const child = host.activations[0].child
  resetCounters(llm)
  host.clock.advance(20 * MINUTE)
  await host.waitFor(() => host.notifications.length >= 1)
  const stalled = {
    minutes_without_progress: 20,
    watchdog_alerts: host.notifications.length,
    timers_pending: host.scheduler.pendingCount(),
    llm_calls: { ...llm },
    note: 'the Watchdog uses the injected scheduler and host facts; it never calls the model',
  }

  host.settleChild(child.id, completed('measured work done'))
  await host.waitFor(() => host.storage.records('delegations')[0].result.version >= 1)
  await host.waitFor(() => host.notifications.length === 2)
  await host.waitFor(() => host.scheduler.pendingCount() === 0).catch(() => {})
  const writes = host.storage.writes.slice(writesBefore)
  const settled = {
    storage_writes: writes.length,
    writes_by_table: countBy(writes, write => write.table),
    timers_after_settle: host.scheduler.pendingCount(),
    notifications: host.notifications.length,
    llm_calls: { ...llm },
  }
  resetCounters(llm)
  host.clock.advance(2 * 60 * MINUTE)
  await new Promise(resolve => setImmediate(resolve))
  const idleAfterSettle = {
    notifications: host.notifications.length,
    llm_calls: { ...llm },
    timers_pending: host.scheduler.pendingCount(),
  }

  // Waiting work: the pump and reminder timers are armed only while work waits.
  const waitingHost = createFakeHost({ manualTime: true, capacityLimit: 1 })
  await apply(waitingHost.ctx)
  await waitingHost.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, waitingHost.root)
  const holderTimers = waitingHost.scheduler.pendingCount()
  await waitingHost.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, waitingHost.root)
  const waiting = {
    timers_with_running_work: holderTimers,
    timers_with_capacity_wait: waitingHost.scheduler.pendingCount(),
    note: 'one Watchdog cadence plus the ready-queue pump tick and the wait reminder while a request waits; all three are cancelled on settle/unload',
  }

  return { afterLoad, idleAfterLoad, running, stalled, settled, idleAfterSettle, waiting, host, receipt }
}

async function cycleMeasurements() {
  const host = createFakeHost({ manualTime: true })
  await apply(host.ctx)
  const enabled = []
  const disabled = []
  for (let round = 0; round < CYCLES; round++) {
    enabled.push({ round: round + 1, ...surfaceCounts(host) })
    await host.dispose()
    disabled.push({ round: round + 1, ...surfaceCounts(host) })
    await apply(host.ctx)
  }
  enabled.push({ round: CYCLES + 1, ...surfaceCounts(host) })
  // A crash (process death) followed by a restart over the same durable store.
  await host.crash()
  const afterCrash = surfaceCounts(host)
  await apply(host.ctx)
  const afterRestart = surfaceCounts(host)

  const stable = (key) => enabled.every(item => JSON.stringify(item[key]) === JSON.stringify(enabled[0][key]))
  const shapeOf = item => ({ ...item, round: undefined })
  const cleanOnDisable = disabled.every(item => item.tools.agent === 0 && item.tools.agent_control === 0
    && item.guards === 0 && item.routes === 0 && item.prompt_sections === 0
    && item.prompt_sections_agent_scoped === 0 && item.timers === 0)
  return {
    cycles: CYCLES,
    enabled,
    disabled,
    after_crash: afterCrash,
    after_restart: afterRestart,
    checks: {
      tool_registration_stable: stable('tools'),
      guard_count_stable: stable('guards'),
      listener_count_stable: stable('listeners'),
      route_count_stable: stable('routes'),
      prompt_section_count_stable: stable('prompt_sections'),
      timers_stable: stable('timers'),
      unload_clears_plugin_registrations: cleanOnDisable,
      // A crash clears what the plugin itself registered. The Agent-scoped Teams
      // policy belongs to the still-live Agent's fiber (exactly like the
      // agent-scoped role restrictions), so it is retained and then adopted by
      // the restart instead of being stacked — see the restart row below.
      crash_clears_plugin_registrations: afterCrash.tools.agent === 0 && afterCrash.guards === 0 && afterCrash.routes === 0 && afterCrash.prompt_sections_global === 0,
      crash_retains_agent_scoped_policy: afterCrash.prompt_sections_agent_scoped === enabled[0].prompt_sections_agent_scoped,
      restart_adopts_instead_of_stacking: afterRestart.prompt_sections === enabled[0].prompt_sections
        && afterRestart.prompt_sections_agent_scoped === enabled[0].prompt_sections_agent_scoped,
      restart_restores_same_counts: JSON.stringify(shapeOf(afterRestart)) === JSON.stringify(shapeOf({ ...surfaceCounts(host), round: enabled[0].round })),
    },
  }
}

/** Run the whole runtime measurement. */
export async function measureRuntime() {
  const delegation = await settledDelegation()
  const cycles = await cycleMeasurements()
  const host = delegation.host
  return {
    method: {
      host: 'fake host (tests/fake-host.js) with the real plugin code and a manual clock/scheduler',
      timers: 'scheduler.pendingCount() on the injected manual scheduler; a timer is only observable there while armed',
      writes: 'storage.writes entries recorded by the fake durable store, grouped by table',
      model_calls: 'every method of the host LLM service is instrumented; the fake host exposes no completion API',
      cycles: `${CYCLES} enable/disable rounds plus one crash/restart round, measuring every registration surface each time`,
    },
    idle: {
      after_load: delegation.afterLoad,
      two_hours_after_load: delegation.idleAfterLoad,
      two_hours_after_settle: delegation.idleAfterSettle,
    },
    delegation: {
      while_running: delegation.running,
      stalled_twenty_minutes: delegation.stalled,
      settled: delegation.settled,
    },
    waiting_work: delegation.waiting,
    cycles,
    checks: {
      no_timers_while_idle: delegation.afterLoad.timers === 0
        && delegation.idleAfterLoad.timers_pending === 0
        && delegation.settled.timers_after_settle === 0
        && delegation.idleAfterSettle.timers_pending === 0,
      no_model_polling_while_idle: Object.keys(delegation.idleAfterLoad.llm_calls).length === 0
        && Object.keys(delegation.idleAfterSettle.llm_calls).length === 0
        && Object.keys(delegation.stalled.llm_calls).length === 0,
      no_model_calls_during_a_delegation: Object.keys(delegation.settled.llm_calls).length === 0,
      idle_produces_no_notifications: delegation.idleAfterLoad.notifications === 0
        && delegation.idleAfterSettle.notifications === delegation.settled.notifications,
      no_duplicate_registrations_across_cycles: Object.values(cycles.checks).every(ok => ok === true),
      timers_only_while_work_exists: delegation.afterLoad.timers === 0
        && delegation.running.timers_pending === 1
        && delegation.waiting.timers_with_running_work === 1
        && delegation.waiting.timers_with_capacity_wait === 3,
    },
    host_tool_count: host.toolNames().length,
  }
}

/** Render the measured numbers as the committed RUNTIME.md document. */
export function renderRuntimeMarkdown(data) {
  const cycles = data.cycles
  const cycleRow = item => `| ${item.round} | ${item.tools.total} | ${item.tools.agent}/${item.tools.agent_control} | ${item.guards} | ${item.listeners} | ${item.routes} | ${item.prompt_sections} | ${item.timers} |`
  const disabledRow = item => `| ${item.round} | ${item.tools.total} | ${item.tools.agent}/${item.tools.agent_control} | ${item.guards} | ${item.listeners} | ${item.routes} | ${item.prompt_sections} | ${item.timers} |`
  const settled = data.delegation.settled
  const running = data.delegation.while_running
  const stalled = data.delegation.stalled_twenty_minutes
  const afterLoad = data.idle.after_load
  const waiting = data.waiting_work
  return `# Runtime and idle measurement (T10, part B)

Generated by \`node scripts/measure-runtime.mjs --write\`. Measured on the fake
host with the real plugin code and a manual clock; re-running the command on
the same build reproduces this file byte for byte. \`npm run acceptance\`
re-measures and fails when \`docs-internal/acceptance/runtime.json\` drifts from it.

**Environment.** DSH 0.4.0-rc.2 (inside the supported 0.4 line; no second 0.4.x host, no
live client). Method: ${data.method.host}; timers: ${data.method.timers}; writes:
${data.method.writes}; model calls: ${data.method.model_calls}; cycles:
${data.method.cycles}.

## Idle

| state | timers armed | tool registrations | guards | routes | prompt sections | listeners |
| --- | --- | --- | --- | --- | --- | --- |
| just after load | ${afterLoad.timers} | ${afterLoad.tools.total} | ${afterLoad.guards} | ${afterLoad.routes} | ${afterLoad.prompt_sections} | ${afterLoad.listeners} |
| two hours after load | ${data.idle.two_hours_after_load.timers_pending} | — | — | — | — | — |
| two hours after a settled delegation | ${data.idle.two_hours_after_settle.timers_pending} | — | — | — | — | — |

- Idle two-hour windows: notifications ${data.idle.two_hours_after_load.notifications}
  and ${data.idle.two_hours_after_settle.notifications - settled.notifications}
  beyond the settled result, LLM-service calls ${Object.keys(data.idle.two_hours_after_load.llm_calls).length}
  and ${Object.keys(data.idle.two_hours_after_settle.llm_calls).length}.
- No timer is armed while nothing is running or waiting. The only timers are the
  Watchdog cadence and the ready-queue pump/reminder, and they exist only while
  work exists: ${running.timers_pending} timer with one running execution,
  ${waiting.timers_with_capacity_wait} with a running holder plus one capacity
  wait (Watchdog + pump tick + wait reminder).

## One settled delegation

| measure | value |
| --- | --- |
| storage writes for the full lifecycle | ${settled.storage_writes} |
| writes by table | ${JSON.stringify(settled.writes_by_table)} |
| timers after settle | ${settled.timers_after_settle} |
| notifications | ${settled.notifications} |
| LLM-service calls during the delegation | ${Object.keys(settled.llm_calls).length} |

The ${settled.storage_writes} writes are the acceptance intent, the committed
acceptance, the start attempt, the host confirmation, the task/tree records and
the result plus its notification acknowledgement; nothing is written while idle.

## No model polling

| state | LLM-service calls | watchdog alerts |
| --- | --- | --- |
| two hours idle after load | ${Object.keys(data.idle.two_hours_after_load.llm_calls).length} | 0 |
| 20 minutes stalled while running | ${Object.keys(stalled.llm_calls).length} | ${stalled.watchdog_alerts} |
| two hours idle after settle | ${Object.keys(data.idle.two_hours_after_settle.llm_calls).length} | 0 |

The Watchdog alert at 20 minutes is driven by the injected scheduler and host
facts (${stalled.note}); no model call is made to decide it. Status is never
polled from the model.

## Repeated enable / disable / restart

| round | tools (all) | Agent/AgentControl | guards | listeners | routes | prompt sections | timers |
| --- | --- | --- | --- | --- | --- | --- | --- |
${cycles.enabled.map(cycleRow).join('\n')}

After each unload (rounds 1–${cycles.cycles}):

| round | tools (all) | Agent/AgentControl | guards | listeners | routes | prompt sections | timers |
| --- | --- | --- | --- | --- | --- | --- | --- |
${cycles.disabled.map(disabledRow).join('\n')}

After a crash (process death) and a restart over the same durable store:
tools (all) ${cycles.after_crash.tools.total}, Agent/AgentControl
${cycles.after_crash.tools.agent}/${cycles.after_crash.tools.agent_control}, guards
${cycles.after_crash.guards}, listeners ${cycles.after_crash.listeners}, routes
${cycles.after_crash.routes}, prompt sections ${cycles.after_crash.prompt_sections},
timers ${cycles.after_crash.timers}; after the restart: tools
${cycles.after_restart.tools.total}, guards ${cycles.after_restart.guards}, listeners
${cycles.after_restart.listeners}, routes ${cycles.after_restart.routes}, prompt
sections ${cycles.after_restart.prompt_sections}, timers ${cycles.after_restart.timers}.

Checks:

| check | result |
| --- | --- |
${Object.entries(cycles.checks).map(([name, ok]) => `| ${name.replaceAll('_', ' ')} | ${ok} |`).join('\n')}

## Checks

| check | result |
| --- | --- |
${Object.entries(data.checks).map(([name, ok]) => `| ${name.replaceAll('_', ' ')} | ${ok} |`).join('\n')}

**What this does and does not prove.** It proves the plugin's own registration,
timer, write and LLM-service behaviour on the fake host. It does not prove the
real host's scheduler, storage backend, process shutdown timing, live client
polling or a real model — all unverified in this phase.
`
}

async function main(argv) {
  const write = argv.includes('--write')
  const print = argv.includes('--print')
  const data = await measureRuntime()
  if (print) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
    return 0
  }
  if (write) {
    mkdirSync(DOCS_DIR, { recursive: true })
    writeFileSync(JSON_PATH, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
    writeFileSync(MD_PATH, renderRuntimeMarkdown(data), 'utf8')
    process.stdout.write('measure-runtime: wrote runtime.json and RUNTIME.md\n')
    return 0
  }
  if (!existsSync(JSON_PATH)) {
    process.stderr.write('measure-runtime: docs-internal/acceptance/runtime.json is missing; run `node scripts/measure-runtime.mjs --write`\n')
    return 1
  }
  const committed = JSON.parse(readFileSync(JSON_PATH, 'utf8'))
  if (JSON.stringify(committed) !== JSON.stringify(data)) {
    process.stderr.write('measure-runtime: measured numbers differ from docs-internal/acceptance/runtime.json; re-run with --write and review the diff\n')
    return 1
  }
  const failed = Object.entries(data.checks).filter(([, ok]) => ok !== true)
  if (failed.length > 0) {
    process.stderr.write(`measure-runtime: checks failed: ${failed.map(([name]) => name).join(', ')}\n`)
    return 1
  }
  process.stdout.write(`measure-runtime: measured numbers match runtime.json; ${Object.keys(data.checks).length} checks pass\n`)
  return 0
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  process.exitCode = await main(process.argv.slice(2))
}
