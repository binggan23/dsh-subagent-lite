#!/usr/bin/env node
/**
 * T10 part B — measured cost and context numbers (docs-internal/acceptance/COST.md).
 *
 * Three configurations are measured under identical conditions on the fake
 * host with the real plugin code:
 *   1. plugin disabled (native tools only, no Lite prompt section),
 *   2. plugin enabled with only the built-in role,
 *   3. plugin enabled with 100 custom user roles.
 *
 * Measured, not asserted from theory:
 *   - first-request input tokens attributable to Lite = its tool definitions
 *     + its system-prompt section, priced with the host's own estimator when
 *     installed (documented fallback otherwise);
 *   - the role-discovery payload (one AgentControl call) with 1 vs 100 roles,
 *     including the rendered text the model would see;
 *   - one full delegation: tool calls made, returned payload size, and proof
 *     that no role body appears in the Lead's context;
 *   - LLM-service calls made during discovery (must be zero) and during a
 *     delegation (model-plan validation only; no completion call exists).
 *
 * Usage:
 *   node scripts/measure-cost.mjs            # verify docs-internal/acceptance/cost.json is current
 *   node scripts/measure-cost.mjs --write    # (re)write cost.json and COST.md
 *   node scripts/measure-cost.mjs --print    # print the JSON only
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'
import { createFakeHost } from '../tests/fake-host.js'
import { roleFile } from '../tests/acceptance/harness.js'
import {
  loadEstimator,
  litePromptTexts,
  liteToolDefinitions,
  measureSurface,
} from '../tests/acceptance/cost.js'

const HERE = dirname(fileURLToPath(import.meta.url))
export const DOCS_DIR = resolve(HERE, '..', 'docs-internal', 'acceptance')
export const JSON_PATH = join(DOCS_DIR, 'cost.json')
export const MD_PATH = join(DOCS_DIR, 'COST.md')

const ROLE_COUNT = 100
const BODY_MARKER = 'ROLE-BODY-MARKER'

/** Instrument every method of the host LLM service the plugin could call. */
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

function visibleDefinitions(host) {
  const visible = new Set(host.visibleToolNames(host.root))
  return host.tools.getAll(host.root).filter(definition => visible.has(definition.name))
}

function customRole(index) {
  const number = String(index).padStart(3, '0')
  return {
    name: `role-${number}`,
    description: `Custom role ${number}: a bounded description that stays short.`,
    tools: ['read', 'grep'],
    body: `${BODY_MARKER}-${number}: this instruction text must stay out of the Lead context.`,
  }
}

async function installCustomRoles(host) {
  for (let index = 1; index <= ROLE_COUNT; index++) {
    const role = customRole(index)
    host.setRoleFile('user', `${role.name}.md`, roleFile(role))
  }
}

/** One measured configuration. */
async function configuration(label, { enabled, customRoles }) {
  // Agent Teams is enabled in every configuration so the comparison is
  // apples-to-apples: the native `team:policy` section exists either way, and a
  // managed configuration REPLACES it with the corrected text (B2) instead of
  // adding a second statement beside it.
  const host = createFakeHost({ teams: true })
  if (customRoles) await installCustomRoles(host)
  if (enabled) await apply(host.ctx)
  const definitions = visibleDefinitions(host)
  const liteTools = enabled ? liteToolDefinitions(host) : []
  const promptTexts = enabled ? litePromptTexts(host, host.root) : []
  return { host, definitions, liteTools, promptTexts, label }
}

