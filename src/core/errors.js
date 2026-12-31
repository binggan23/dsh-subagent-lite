/**
 * Error vocabulary for subagent-lite. A plain Error subclass (no host imports)
 * so tool failures keep a stable, actionable `code` on the DSH tool surface.
 */
export class LiteError extends Error {
  /**
   * @param {string} code - stable failure code for tests and the model.
   * @param {string} message - actionable, model-facing explanation.
   * @param {{ cause?: unknown }} [options] - optional underlying cause.
   */
  constructor(code, message, options) {
    super(message)
    this.name = 'LiteError'
    this.code = code
    if (options?.cause !== undefined) this.cause = options.cause
  }
}

/** Best-effort stable code/diagnostic text of any thrown value. */
export function describeError(error) {
  if (error === null || error === undefined) return 'unknown error'
  if (typeof error === 'string') return error
  if (typeof error === 'object') {
    const name = typeof error.name === 'string' && error.name !== '' ? error.name : 'Error'
    const code = typeof error.code === 'string' && error.code !== '' ? `${error.code}` : undefined
    const message = typeof error.message === 'string' && error.message !== '' ? error.message : undefined
    if (code !== undefined && message !== undefined) return `${name} ${code}: ${message}`
    if (code !== undefined) return `${name} ${code}`
    if (message !== undefined) return `${name}: ${message}`
  }
  return String(error)
}

/** Stable code of a thrown host error, when it carries one. */
export function errorCodeOf(error) {
  return error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : null
}
