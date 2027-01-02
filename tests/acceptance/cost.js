/**
 * Cost and context measurement for the first-request prompt (T10, part B).
 *
 * Everything here is measured against the fake host and the real plugin code.
 * No model is called: the numbers come from
 *
 *   1. the tool definitions the plugin actually registers on `ctx.tools`
 *      (read back through the public `ctx.tools.getAll()` seam), and
 *   2. the system-prompt sections the plugin actually registers
 *      (`systemPrompt.sections()` on the fake host; the real host assembles the
 *      same section texts before the first request).
 *
 * Prices use the host's own estimator when it is installed
 * (`@deepseek-ai/dsh-token-meter/estimate`: 4 chars/token, 4 tokens per block,
 * 4 tokens of role framing), otherwise an identically documented local
 * approximation. `estimateToolsTokens`/`estimateSystemMessage` semantics are
 * mirrored exactly so the two agree.
 *
 * The measurement is a pure function of the plugin's registrations, so it is
 * reproducible: the same build produces byte-identical numbers.
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Fixed-density fallback matching the host estimator's constants. */
export const FALLBACK_ESTIMATOR = Object.freeze({ charsPerToken: 4, blockOverhead: 4, roleOverhead: 4 })

/**
 * Locate the estimate module of an installed DSH, if any.
 * @returns {string|null} absolute directory of `dsh-token-meter/lib/types`.
 */
export function installedEstimatorDir() {
  const prefix = join(dirname(dirname(process.execPath)), 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-token-meter')
  return existsSync(join(prefix, 'lib', 'types', 'estimate.js')) ? join(prefix, 'lib', 'types') : null
}

/**
 * Load the host's estimator, or the documented fallback.
 * @returns {Promise<{estimator: object, source: string}>} pricing functions plus their provenance.
 */
export async function loadEstimator() {
  const dir = installedEstimatorDir()
  if (dir !== null) {
    const module = await import(pathToFileURL(join(dir, 'estimate.js')).href)
    if (typeof module.estimateSystemMessage === 'function' && typeof module.estimateToolsTokens === 'function') {
      return {
        source: 'installed host @deepseek-ai/dsh-token-meter/estimate (estimateSystemMessage + estimateToolsTokens); resolved relative to the running node binary, not recorded as a local path',
        estimator: {
          systemMessage: text => module.estimateSystemMessage({ role: 'system', content: [{ type: 'text', text }] }),
          tools: schema => module.estimateToolsTokens({ tools: schema }),
          ...FALLBACK_ESTIMATOR,
        },
      }
    }
  }
  return {
    source: `documented fallback: ceil(chars/${FALLBACK_ESTIMATOR.charsPerToken}) + ${FALLBACK_ESTIMATOR.blockOverhead} per block, ${FALLBACK_ESTIMATOR.roleOverhead} role framing`,
    estimator: {
      systemMessage(text) {
        const trimmed = text.trim()
        return trimmed === '' ? 0 : Math.ceil(trimmed.length / FALLBACK_ESTIMATOR.charsPerToken) + FALLBACK_ESTIMATOR.roleOverhead
      },
      tools(schema) {
        if (!Array.isArray(schema) || schema.length === 0) return 0
        return Math.ceil(JSON.stringify(schema).length / FALLBACK_ESTIMATOR.charsPerToken) + FALLBACK_ESTIMATOR.blockOverhead
      },
      ...FALLBACK_ESTIMATOR,
    },
  }
}

/** The JSON Schema a registered tool actually publishes to the model. */
export function toolSchemaOf(definition) {
  return {
    name: definition.name,
    description: definition.description ?? '',
    parameters: definition.parameters ?? { type: 'object' },
  }
}

/**
 * Serialize one tool into the canonical request shape used for pricing.
 * Mirrors `estimateToolsTokens`' input: the request envelope's tool list.
 */
export function canonicalToolList(definitions) {
  return definitions.map(toolSchemaOf).sort((left, right) => left.name.localeCompare(right.name))
}

/** A stable digest of the Lite-owned prompt/context surface (to prove it is bounded). */
export function surfaceDigest(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)
}

/**
 * Measure the first-request input surface attributable to Lite.
 * @param {{tools: Function[], promptTexts: string[], estimator: object, label: string}} input
 */
export function measureSurface({ tools, promptTexts, estimator, label }) {
  const toolList = canonicalToolList(tools)
  const toolTokens = estimator.tools(toolList)
  const sectionTokens = promptTexts.reduce((sum, text) => sum + estimator.systemMessage(text), 0)
  return {
    configuration: label,
    tools: toolList.map(tool => tool.name),
    tool_definition_chars: toolList.length === 0 ? 0 : JSON.stringify(toolList).length,
    tool_definition_tokens: toolTokens,
    lite_prompt_sections: promptTexts.length,
    lite_prompt_chars: promptTexts.reduce((sum, text) => sum + text.length, 0),
    lite_prompt_tokens: sectionTokens,
    total_first_request_tokens: toolTokens + sectionTokens,
    surface_digest: surfaceDigest({ toolList, promptTexts }),
  }
}

/**
 * The Lite-owned prompt text one agent actually reads.
 *
 * B2 replaced the additive `subagent-lite:*` section with a same-name
 * `team:policy` override on the Agent's own scope. So the attributable text is
 * no longer a section added beside the native one: it is the corrected Teams
 * policy that REPLACES the native text for a managed Agent, and only while
 * Teams is enabled for it. A managed Agent with Teams off contributes nothing.
 * @param {object} host - the fake host.
 * @param {object} agent - the Agent whose prompt is measured.
 * @returns {string[]} the Lite-attributable section texts.
 */
export function litePromptTexts(host, agent) {
  const sections = host.assembleSystemPrompt(agent)
  const attributable = []
  for (const section of sections) {
    if (section.name.startsWith('subagent-lite')) {
      attributable.push(section.text)
      continue
    }
    // The Teams policy is Lite's text only when Lite registered the override on
    // this Agent's own scope; the native global section is not Lite's surface.
    if (section.name === 'team:policy' && host.ctx.systemPrompt.agentScopedSections(agent).some(item => item.name === 'team:policy')) {
      attributable.push(section.text)
    }
  }
  return attributable
}

/** The tool definitions the plugin itself registered (not the native ones). */
export function liteToolDefinitions(host) {
  return host.tools.getAll(host.root).filter(definition => definition.name === 'Agent' || definition.name === 'AgentControl')
}
