#!/usr/bin/env node
/**
 * `npm run acceptance` — the T10 acceptance gate.
 *
 * 1. Runs the scenario suite (`tests/t10-acceptance.test.js`) with evidence
 *    output enabled, so every A01–A19 / walkthrough / failure branch /
 *    regression scenario writes its machine-readable record.
 * 2. Aggregates the records into `docs-internal/acceptance/evidence.json` and
 *    `docs-internal/acceptance/SCENARIOS.md`, failing when any required scenario is
 *    missing, failed, or claims unverified parts without a reason.
 * 3. Re-runs the compatibility matrix with the installed host's own evaluator
 *    and stores the rows in evidence.json (skipped with a reason when no DSH
 *    is installed beside this node binary).
 * 4. Re-measures cost and runtime and fails on drift from the committed
 *    `docs-internal/acceptance/cost.json` / `runtime.json`.
 *
 * Exit code: 0 only when every reachable assertion passes.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
export const DOCS_DIR = join(ROOT, 'docs-internal', 'acceptance')
export const EVIDENCE_DIR = join(DOCS_DIR, 'evidence')

/** The scenario ids the acceptance gate requires, in report order. */
export const REQUIRED_SCENARIOS = [
  ...Array.from({ length: 19 }, (_, index) => `A${String(index + 1).padStart(2, '0')}`),
  'W',
  'F',
  'C',
  'R1',
  'R2',
  'R3',
  'R4',
  'R5',
  'R6',
  'R7',
  'R8',
]

const GROUP_ORDER = { acceptance: 0, walkthrough: 1, 'failure-branch': 2, regression: 3 }

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...(options.env ?? {}) },
    timeout: options.timeout ?? 300_000,
  })
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '', signal: result.signal }
}

/** Locate an installed DSH package root beside this node binary, if any. */
export function installedDshDir() {
  const prefix = join(dirname(dirname(process.execPath)), 'lib', 'node_modules', '@deepseek-ai', 'dsh')
  return existsSync(join(prefix, 'package.json')) ? prefix : null
}

function sortKey(id) {
  if (/^A\d\d$/.test(id)) return [0, Number(id.slice(1))]
  if (id === 'W') return [1, 0]
  if (id === 'F') return [1, 1]
  if (id === 'C') return [1, 2]
  if (/^R\d+$/.test(id)) return [2, Number(id.slice(1))]
  return [3, 0]
}

function compareIds(left, right) {
  const [leftGroup, leftIndex] = sortKey(left)
  const [rightGroup, rightIndex] = sortKey(right)
  return leftGroup - rightGroup || leftIndex - rightIndex
}

function loadEvidence() {
  if (!existsSync(EVIDENCE_DIR)) return []
  return readdirSync(EVIDENCE_DIR)
    .filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(readFileSync(join(EVIDENCE_DIR, name), 'utf8')))
    .sort((left, right) => compareIds(left.scenario, right.scenario))
}

function validateEvidence(records) {
  const problems = []
  const byId = new Map(records.map(record => [record.scenario, record]))
  for (const id of REQUIRED_SCENARIOS) {
    const record = byId.get(id)
    if (record === undefined) {
      problems.push(`${id}: no evidence record was produced`)
      continue
    }
    if (record.status !== 'pass') problems.push(`${id}: status is ${record.status} — ${record.reason ?? 'no reason recorded'}`)
    for (const item of record.unverified ?? []) {
      if (typeof item.part !== 'string' || item.part === '' || typeof item.reason !== 'string' || item.reason === '') {
        problems.push(`${id}: unverified entry without a part/reason: ${JSON.stringify(item)}`)
      }
    }
    if (record.host?.dsh !== '0.4.0-rc.2' || record.host?.kind !== 'installed-0.4x') {
      problems.push(`${id}: host environment is not the recorded 0.4.x runtime`)
    }
    if (record.fake_host !== true) problems.push(`${id}: evidence must record the fake host explicitly`)
  }
  return { problems, byId }
}

