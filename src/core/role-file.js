/**
 * One role Markdown file: YAML frontmatter parsing, the confirmed field
 * contract, scope normalization and deterministic fingerprints.
 *
 * Pure core: no `node:*` imports except the shared digest helper. The parser
 * deliberately accepts a small YAML subset (top-level scalars, inline lists,
 * block lists) so a malformed file becomes a per-role diagnostic instead of a
 * crash. Unknown fields are rejected: a typo must not silently widen a role.
 */
import { digestJson } from '../shared/digest.js'

/** Role names are the file basename and a stable lookup key. */
export const ROLE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u

/** Fields the confirmed role contract defines; `prompt` is explicitly absent. */
export const ROLE_FIELDS = Object.freeze([
  'name',
  'description',
  'tools',
  'skills',
  'preload_skills',
  'model',
  'thinking',
  'max_steps',
])

/** Built-in name that a file may never replace. */
export const BUILTIN_ROLE_NAME = 'general-purpose'

function diagnostic(code, message) {
  return { ok: false, diagnostic: { code, message } }
}

function unquote(value) {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value)
    } catch {
      throw new Error('invalid double-quoted string')
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'")
  }
  return value
}

function stripComment(value) {
  // A `#` only starts a comment when preceded by whitespace and outside quotes.
  let quote = null
  for (let index = 0; index < value.length; index++) {
    const char = value[index]
    if (quote !== null) {
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '#' && (index === 0 || /\s/u.test(value[index - 1]))) return value.slice(0, index).trimEnd()
  }
  return value
}

function parseInlineList(value) {
  const inner = value.slice(1, -1).trim()
  if (inner === '') return []
  return splitTopLevel(inner).map(item => unquote(item.trim()))
}

function splitTopLevel(text) {
  const parts = []
  let current = ''
  let quote = null
  let depth = 0
  for (const char of text) {
    if (quote !== null) {
      current += char
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === '[') depth += 1
    if (char === ']') depth -= 1
    if (char === ',' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (current !== '' || parts.length > 0) parts.push(current)
  return parts
}

function parseScalar(raw) {
  const value = stripComment(raw).trim()
  if (value === '') return undefined
  if (value.startsWith('[')) {
    if (!value.endsWith(']')) throw new Error('unterminated inline list')
    return parseInlineList(value)
  }
  if (value === 'true') return true
  if (value === 'false') return false
  if (value === 'null' || value === '~') return null
  if (/^-?\d+$/u.test(value)) return Number(value)
  return unquote(value)
}

/**
 * Split a Markdown document into frontmatter data and body.
 * @param {string} text - whole file.
 * @returns {{ data: object, body: string }}
 * @throws {Error} when the frontmatter is missing or not the accepted subset.
 */
export function parseFrontmatter(text) {
  if (typeof text !== 'string') throw new Error('role file is not text')
  const normalized = text.replace(/^\uFEFF/u, '').replaceAll('\r\n', '\n').replaceAll('\r', '\n')
  const lines = normalized.split('\n')
  let start = 0
  while (start < lines.length && lines[start].trim() === '') start += 1
  if (lines[start]?.trim() !== '---') throw new Error('missing YAML frontmatter (the file must start with "---")')
  let end = start + 1
  while (end < lines.length && lines[end].trim() !== '---') end += 1
  if (end >= lines.length) throw new Error('unterminated YAML frontmatter (missing closing "---")')

  const data = {}
  let currentList = null
  for (let index = start + 1; index < end; index++) {
    const line = lines[index]
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    if (/^\s/u.test(line)) {
      throw new Error(`unexpected indentation on frontmatter line ${index + 1}; nested mappings are not supported`)
    }
    const colon = line.indexOf(':')
    if (colon <= 0) throw new Error(`invalid frontmatter line ${index + 1}: expected "key: value"`)
    const key = line.slice(0, colon).trim()
    const raw = line.slice(colon + 1)
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) throw new Error(`invalid frontmatter key ${JSON.stringify(key)}`)
    if (Object.hasOwn(data, key)) throw new Error(`duplicate frontmatter field ${JSON.stringify(key)}`)
    const value = stripComment(raw).trim()
    if (value === '') {
      const list = []
      let cursor = index + 1
      while (cursor < end && lines[cursor].trim().startsWith('- ')) {
        list.push(unquote(lines[cursor].trim().slice(2).trim()))
        cursor += 1
      }
      if (list.length > 0) {
        data[key] = list
        currentList = null
        index = cursor - 1
      } else {
        data[key] = undefined
        currentList = key
      }
      continue
    }
    currentList = null
    data[key] = parseScalar(raw)
  }
  void currentList
  const body = lines.slice(end + 1).join('\n')
  return { data, body }
}

/** Normalize instruction body formatting without changing semantics. */
export function normalizeBody(body) {
  return String(body ?? '')
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .split('\n')
    .map(line => line.replace(/[ \t]+$/u, ''))
    .filter(line => line.trim() !== '')
    .join('\n')
    .trim()
}

function stringList(value, field) {
  if (typeof value === 'string') throw new Error(`${field} must be a list; use an inline list like [name] or a block list`)
  if (!Array.isArray(value)) throw new Error(`${field} must be a list of names`)
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') throw new Error(`${field} entries must be non-empty strings`)
  }
  return value.map(item => item.trim())
}

