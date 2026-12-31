/**
 * Host model/thinking selection for one delegation. Resolves the single-run
 * override over the role default over the inherited parent route, enforces the
 * host allowlist (when the host exposes one), validates the exact route and
 * reasoning effort through `ctx.llm.resolveCallConfig`, and returns only the
 * agentOptions for this execution — it never changes the parent or a default.
 */
import { describeError, errorCodeOf, LiteError } from '../core/errors.js'

function readService(ctx, name) {
  if (ctx === undefined || ctx === null) return undefined
  if (typeof ctx.get === 'function') return ctx.get(name)
  return ctx[name]
}

/**
 * Parse a model reference: `provider/model`, or a plain model id resolved
 * against the current provider. Throws INVALID_MODEL_FORMAT with guidance.
 */
export function parseModelReference(raw, baseProvider, label = 'model') {
  if (typeof raw !== 'string') {
    throw new LiteError('INVALID_MODEL_FORMAT', `${label} must be a string using "provider/model" or a plain model id.`)
  }
  const value = raw.trim()
  if (value === '' || /\s/u.test(value)) {
    throw new LiteError('INVALID_MODEL_FORMAT', `${label} ${JSON.stringify(raw)} is invalid. Use "provider/model" (for example "openai/gpt-5") or a plain model id resolved against the current provider.`)
  }
  const slash = value.indexOf('/')
  if (slash === -1) {
    if (baseProvider === undefined || baseProvider === null || baseProvider === '') {
      throw new LiteError('INVALID_MODEL_FORMAT', `${label} ${JSON.stringify(raw)} is a plain model id but the current provider is unknown. Use "provider/model".`)
    }
    return { provider: baseProvider, model: value }
  }
  const provider = value.slice(0, slash)
  const model = value.slice(slash + 1)
  if (provider === '' || model === '' || model.startsWith('/')) {
    throw new LiteError('INVALID_MODEL_FORMAT', `${label} ${JSON.stringify(raw)} is invalid. Use "provider/model" with both parts non-empty.`)
  }
  return { provider, model }
}

/**
 * Create the model resolver over host facts.
 * @param {object} ctx - plugin context (reads `llm`, `subagentModelSelection`).
 */