/** Role-discovery and one-delegation measurements for one host. */
async function measureDiscoveryAndDelegation(host, estimator) {
  const llm = instrumentLlm(host)
  resetCounters(llm)

  // Discovery: one AgentControl roles call.
  const rolesArgs = { action: 'roles' }
  const discoveryStart = { startCalls: host.startCalls.length, activations: host.activations.length }
  const roles = await host.callTool('AgentControl', rolesArgs, host.root)
  const rendered = host.renderTool('AgentControl', rolesArgs, roles).map(block => block.text).join('\n')
  const discovery = {
    tool_calls: 1,
    roles_returned: roles.roles.length,
    roles_total: roles.total ?? roles.roles.length,
    truncated: roles.truncated === true,
    payload_chars: JSON.stringify(roles).length,
    rendered_chars: rendered.length,
    rendered_estimated_tokens: Math.ceil(rendered.length / 4),
    llm_calls: { ...llm },
    native_starts: host.startCalls.length - discoveryStart.startCalls,
    native_activations: host.activations.length - discoveryStart.activations,
    role_bodies_in_payload: roles.roles.filter(role => Object.hasOwn(role, 'instructions') || Object.hasOwn(role, 'body')).length,
    body_marker_in_payload: JSON.stringify(roles).includes(BODY_MARKER),
    body_marker_in_rendered: rendered.includes(BODY_MARKER),
    description_chars_max: Math.max(0, ...roles.roles.map(role => String(role.description ?? '').length)),
  }
  resetCounters(llm)

  // One full delegation with a role body marker.
  const targetRole = roles.roles.find(role => role.name === 'role-001') ?? roles.roles.find(role => role.name === 'general-purpose')
  const agentArgs = { role: targetRole.name, lifetime: 'temporary', task: 'Measured task.', name: 'measured-worker' }
  const receipt = await host.callTool('Agent', agentArgs, host.root)
  const receiptRendered = host.renderTool('Agent', agentArgs, receipt).map(block => block.text).join('\n')
  const activation = host.activations.at(-1)
  if (activation !== undefined) activation.settle({ output: [{ type: 'text', text: 'measured work done' }], stopReason: 'completed' })
  await host.waitFor(() => host.storage.records('delegations').some(record => record.delegationId === receipt.delegation_id && record.result.version >= 1))
  const notices = host.notifications.map(note => note.message.content.map(block => block.text ?? '').join(''))
  const leadContext = [
    ...host.assembleSystemPrompt(host.root).map(section => section.text),
    JSON.stringify(receipt),
    receiptRendered,
    ...notices,
  ].join('\n')
  const delegation = {
    tool_calls: 1,
    receipt_chars: JSON.stringify(receipt).length,
    receipt_rendered_chars: receiptRendered.length,
    notification_chars: notices.reduce((sum, text) => sum + text.length, 0),
    child_prompt_chars: host.startCalls.at(-1)?.prompt?.[0]?.text?.length ?? 0,
    role_body_in_lead_context: leadContext.includes(BODY_MARKER),
    lead_context_chars: leadContext.length,
    llm_calls: { ...llm },
    no_completion_api_on_host: !Object.keys(llm).some(name => /complete|chat|generate|stream/i.test(name)),
  }
  return { discovery, delegation }
}

/**
 * Run the whole measurement.
 * @returns {Promise<object>} JSON-serializable results.
 */