function scenarioTable(records) {
  const lines = [
    '| scenario | group | verdict | unverified parts | tree | delegations | executions | tasks (id@revision) | key native actions |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ]
  for (const record of records) {
    const native = record.native_actions
      .filter(item => item.action !== 'host-facts')
      .map(item => item.action)
    const uniqueNative = [...new Set(native)]
    const tasks = record.tasks.map(task => `${task.task_id}@${task.revision ?? '?'}`)
    lines.push(`| ${record.scenario} | ${record.group} | ${record.status}${(record.unverified ?? []).length > 0 ? ' (partial)' : ''} | ${(record.unverified ?? []).length} | ${record.tree ?? '—'} | ${record.delegations.join(', ') || '—'} | ${record.executions.join(', ') || '—'} | ${tasks.join(', ') || '—'} | ${uniqueNative.join(', ') || '—'} |`)
  }
  return lines.join('\n')
}

function unverifiedTable(records) {
  const rows = []
  for (const record of records) {
    for (const item of record.unverified ?? []) rows.push(`| ${record.scenario} | ${item.part} | ${item.reason} |`)
  }
  if (rows.length === 0) return '_No scenario has unverified parts._'
  return ['| scenario | unverified part | reason |', '| --- | --- | --- |', ...rows].join('\n')
}

function renderScenariosMarkdown(records, compat) {
  const counts = records.reduce((acc, record) => {
    acc.total += 1
    acc[record.status] = (acc[record.status] ?? 0) + 1
    acc.unverified_parts += (record.unverified ?? []).length
    return acc
  }, { total: 0, pass: 0, fail: 0, unverified: 0, unverified_parts: 0 })
  return `# Acceptance scenarios (T10) — generated evidence summary

Generated by \`npm run acceptance\` from the per-scenario records in
\`docs-internal/acceptance/evidence.json\` (written by \`tests/t10-acceptance.test.js\`
through \`tests/acceptance/harness.js\`). Re-running the suite reproduces this
table: records contain no wall-clock time and no machine-specific session ids
(random fake-host ids are stored as \`session-N\` aliases).

- Environment: DSH 0.4.0-rc.2 (inside the supported 0.4 line); fake host; no live
  client, no bundle installation, no second 0.4.x version.
- Scenarios: ${counts.total} (pass ${counts.pass}, fail ${counts.fail},
  unverified ${counts.unverified}); unverified parts recorded with reasons:
  ${counts.unverified_parts}.

## Scenarios

${scenarioTable(records)}

## Unverified parts (recorded, not passed)

${unverifiedTable(records)}

## Compatibility matrix (re-run by the gate)

${compat.skipped === true
    ? `Skipped: ${compat.reason}`
    : `Evaluator: installed host's own \`evaluatePluginCompatibility\` (dsh-app-boot ${compat.evaluator_version}); installed runtime ${compat.installed_runtime}: **${compat.installed_verdict}** (inside the supported 0.4 line).\n\n| candidate | expected | actual | verdict |\n| --- | --- | --- | --- |\n${compat.rows.map(row => `| ${row.version} | ${row.expected} | ${row.actual} | ${row.ok ? 'OK' : 'MISMATCH'} |`).join('\n')}\n\nMatrix result: **${compat.ok ? 'matches expected verdicts' : 'MISMATCH'}**.`}
`
}

async function compatibilityEvidence() {
  const dshDir = installedDshDir()
  if (dshDir === null) {
    return { skipped: true, reason: 'no installed @deepseek-ai/dsh was found beside this node binary' }
  }
  try {
    const { CANDIDATES, MANIFEST_PATH, checkCompatibilityMatrix, loadHostEvaluator } = await import('./verify-compat.mjs')
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))
    const loaded = await loadHostEvaluator(dshDir)
    const result = checkCompatibilityMatrix(manifest, loaded.evaluate)
    const installed = result.rows.find(row => row.version === loaded.version)
    return {
      skipped: false,
      evaluator: 'installed host evaluatePluginCompatibility (dsh-app-boot)',
      evaluator_version: loaded.version,
      installed_runtime: loaded.version,
      installed_verdict: installed === undefined ? 'not-a-candidate' : installed.actual,
      candidates: CANDIDATES.map(candidate => ({ version: candidate.version, expected: candidate.expected })),
      rows: result.rows.map(row => ({ version: row.version, expected: row.expected, actual: row.actual, ok: row.ok })),
      ok: result.ok,
      failures: result.failures,
    }
  } catch (error) {
    return { skipped: false, ok: false, error: String(error?.message ?? error), rows: [] }
  }
}

async function main() {
  const problems = []
  const log = []

  // `main` ships user docs only: the acceptance evidence lives in
  // docs-internal/, which stays on dev. Say so and do not run a gate whose
  // inputs are absent by design, instead of reporting a drift.
  if (!existsSync(DOCS_DIR)) {
    process.stdout.write(`acceptance: SKIPPED — ${DOCS_DIR.replace(ROOT + '/', '')} is absent on this branch (dev-only inputs); the scenario gate runs on dev.\n`)
    return 0
  }

  // 1. Fresh evidence directory, then the scenario suite.
  rmSync(EVIDENCE_DIR, { recursive: true, force: true })
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  log.push('acceptance: running tests/t10-acceptance.test.js')
  const suite = run(process.execPath, ['--test', 'tests/t10-acceptance.test.js'], { env: { LITE_ACCEPTANCE_OUT: EVIDENCE_DIR } })
  const summaryLine = suite.stdout.split('\n').filter(line => /^ℹ (tests|pass|fail) /.test(line)).join(' · ')
  log.push(`acceptance: suite ${suite.status === 0 ? 'passed' : 'FAILED'} (${summaryLine})`)
  if (suite.status !== 0) {
    problems.push('the scenario suite exited non-zero')
    const failures = suite.stdout.split('\n').filter(line => /^✖ /.test(line)).slice(0, 40)
    for (const line of failures) log.push(`  ${line}`)
    if (suite.stderr.trim() !== '') log.push(suite.stderr.trim().split('\n').slice(-10).join('\n'))
  }

  // 2. Evidence records: complete, all pass, every unverified part reasoned.
  const records = loadEvidence()
  const { problems: evidenceProblems } = validateEvidence(records)
  problems.push(...evidenceProblems)
  const compat = await compatibilityEvidence()
  if (compat.skipped !== true && compat.ok !== true) problems.push('the compatibility matrix did not match the expected verdicts')

  const evidence = {
    environment: {
      dsh: '0.4.0-rc.2',
      host_kind: 'installed 0.4.x runtime (0.4.0-rc.2); other 0.4.x versions not re-run here',
      host: 'fake host tests/fake-host.js',
      client: 'none (no live browser); client.js evaluated through a fake module loader in A18',
      bundle_installed: false,
      profile_changed: false,
    },
    generated_by: 'scripts/acceptance.mjs (npm run acceptance)',
    required_scenarios: REQUIRED_SCENARIOS,
    scenario_count: records.length,
    status_counts: records.reduce((acc, record) => {
      acc[record.status] = (acc[record.status] ?? 0) + 1
      return acc
    }, {}),
    unverified_parts: records.reduce((sum, record) => sum + (record.unverified ?? []).length, 0),
    compat,
    scenarios: records,
  }
  writeFileSync(join(DOCS_DIR, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
  writeFileSync(join(DOCS_DIR, 'SCENARIOS.md'), renderScenariosMarkdown(records, compat), 'utf8')
  log.push(`acceptance: wrote evidence.json (${records.length} scenarios) and SCENARIOS.md`)

  // 3. Measurements must match the committed docs.
  for (const [label, script] of [['cost', 'scripts/measure-cost.mjs'], ['runtime', 'scripts/measure-runtime.mjs']]) {
    const result = run(process.execPath, [script])
    log.push(`acceptance: ${label} measurement ${result.status === 0 ? 'matches the committed numbers' : 'DRIFTED or failed'}`)
    if (result.status !== 0) {
      problems.push(`${label} measurement check failed`)
      if (result.stderr.trim() !== '') log.push(`  ${result.stderr.trim().split('\n').slice(-5).join('\n')}`)
    }
  }

  // 4. Verdict.
  process.stdout.write(`${log.join('\n')}\n`)
  if (problems.length > 0) {
    process.stderr.write(`\nacceptance: FAILED\n${problems.map(problem => `  - ${problem}`).join('\n')}\n`)
    return 1
  }
  const counts = evidence.status_counts
  process.stdout.write(`\nacceptance: OK — ${records.length} scenarios (${Object.entries(counts).map(([status, count]) => `${status} ${count}`).join(', ')}), ${evidence.unverified_parts} unverified part(s) recorded with reasons\n`)
  return 0
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  process.exitCode = await main()
}
