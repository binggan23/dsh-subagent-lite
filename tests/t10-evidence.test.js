import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { REQUIRED_SCENARIOS } from '../scripts/acceptance.mjs'

const DOCS = fileURLToPath(new URL('../docs-internal/acceptance/', import.meta.url))
// `docs-internal/` is dev-only. On `main` the evidence is absent, so these
// checks have nothing to assert against and skip instead of failing the build.
const HAS_EVIDENCE = existsSync(`${DOCS}evidence.json`)
const evidence = HAS_EVIDENCE ? JSON.parse(readFileSync(`${DOCS}evidence.json`, 'utf8')) : null
const markdown = HAS_EVIDENCE ? readFileSync(`${DOCS}SCENARIOS.md`, 'utf8') : ''
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/

test('the committed acceptance evidence is complete and every reachable assertion passed', { skip: !HAS_EVIDENCE && 'dev-only: docs-internal/ is not on this branch' }, () => {
  assert.deepEqual(evidence.required_scenarios, REQUIRED_SCENARIOS)
  const ids = evidence.scenarios.map(record => record.scenario)
  assert.deepEqual(ids, REQUIRED_SCENARIOS, 'every required scenario has a record, in report order')
  assert.equal(evidence.scenario_count, REQUIRED_SCENARIOS.length)
  assert.deepEqual(evidence.status_counts, { pass: REQUIRED_SCENARIOS.length }, 'no scenario failed or is left unverified without a record')
  for (const record of evidence.scenarios) {
    assert.equal(record.status, 'pass', `${record.scenario} passed`)
    assert.equal(typeof record.pass_condition, 'string', `${record.scenario}: pass condition recorded`)
    assert.equal(record.fake_host, true, `${record.scenario}: the fake host is explicit`)
    assert.equal(record.host.dsh, '0.4.0-rc.2')
    assert.equal(record.host.kind, 'installed-0.4x')
    assert.equal(record.client.length > 0, true, `${record.scenario}: client recorded`)
    assert.equal(record.tree !== null && record.tree !== undefined, true, `${record.scenario}: tree recorded`)
    assert.equal(record.started_at, undefined, `${record.scenario}: no wall-clock timestamp`)
    assert.equal(record.finished_at, undefined, `${record.scenario}: no wall-clock timestamp`)
    const hostFacts = record.native_actions.find(action => action.action === 'host-facts')
    assert.ok(hostFacts !== undefined, `${record.scenario}: host facts recorded alongside the tool receipts`)
    assert.ok(record.observed.length > 0 || record.unverified.length > 0, `${record.scenario}: an observation or a reasoned unverified part exists`)
    for (const item of record.unverified) {
      assert.equal(typeof item.part, 'string')
      assert.equal(typeof item.reason, 'string')
      assert.equal(item.part.length > 0 && item.reason.length > 0, true, `${record.scenario}: unverified part has a reason`)
    }
  }
  assert.equal(evidence.environment.dsh, '0.4.0-rc.2')
  assert.equal(evidence.environment.host_kind.includes('other 0.4.x versions not re-run here'), true)
  assert.equal(evidence.environment.bundle_installed, false)
})

test('the committed evidence is machine-stable: no timestamps, UUIDs or local paths, and the generated tables list every scenario', { skip: !HAS_EVIDENCE && 'dev-only: docs-internal/ is not on this branch' }, () => {
  const serialized = JSON.stringify(evidence)
  assert.equal(TIMESTAMP.test(serialized), false, 'records carry no wall-clock time')
  assert.equal(UUID.test(serialized), false, 'random fake-host session ids are stored as aliases')
  assert.equal(serialized.includes('/home/') || serialized.includes('/Users/'), false, 'no machine-specific path is recorded')
  for (const id of REQUIRED_SCENARIOS) {
    assert.match(markdown, new RegExp(`\\| ${id} \\|`), `SCENARIOS.md lists ${id}`)
  }
  assert.match(markdown, /DSH 0\.4\.0-rc\.2/)
})

test('the per-scenario evidence files match the aggregated evidence exactly and no scenario record is missing', { skip: !HAS_EVIDENCE && 'dev-only: docs-internal/ is not on this branch' }, () => {
  const dir = `${DOCS}evidence`
  assert.equal(existsSync(dir), true)
  const files = readdirSync(dir).filter(name => name.endsWith('.json')).sort()
  assert.equal(files.length, REQUIRED_SCENARIOS.length)
  for (const record of evidence.scenarios) {
    const file = `${dir}/${record.scenario}.json`
    assert.equal(existsSync(file), true, `${record.scenario}.json exists`)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), record, `${record.scenario}.json matches evidence.json`)
  }
})

test('the cost and runtime evidence record their estimator, method and measured checks', { skip: !HAS_EVIDENCE && 'dev-only: docs-internal/ is not on this branch' }, () => {
  const cost = JSON.parse(readFileSync(`${DOCS}cost.json`, 'utf8'))
  const runtime = JSON.parse(readFileSync(`${DOCS}runtime.json`, 'utf8'))
  assert.equal(cost.configurations.length, 3)
  assert.deepEqual(cost.configurations.map(item => item.configuration), ['disabled', 'builtin-role', '100-custom-roles'])
  assert.equal(cost.configurations[0].lite_attributable_tokens, 0)
  assert.equal(cost.configurations[1].lite_attributable_tokens > 0, true)
  assert.equal(cost.configurations[1].lite_attributable_tokens, cost.configurations[2].lite_attributable_tokens, 'the Lite surface does not grow with the role catalog')
  assert.equal(Object.keys(cost.discovery.builtin_role.llm_calls).length, 0, 'discovery makes no model call')
  assert.equal(Object.keys(cost.discovery.hundred_roles.llm_calls).length, 0)
  assert.equal(cost.discovery.hundred_roles.body_marker_in_payload, false)
  assert.equal(cost.discovery.hundred_roles.body_marker_in_rendered, false)
  assert.equal(cost.delegation.hundred_roles.role_body_in_lead_context, false)
  assert.equal(cost.discovery.hundred_roles.roles_returned <= 100, true)
  for (const [name, ok] of Object.entries(cost.checks)) assert.equal(ok, true, `cost check ${name}`)
  assert.equal(cost.method.estimator.includes('/home/'), false, 'the estimator provenance is not a local path')

  assert.equal(runtime.idle.after_load.timers, 0)
  assert.equal(Object.keys(runtime.idle.two_hours_after_load.llm_calls).length, 0)
  assert.equal(Object.keys(runtime.idle.two_hours_after_settle.llm_calls).length, 0)
  assert.equal(Object.keys(runtime.delegation.while_running.llm_calls).length, 0)
  assert.equal(runtime.cycles.enabled.length, runtime.cycles.cycles + 1)
  assert.equal(runtime.cycles.disabled.length, runtime.cycles.cycles)
  for (const [name, ok] of Object.entries(runtime.checks)) assert.equal(ok, true, `runtime check ${name}`)
  for (const [name, ok] of Object.entries(runtime.cycles.checks)) assert.equal(ok, true, `cycle check ${name}`)
  assert.equal(JSON.stringify(runtime).includes('/home/'), false, 'no local path in the runtime record')
})