export async function measureCost() {
  const { estimator, source } = await loadEstimator()

  const disabled = await configuration('disabled', { enabled: false, customRoles: false })
  const builtin = await configuration('builtin-role', { enabled: true, customRoles: false })
  const roles100 = await configuration('100-custom-roles', { enabled: true, customRoles: true })

  const surfaces = []
  const configs = [
    ['disabled', disabled],
    ['builtin-role', builtin],
    ['100-custom-roles', roles100],
  ]
  for (const [label, item] of configs) {
    const surface = measureSurface({ tools: item.definitions, promptTexts: item.promptTexts, estimator, label })
    const liteSurface = measureSurface({ tools: item.liteTools, promptTexts: item.promptTexts, estimator, label: `${label}:lite-only` })
    surfaces.push({
      ...surface,
      lite_tool_names: liteSurface.tools,
      lite_tool_tokens: liteSurface.tool_definition_tokens,
      lite_tool_chars: liteSurface.tool_definition_chars,
      lite_prompt_sections: liteSurface.lite_prompt_sections,
      lite_prompt_tokens: liteSurface.lite_prompt_tokens,
      lite_prompt_chars: liteSurface.lite_prompt_chars,
      lite_attributable_tokens: liteSurface.tool_definition_tokens + liteSurface.lite_prompt_tokens,
      visible_tool_names: surface.tools,
      total_tools: item.definitions.length,
      hidden_native_creation_tools: disabled.definitions
        .filter(definition => !item.definitions.some(other => other.name === definition.name))
        .map(definition => definition.name),
    })
  }
  const baseline = surfaces[0]
  for (const surface of surfaces) {
    surface.total_tokens = surface.tool_definition_tokens + surface.lite_prompt_tokens
    surface.net_delta_vs_disabled = surface.total_tokens - baseline.total_tokens
  }
  const builtinDiscovery = await measureDiscoveryAndDelegation(builtin.host, estimator)
  const roles100Measurement = await measureDiscoveryAndDelegation(roles100.host, estimator)

  return {
    method: {
      host: 'fake host (tests/fake-host.js) with the real plugin code (index.js -> src/host/plugin.js)',
      tool_definitions: 'the definitions actually visible to the Lead agent after registration, read via ctx.tools.getAll() and ctx.visibleToolNames(root); priced as the canonical request tool list {name, description, parameters}',
      prompt_sections: 'the system-prompt text actually attributable to the plugin for the Lead, read via host.assembleSystemPrompt(root): the corrected `team:policy` text this plugin registers on the managed Agent\u2019s own scope (B2). It REPLACES the native Teams policy of the same name rather than adding a section beside it, so this number is not an addition to the native prompt.',
      estimator: source,
      estimator_constants: { chars_per_token: 4, block_overhead: 4, role_overhead: 4 },
      model_calls: 'every method of the host LLM service is instrumented; the fake host has no completion API, so any model call would appear here',
      conditions: 'same fake host defaults (one root agent, native tool set, fake-provider/fake-model, fake workspace); only the role catalog differs',
    },
    role_count: ROLE_COUNT,
    configurations: surfaces,
    discovery: { builtin_role: builtinDiscovery.discovery, hundred_roles: roles100Measurement.discovery },
    delegation: { builtin_role: builtinDiscovery.delegation, hundred_roles: roles100Measurement.delegation },
    checks: {
      discovery_makes_zero_model_calls: Object.keys(builtinDiscovery.discovery.llm_calls).length === 0
        && Object.keys(roles100Measurement.discovery.llm_calls).length === 0,
      role_bodies_not_in_lead_context: !roles100Measurement.delegation.role_body_in_lead_context
        && !roles100Measurement.discovery.body_marker_in_payload
        && !roles100Measurement.discovery.body_marker_in_rendered,
      role_list_bounded: roles100Measurement.discovery.roles_returned <= ROLE_COUNT
        && roles100Measurement.discovery.description_chars_max <= 240,
      lite_surface_independent_of_role_count:
        surfaces[1].lite_attributable_tokens === surfaces[2].lite_attributable_tokens
        && surfaces[1].lite_prompt_sections === surfaces[2].lite_prompt_sections,
    },
  }
}