export function createModelResolver(ctx) {
  /** @returns {Promise<{agentOptions: object|undefined}>} */
  return async function resolveModel({ caller, role, model, thinking, signal }) {
    const overrideModel = typeof model === 'string' && model !== '' ? model : null
    const overrideThinking = typeof thinking === 'string' && thinking !== '' ? thinking : null
    const roleModel = typeof role?.model === 'string' && role.model !== '' ? role.model : null
    const roleThinking = typeof role?.thinking === 'string' && role.thinking !== '' ? role.thinking : null
    if (overrideModel === null && overrideThinking === null && roleModel === null && roleThinking === null) {
      return { agentOptions: undefined }
    }

    const parentSelection = typeof caller?.agent?.model?.current === 'function'
      ? caller.agent.model.current()
      : readService(ctx, 'agentDefaultModel')?.currentSelection?.()
    const parentProvider = parentSelection?.provider
    const parentModel = parentSelection?.model

    let provider
    let modelId
    let effort
    let explicitModel = false
    if (overrideModel !== null) {
      // A model override resolves a plain id against the role provider (when
      // the role names one) or the inherited provider. Its effort is the
      // override's, or the new model's default — the parent's never leaks.
      let baseProvider = parentProvider
      if (roleModel !== null) {
        const slash = roleModel.indexOf('/')
        if (slash > 0) baseProvider = roleModel.slice(0, slash)
      }
      const ref = parseModelReference(overrideModel, baseProvider, 'model')
      provider = ref.provider
      modelId = ref.model
      effort = overrideThinking
      explicitModel = true
    } else if (roleModel !== null) {
      const ref = parseModelReference(roleModel, parentProvider, 'role model')
      provider = ref.provider
      modelId = ref.model
      effort = overrideThinking ?? roleThinking
      explicitModel = true
    } else {
      if (parentProvider === undefined || parentModel === undefined) {
        throw new LiteError('MODEL_UNAVAILABLE', 'Cannot resolve the current model route for this thinking override. Ensure the Lead agent has a model selection, or set a full "provider/model".')
      }
      provider = parentProvider
      modelId = parentModel
      effort = overrideThinking ?? roleThinking
    }
    if (effort !== null && effort !== undefined) {
      if (typeof effort !== 'string' || effort.trim() === '' || /\s/u.test(effort)) {
        throw new LiteError('INVALID_THINKING', `thinking ${JSON.stringify(effort)} is invalid; use a model reasoning effort id such as "low", "medium", or "high".`)
      }
      effort = effort.trim()
    } else {
      effort = undefined
    }

    // Host allowlist: an explicit route must be allowed by the host's
    // subagent model selection setting when that service exists.
    const selectionService = readService(ctx, 'subagentModelSelection')
    if (explicitModel && selectionService !== undefined && typeof selectionService.allowedRoutes === 'function') {
      let routes
      try {
        routes = selectionService.allowedRoutes()
      } catch (error) {
        throw new LiteError('MODEL_NOT_ALLOWED', `The host subagent model selection setting is invalid: ${describeError(error)}. No delegation was started; fix the setting and try again.`, { cause: error })
      }
      if (routes === undefined) {
        // Disabled: explicit selection is limited to the inherited parent route.
        if (provider !== parentProvider || modelId !== parentModel) {
          throw new LiteError('MODEL_NOT_ALLOWED', `Model route "${provider}/${modelId}" is not allowed: host subagent model selection is disabled, so an explicit route must match the current parent route "${parentProvider ?? 'unknown'}/${parentModel ?? 'unknown'}". Enable allowed models in DSH settings or use the parent route.`)
        }
      } else if (!routes.some(route => route.provider === provider && route.model === modelId)) {
        throw new LiteError('MODEL_NOT_ALLOWED', `Model route "${provider}/${modelId}" is not in the host's allowed subagent models (${routes.map(route => `${route.provider}/${route.model}`).join(', ') || 'none'}). Choose an allowed route or update the host setting.`)
      }
    }

    const llm = readService(ctx, 'llm')
    if (llm === undefined || typeof llm.resolveCallConfig !== 'function') {
      throw new LiteError('MODEL_UNAVAILABLE', `Cannot validate model "${provider}/${modelId}"${effort === undefined ? '' : ` with thinking "${effort}"`}: the host llm service is unavailable. Nothing was started.`)
    }
    try {
      if (typeof llm.isModelInCatalog === 'function') {
        const known = await llm.isModelInCatalog(provider, modelId)
        if (known === false) {
          throw new LiteError('MODEL_NOT_FOUND', `Model "${provider}/${modelId}" is not in the host model catalog. Use an available provider/model.`)
        }
      }
      const resolved = await llm.resolveCallConfig({
        provider,
        model: modelId,
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
      }, signal)
      // Deliberately do not forward a resolved *default* effort: an omitted
      // effort lets the host clear the inherited parent effort on a route
      // change and apply the new model's default itself.
      return {
        agentOptions: {
          provider: resolved?.provider ?? provider,
          model: resolved?.model ?? modelId,
          reasoningEffort: effort,
        },
      }
    } catch (error) {
      if (error instanceof LiteError) throw error
      const code = errorCodeOf(error)
      if (code === 'UNSUPPORTED_REASONING_EFFORT') {
        throw new LiteError('THINKING_NOT_SUPPORTED', `Model "${provider}/${modelId}" does not support thinking effort ${JSON.stringify(effort)} (${describeError(error)}). Choose a supported effort or omit thinking to use the model default. Nothing was started.`, { cause: error })
      }
      if (code === 'UNKNOWN_MODEL' || code === 'NO_ADAPTER' || code === 'MODEL_NOT_FOUND' || code === 'LLM_PROVIDER_NOT_FOUND') {
        throw new LiteError('MODEL_NOT_FOUND', `Model "${provider}/${modelId}" is not available on this host (${describeError(error)}). Choose an available provider/model. Nothing was started.`, { cause: error })
      }
      throw new LiteError('MODEL_UNAVAILABLE', `Could not validate model "${provider}/${modelId}"${effort === undefined ? '' : ` with thinking "${effort}"`}: ${describeError(error)}. Nothing was started.`, { cause: error })
    }
  }
}