/**
 * Normalize one parsed role into the authority scope used for enforcement and
 * trust. `description` and body formatting are intentionally not part of the
 * authorization fingerprint.
 */
export function roleScopeOf(role) {
  const tools = role.tools === undefined || role.tools === 'all'
    ? { mode: 'inherit', names: null }
    : { mode: 'list', names: [...new Set(role.tools)].sort() }
  const skills = role.skills === undefined
    ? { mode: 'inherit', names: null }
    : { mode: 'list', names: [...new Set(role.skills)].sort() }
  const preload = [...new Set(role.preload_skills ?? [])].sort()
  return {
    tools,
    skills,
    preload,
    model: role.model ?? null,
    thinking: role.thinking ?? null,
    maxSteps: role.max_steps ?? null,
    skillSources: role.skillSources ?? {},
  }
}

/** Structural digest of the authorization scope. */
export function scopeDigest(scope) {
  return digestJson(scope)
}

/** Fingerprint of the normalized body (formatting-insensitive). */
export function bodyDigest(body) {
  return digestJson(normalizeBody(body))
}

/**
 * Authorization fingerprint shown to the user and required for approval.
 * It covers the role scope and the normalized body, never the description.
 */
export function authorizationFingerprint(scope, body) {
  return digestJson({ scope, body: bodyDigest(body) })
}

/**
 * Parse and validate one Markdown role file.
 * @param {string} fileName - directory entry basename, including `.md`.
 * @param {string} text - file content.
 * @param {'project'|'user'} source - discovery source.
 * @returns {{ ok: true, role: object } | { ok: false, diagnostic: { code, message } }}
 */