/** Render the measured numbers as the committed COST.md document. */
export function renderCostMarkdown(data) {
  const row = surface => `| ${surface.configuration} | ${surface.total_tools} | ${surface.tool_definition_chars} | ${surface.tool_definition_tokens} | ${surface.lite_prompt_sections} | ${surface.lite_prompt_chars} | ${surface.lite_prompt_tokens} | ${surface.lite_attributable_tokens} | ${surface.total_tokens} | ${surface.net_delta_vs_disabled} |`
  const builtin = data.discovery.builtin_role
  const hundred = data.discovery.hundred_roles
  const builtinDelegation = data.delegation.builtin_role
  const hundredDelegation = data.delegation.hundred_roles
  return `# Cost and context measurement (T10, part B)

Generated by \`node scripts/measure-cost.mjs --write\`. The numbers are measured
against the fake host and the real plugin code; re-running the command on the
same build reproduces this file byte for byte. \`npm run acceptance\` re-measures
and fails when \`docs-internal/acceptance/cost.json\` drifts from this document.

**Environment.** ${data.method.host}. DSH ${'0.4.0-rc.2'} (inside the supported 0.4 line)
(no formal 0.4.x host, no live model, no browser). Estimator: ${data.method.estimator}.

## Method

- Tool definitions: ${data.method.tool_definitions}.
- System prompt: ${data.method.prompt_sections}.
- Conditions: ${data.method.conditions}.
- Model calls: ${data.method.model_calls}.

## First-request input surface

"Lite attributable" = the tool definitions the plugin registers (\`Agent\`,
\`AgentControl\`) plus the Teams policy text it makes the Lead read. That prompt
text is a REPLACEMENT, not an addition: Lite registers \`team:policy\` on the
managed Agent's own scope, so it supersedes the native section of the same name
(B2). Both configurations run with Agent Teams enabled, so the native policy
text exists at the same price either way and the delta below is exactly Lite's
own tools. "Total" = every tool definition visible to the Lead plus the prompt
text the Lead reads. The delta also accounts for the two native creation tools
that managed mode hides.

| configuration | visible tools | tool chars | tool tokens | Lite prompt sections | Lite prompt chars | Lite prompt tokens | Lite attributable tokens | total tokens | net delta vs disabled |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
${data.configurations.map(row).join('\n')}

Hidden native creation tools in managed mode: ${data.configurations[1].hidden_native_creation_tools.map(name => `\`${name}\``).join(', ')}.

## Role discovery (one \`AgentControl\` roles call)

| roles in catalog | returned | total | truncated | payload chars | rendered chars | rendered est. tokens | max description chars | role bodies in payload | model calls | native starts |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 built-in | ${builtin.roles_returned} | ${builtin.roles_total} | ${builtin.truncated} | ${builtin.payload_chars} | ${builtin.rendered_chars} | ${builtin.rendered_estimated_tokens} | ${builtin.description_chars_max} | ${builtin.role_bodies_in_payload} | ${Object.keys(builtin.llm_calls).length} | ${builtin.native_starts} |
| ${data.role_count} custom | ${hundred.roles_returned} | ${hundred.roles_total} | ${hundred.truncated} | ${hundred.payload_chars} | ${hundred.rendered_chars} | ${hundred.rendered_estimated_tokens} | ${hundred.description_chars_max} | ${hundred.role_bodies_in_payload} | ${Object.keys(hundred.llm_calls).length} | ${hundred.native_starts} |

- The role catalog stays bounded at ${data.role_count} entries; every entry
  carries a bounded description and no instruction body
  (body markers in payload/rendered: ${hundred.body_marker_in_payload}/${hundred.body_marker_in_rendered}).
- Role discovery makes **zero** model calls in both configurations and starts
  no native child.

## One full delegation

| configuration | tool calls | receipt chars | receipt rendered chars | notification chars | child prompt chars | role body in Lead context | Lead context chars | model-service calls |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| built-in role | ${builtinDelegation.tool_calls} | ${builtinDelegation.receipt_chars} | ${builtinDelegation.receipt_rendered_chars} | ${builtinDelegation.notification_chars} | ${builtinDelegation.child_prompt_chars} | ${builtinDelegation.role_body_in_lead_context} | ${builtinDelegation.lead_context_chars} | ${JSON.stringify(builtinDelegation.llm_calls)} |
| ${data.role_count} custom roles | ${hundredDelegation.tool_calls} | ${hundredDelegation.receipt_chars} | ${hundredDelegation.receipt_rendered_chars} | ${hundredDelegation.notification_chars} | ${hundredDelegation.child_prompt_chars} | ${hundredDelegation.role_body_in_lead_context} | ${hundredDelegation.lead_context_chars} | ${JSON.stringify(hundredDelegation.llm_calls)} |

