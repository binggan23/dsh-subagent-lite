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

/**
 * Lead notifications recorded by the fake host, split by producer. T07 adds
 * Watchdog alerts and stop escalations, which are distinct from the wait
 * reminders T04 asserts on.
 */
export function noticesMatching(host, pattern) {
  return host.notifications.filter(note => pattern.test(notificationText(note)))
}

/** Wake queue reminders (capacity/dependency wait), excluding Watchdog notices. */
export function reminders(host) {
  return host.notifications.filter(note => /has been waiting for/i.test(notificationText(note)))
}

/** Watchdog alerts and stop escalations. */
export function watchdogNotices(host) {
  return host.notifications.filter(note => /Watchdog|Stop escalation/i.test(notificationText(note)))
}

export function notificationText(note) {
  return note.message.content
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/**
 * Simulate a process restart: the running process dies (no cleanup effect
 * runs — `host.crash()`) and the plugin is applied again over the same fake
 * host, so the durable store and the native host facts survive while all
 * in-memory Lite state is lost. Use this for crash/restart semantics; use
 * `host.dispose()` for a graceful plugin unload/disable, which does run the
 * T09 shutdown pass.
 */
export async function restart(host) {
  await host.crash()
  const { apply } = await import('../index.js')
  await apply(host.ctx)
  return host
}

/** Let queued microtasks/promises drain so "nothing happened" assertions are real. */
export async function settle(turns = 6) {
  for (let index = 0; index < turns; index++) await new Promise(resolve => setImmediate(resolve))
}