export function parseRoleFile(fileName, text, source) {
  if (!fileName.endsWith('.md')) return diagnostic('INVALID_FILE', `Role files must use the .md extension; ${JSON.stringify(fileName)} was ignored.`)
  const base = fileName.slice(0, -3)
  let parsed
  try {
    parsed = parseFrontmatter(text)
  } catch (error) {
    return diagnostic('INVALID_FRONTMATTER', `Invalid YAML frontmatter: ${error.message}`)
  }
  const { data, body } = parsed
  if (data.prompt !== undefined) {
    return diagnostic('INVALID_FIELD', 'The "prompt" field is not supported; put role instructions in the Markdown body, which is appended to the host instructions.')
  }
  for (const key of Object.keys(data)) {
    if (!ROLE_FIELDS.includes(key)) {
      return diagnostic('INVALID_FIELD', `Unknown role field ${JSON.stringify(key)}. Supported fields: ${ROLE_FIELDS.join(', ')}.`)
    }
  }
  if (data.name === undefined || data.name === null || typeof data.name !== 'string' || data.name.trim() === '') {
    return diagnostic('MISSING_NAME', 'Role field "name" is required and must be a string.')
  }
  const name = data.name.trim()
  if (!ROLE_NAME_PATTERN.test(name)) {
    return diagnostic('INVALID_NAME', `Role name ${JSON.stringify(name)} is invalid; use letters, digits, ".", "_" or "-" (max 64).`)
  }
  if (base !== name) {
    return diagnostic('NAME_MISMATCH', `File name ${JSON.stringify(fileName)} must equal the role name ${JSON.stringify(name)} (expected ${JSON.stringify(`${name}.md`)}).`)
  }
  if (name === BUILTIN_ROLE_NAME) {
    return diagnostic('BUILTIN_PROTECTED', `"${BUILTIN_ROLE_NAME}" is built in and cannot be replaced by a file; this definition is ignored.`)
  }
  if (data.description === undefined || data.description === null || typeof data.description !== 'string' || data.description.trim() === '') {
    return diagnostic('MISSING_DESCRIPTION', 'Role field "description" is required and must be a non-empty string.')
  }

  let tools
  try {
    if (data.tools === undefined || data.tools === null) tools = undefined
    else if (typeof data.tools === 'string') {
      if (data.tools.trim() !== 'all') throw new Error('tools must be "all", a list of tool names, or an empty list []')
      tools = 'all'
    } else if (Array.isArray(data.tools)) tools = stringList(data.tools, 'tools')
    else throw new Error('tools must be "all", a list of tool names, or an empty list []')
  } catch (error) {
    return diagnostic('INVALID_TOOLS', error.message)
  }

  let skills
  try {
    skills = data.skills === undefined || data.skills === null ? undefined : stringList(data.skills, 'skills')
  } catch (error) {
    return diagnostic('INVALID_SKILLS', error.message)
  }
  let preload
  try {
    preload = data.preload_skills === undefined || data.preload_skills === null
      ? []
      : stringList(data.preload_skills, 'preload_skills')
  } catch (error) {
    return diagnostic('INVALID_PRELOAD', error.message)
  }

  if (data.model !== undefined && (typeof data.model !== 'string' || data.model.trim() === '')) {
    return diagnostic('INVALID_MODEL', 'model must be a non-empty "provider/model" string or a plain model id.')
  }
  if (typeof data.model === 'string') {
    const model = data.model.trim()
    const slash = model.indexOf('/')
    if (/\s/u.test(model) || (slash !== -1 && (slash === 0 || slash === model.length - 1 || model.slice(slash + 1).startsWith('/')))) {
      return diagnostic('INVALID_MODEL', `model ${JSON.stringify(data.model)} is invalid; use "provider/model" or a plain model id resolved against the current provider.`)
    }
  }
  if (data.thinking !== undefined && (typeof data.thinking !== 'string' || data.thinking.trim() === '')) {
    return diagnostic('INVALID_THINKING', 'thinking must be a non-empty reasoning effort id.')
  }
  if (typeof data.thinking === 'string' && /\s/u.test(data.thinking.trim())) {
    return diagnostic('INVALID_THINKING', `thinking ${JSON.stringify(data.thinking)} is invalid; use a model reasoning effort id such as "low", "medium", or "high".`)
  }
  if (data.max_steps !== undefined) {
    if (!Number.isInteger(data.max_steps) || data.max_steps < 1) {
      return diagnostic('INVALID_MAX_STEPS', 'max_steps must be a positive integer (at least 1) counting model steps per execution.')
    }
  }

  const role = {
    name,
    description: data.description.trim(),
    source,
    tools,
    skills,
    preload_skills: preload,
    model: data.model?.trim() ?? null,
    thinking: data.thinking?.trim() ?? null,
    max_steps: data.max_steps ?? null,
    instructions: normalizeBody(body),
    rawBody: body,
  }
  return { ok: true, role }
}