- The role instruction body appears only in the child's prompt
  (${hundredDelegation.child_prompt_chars} chars), never in the Lead's system
  prompt, tool receipts or notifications.
- The only LLM-service calls during a delegation are model-plan validation
  (\`resolveCallConfig\`, \`isModelInCatalog\`); no completion call is made by the
  plugin, and the fake host exposes no completion API
  (none present: ${hundredDelegation.no_completion_api_on_host}).

## Checks

| check | result |
| --- | --- |
| discovery makes zero model calls | ${data.checks.discovery_makes_zero_model_calls} |
| role bodies not in the Lead context | ${data.checks.role_bodies_not_in_lead_context} |
| role list bounded (<= ${data.role_count}, descriptions <= 240 chars) | ${data.checks.role_list_bounded} |
| Lite prompt/tool surface independent of the role count | ${data.checks.lite_surface_independent_of_role_count} |

**What this does and does not prove.** It proves the plugin's registered
tool/prompt surface, the bounded role view and the absence of model calls for
discovery on the fake host. It does not prove exact tokenizer counts (the host
estimator is a fixed-density heuristic) or behaviour with a real model context
window; the real client/LLM environment is unverified in this phase.
`
}

async function main(argv) {
  const write = argv.includes('--write')
  const print = argv.includes('--print')
  const data = await measureCost()
  if (print) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
    return 0
  }
  if (write) {
    mkdirSync(DOCS_DIR, { recursive: true })
    writeFileSync(JSON_PATH, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
    writeFileSync(MD_PATH, renderCostMarkdown(data), 'utf8')
    process.stdout.write(`measure-cost: wrote ${JSON_PATH.replace(resolve(HERE, '..') + '/', '')} and COST.md\n`)
    return 0
  }
  if (!existsSync(JSON_PATH)) {
    process.stderr.write('measure-cost: docs-internal/acceptance/cost.json is missing; run `node scripts/measure-cost.mjs --write`\n')
    return 1
  }
  const committed = JSON.parse(readFileSync(JSON_PATH, 'utf8'))
  // Compare the MEASUREMENTS only. `method.estimator` names which estimator was
  // available in this environment (the installed host's, or the documented
  // fallback), so a bare checkout and a developer machine would otherwise
  // report a drift when every measured number is identical.
  const normalized = withoutProvenance(data)
  const expected = withoutProvenance(committed)
  if (JSON.stringify(expected) !== JSON.stringify(normalized)) {
    process.stderr.write(`measure-cost: measured numbers differ from docs-internal/acceptance/cost.json; re-run with --write and review the diff\n`)
    return 1
  }
  if (committed?.method?.estimator !== data?.method?.estimator) {
    process.stdout.write(`measure-cost: estimator provenance differs (committed: ${committed?.method?.estimator}; here: ${data?.method?.estimator}) — not a drift\n`)
  }
  const checks = data.checks
  const failed = Object.entries(checks).filter(([, ok]) => ok !== true)
  if (failed.length > 0) {
    process.stderr.write(`measure-cost: checks failed: ${failed.map(([name]) => name).join(', ')}\n`)
    return 1
  }
  process.stdout.write(`measure-cost: measured numbers match cost.json; ${Object.keys(checks).length} checks pass\n`)
  return 0
}

/**
 * Drop environment-provenance fields so two runs in different environments
 * compare on their measurements alone.
 * @param {object} data - a cost document.
 * @returns {object} a copy without `method.estimator`.
 */
function withoutProvenance(data) {
  if (data === null || typeof data !== 'object') return data
  const copy = JSON.parse(JSON.stringify(data))
  if (copy.method !== undefined && copy.method !== null) delete copy.method.estimator
  return copy
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  process.exitCode = await main(process.argv.slice(2))
}
