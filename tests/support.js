import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { createFakeHost } from './fake-host.js'

export const AGENT_ARGS = {
  role: 'general-purpose',
  lifetime: 'temporary',
  task: 'Review the module.',
}

export async function loadedHost(options = {}) {
  const host = createFakeHost(options)
  await apply(host.ctx)
  return host
}

export function completed(text, extra = {}) {
  return { output: [{ type: 'text', text }], stopReason: 'completed', ...extra }
}

export function failed(diagnostic, extra = {}) {
  return { output: [], stopReason: 'error', diagnostic, ...extra }
}

export async function expectLiteError(action, code, pattern) {
  await assert.rejects(action, (error) => {
    assert.equal(error.name, 'LiteError')
    assert.equal(error.code, code)
    if (pattern !== undefined) assert.match(error.message, pattern)
    return true
  })
}

export function notificationText(note) {
  return note.message.content
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}
