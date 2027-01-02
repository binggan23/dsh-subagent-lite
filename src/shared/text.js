/**
 * Bounds and text hardening shared by core and host adapters. Everything a
 * subagent or a host produces is untrusted text when it leaves this plugin:
 * bound it and redact credential-shaped substrings before storing, notifying,
 * or rendering it to the Lead.
 */

export const LIMITS = Object.freeze({
  /** Stored and returned result summary (characters). */
  RESULT_SUMMARY_MAX: 2000,
  /** Stored and returned failure diagnostic (characters). */
  RESULT_DIAGNOSTIC_MAX: 1000,
  /** One Lead notification (characters). */
  NOTIFICATION_MAX: 4000,
  /** Delegations shown by one AgentControl status list. */
  STATUS_LIST_MAX: 20,
  /** Roles shown by one AgentControl roles call. */
  ROLE_LIST_MAX: 100,
  /** Role description shown by AgentControl roles. */
  ROLE_DESCRIPTION_MAX: 240,
  /** Accepted work description (characters). */
  TASK_TEXT_MAX: 100_000,
  /** Rendered tool content (characters). */
  RENDER_MAX: 4000,
  /** One handoff question or resume instruction (characters). */
  HANDOFF_QUESTION_MAX: 4000,
})

const REDACTIONS = [
  [/-{5}BEGIN [A-Z0-9 ]*PRIVATE KEY-{5}[\s\S]*?-{5}END [A-Z0-9 ]*PRIVATE KEY-{5}/g, '[redacted private key]'],
  [/\b(?:sk|pk|rk|ak)[-_][A-Za-z0-9_-]{8,}\b/g, '[redacted]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, '[redacted]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]'],
  [/((?:api[_-]?key|token|secret|password|passwd|authorization|credential)\s*[:=]\s*)["']?[^\s"',;]{4,}/gi, '$1[redacted]'],
  [/((?:api[_-]?key|token|secret|password)\b\s+is\s+)["']?[^\s"',;]{4,}/gi, '$1[redacted]'],
  [/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[redacted]@'],
]

/** Redact credential-shaped substrings without changing ordinary prose. */
export function redactSecrets(text) {
  if (typeof text !== 'string' || text === '') return ''
  let result = text
  for (const [pattern, replacement] of REDACTIONS) result = result.replace(pattern, replacement)
  return result
}

/** Truncate to `maxChars` including the ellipsis. */
export function boundText(text, maxChars) {
  if (typeof text !== 'string') return ''
  if (maxChars <= 0 || text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`
}

/** Trim, redact, and bound untrusted text for storage or a Lead-facing value. */
export function sanitizeText(value, maxChars) {
  if (typeof value !== 'string') return ''
  const cleaned = value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .trim()
  return boundText(redactSecrets(cleaned), maxChars)
}

/**
 * Only model-facing text blocks become a result summary. Reasoning,
 * provider-raw blocks, images, and tool payloads are never forwarded.
 */
export function textFromContentBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}
