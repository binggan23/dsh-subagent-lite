/**
 * Deterministic digests for role definitions and trust scopes. Built on
 * `node:crypto` (a built-in, no npm dependency). Canonical JSON sorts object
 * keys so key order or formatting in YAML never changes a fingerprint.
 */
import { createHash } from 'node:crypto'

/** Canonical JSON: object keys sorted recursively, `undefined` normalized. */
export function canonicalJson(value) {
  if (value === undefined) return 'null'
  if (value === null) return 'null'
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** SHA-256 hex digest of a UTF-8 string. */
export function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

/** Stable digest of a JSON-compatible value. */
export function digestJson(value) {
  return sha256Hex(canonicalJson(value))
}
