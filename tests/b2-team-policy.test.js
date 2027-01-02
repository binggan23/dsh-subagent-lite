// B2 — the managed-mode Teams policy override.
//
// The native Agent Teams plugin registers one global `team:policy` section whose
// text tells the model to use names returned by `subagent` / `subagent_fork` as
// task owners. Managed mode hides both tools, so that sentence is stale and
// misleading. DSH resolves prompt sections per scope: a section registered on an
// Agent's own scope replaces the global one of the same name for that Agent.
// Lite therefore registers a corrected `team:policy` on the scope of every Agent
// it manages, and releases it from its own teardown.
//
// The assertions run against texts assembled by the fake host's layered prompt
// registry, which mirrors `@deepseek-ai/dsh-system-prompt` precedence.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NATIVE_TEAM_POLICY } from './fake-host.js'
import { AGENT_ARGS, loadedHost, restart, settle } from './support.js'

/** The one stale sentence managed mode corrects. */
const NATIVE_SENTENCE = 'Use the names returned by subagent, subagent_fork, or list_agents as owner when assigning or filtering shared tasks.'
/** What the model must read instead. */
const MANAGED_SENTENCE = 'Use the `member_name` returned by `Agent`, a name from `list_agents`, or an existing task\'s owner when assigning or filtering shared tasks.'

/** The `team:policy` text one agent actually sees, or undefined. */
function policyOf(host, agent) {
  return host.assembleSystemPrompt(agent).find(section => section.name === 'team:policy')?.text
}

/** Every `team:policy` registration in one Agent's own scope layer. */
function scopedRegistrations(host, agent) {
  return host.ctx.systemPrompt.agentScopedSections(agent).filter(section => section.name === 'team:policy')
}

// ---- 1. the corrected sentence reaches the Lead while managed --------------

test('a managed Lead reads the corrected Teams policy sentence and not the stale one (B2)', async () => {
  const host = await loadedHost({ teams: true })

  const text = policyOf(host, host.root)
  assert.equal(typeof text, 'string', 'the Lead still has a Teams policy section')
  assert.equal(text.includes(NATIVE_SENTENCE), false, 'the stale native sentence is gone')
  assert.match(text, /`member_name` returned by `Agent`/, 'the replacement names the real creation tool')
  assert.match(text, /list_agents/, 'and keeps list_agents as an owner source')
  assert.match(text, /existing task's owner/, 'and keeps an existing owner valid')

  // Exactly one section, not the native one plus an additive note.
  const sections = host.assembleSystemPrompt(host.root).filter(section => section.name.startsWith('team:') || section.name.startsWith('subagent-lite'))
  assert.deepEqual(sections.map(section => section.name), ['team:policy'], 'Lite adds no second prompt section')
})

test('the override mirrors the native policy verbatim apart from the corrected sentence (B2)', async () => {
  const host = await loadedHost({ teams: true })
  const text = policyOf(host, host.root)

  assert.equal(text, NATIVE_TEAM_POLICY.replace(NATIVE_SENTENCE, MANAGED_SENTENCE), 'only the one sentence differs')
  // Every native line survives, in order, except the one that carries the
  // corrected sentence; that line keeps the rest of its paragraph verbatim.
  const managedLines = text.split('\n')
  const nativeLines = NATIVE_TEAM_POLICY.split('\n')
  assert.equal(managedLines.length, nativeLines.length, 'no line was added or removed')
  const changed = nativeLines.findIndex(line => line.includes(NATIVE_SENTENCE))
  assert.equal(changed >= 0, true, 'the stale sentence sits on exactly one native line')
  assert.equal(nativeLines.filter(line => line.includes(NATIVE_SENTENCE)).length, 1)
  for (const [index, line] of nativeLines.entries()) {
    if (index !== changed) assert.equal(managedLines[index], line, `line ${index + 1} is preserved verbatim`)
  }
  assert.equal(managedLines[changed], nativeLines[changed].replace(NATIVE_SENTENCE, MANAGED_SENTENCE), 'the changed line keeps its remaining sentences')
})

// ---- 2. native behaviour is mirrored exactly ------------------------------

test('the override renders nothing when Teams is disabled for the agent (B2)', async () => {
  const host = await loadedHost({ teams: true, teamsEnabled: false })
  assert.equal(policyOf(host, host.root), undefined, 'a Teams-disabled Lead gets no policy text at all')

  // Turning Teams on makes the section appear with the corrected text.
  host.setTeamsEnabled(true)
  await settle()
  assert.equal(policyOf(host, host.root), NATIVE_TEAM_POLICY.replace(NATIVE_SENTENCE, MANAGED_SENTENCE))

  host.setTeamsEnabled(false)
  await settle()
  assert.equal(policyOf(host, host.root), undefined, 'and it disappears again')
})

test('the override does not throw for an agent whose live root is gone (B2)', async () => {
  const host = await loadedHost({ teams: true })
  const child = host.addSubagent({ parent: host.root, name: 'orphan' })
  await settle()
  // The native section and ours both read the mode through `rootOf`; an
  // independently resumed child with no live root throws UNAUTHORIZED there and
  // must render nothing rather than fail the assembly.
  host.removeAgent(host.root.id)
  await settle()
  assert.doesNotThrow(() => host.assembleSystemPrompt(child), 'assembly survives a missing root')
  assert.equal(policyOf(host, child), undefined, 'no policy text without a live root')
  assert.equal(host.logs.some(entry => entry.level === 'error' && /prompt section/.test(entry.message)), false, 'the section never throws during assembly')
})

test('a host without the agentTeams service renders no policy and does not throw (B2)', async () => {
  const host = await loadedHost({ teams: false })
  assert.doesNotThrow(() => host.assembleSystemPrompt(host.root))
  assert.equal(policyOf(host, host.root), undefined, 'the native section does not exist, so neither does a text')
  assert.equal(host.logs.some(entry => entry.level === 'error' && /prompt section/.test(entry.message)), false)
})

// ---- 3. every managed agent gets it, not only the Lead --------------------

test('every managed descendant gets the override on its own scope, not just the Lead (B2)', async () => {
  const host = await loadedHost({ teams: true })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, host.root)
  const child = host.activations[0].child
  const grandchild = host.addSubagent({ parent: child, name: 'grandchild' })
  await settle()

  for (const [label, agent] of [['Lead', host.root], ['child', child], ['grandchild', grandchild]]) {
    const text = policyOf(host, agent)
    assert.equal(typeof text, 'string', `${label} has the policy`)
    assert.equal(text.includes(NATIVE_SENTENCE), false, `${label} does not read the stale sentence`)
    assert.match(text, /`member_name` returned by `Agent`/, `${label} reads the corrected sentence`)
    assert.equal(scopedRegistrations(host, agent).length, 1, `${label} holds exactly one registration in its own scope`)
  }
  // Agent scope layers are per Agent: no Agent inherits another's registration.
  assert.notEqual(scopedRegistrations(host, host.root)[0], scopedRegistrations(host, child)[0])
})

test('a native agent created while managed mode is active is covered too (B2)', async () => {
  const host = await loadedHost({ teams: true })
  const native = host.addSubagent({ parent: host.root, name: 'native-child' })
  await settle()
  assert.equal(scopedRegistrations(host, native).length, 1, 'the adoption path covers a newly created agent')
  assert.match(policyOf(host, native), /`member_name` returned by `Agent`/)
})

// ---- 4. lifecycle: teardown restores the native text ----------------------

test('unloading the plugin leaves no override behind and the native text returns (B2)', async () => {
  const host = await loadedHost({ teams: true })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, host.root)
  const child = host.activations[0].child
  assert.equal(scopedRegistrations(host, host.root).length, 1)

  await host.dispose()
  assert.equal(scopedRegistrations(host, host.root).length, 0, 'the Lead scope holds no Lite registration after unload')
  assert.equal(scopedRegistrations(host, child).length, 0, 'nor does a still-live child')
  for (const [label, agent] of [['Lead', host.root], ['child', child]]) {
    assert.equal(policyOf(host, agent), NATIVE_TEAM_POLICY, `${label} reads the native policy again`)
  }
})

test('repeated enable/disable/adoption cycles never duplicate the registration (B2)', async () => {
  const { apply } = await import('../index.js')
  const host = await loadedHost({ teams: true })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'kept' }, host.root)
  const child = host.activations[0].child
  assert.equal(scopedRegistrations(host, host.root).length, 1)

  for (let round = 1; round <= 3; round++) {
    await host.dispose()
    assert.equal(scopedRegistrations(host, host.root).length, 0, `round ${round}: unload released the Lead registration`)
    assert.equal(scopedRegistrations(host, child).length, 0, `round ${round}: and the child's`)
    await apply(host.ctx)
    assert.equal(scopedRegistrations(host, host.root).length, 1, `round ${round}: one registration, not a stack`)
    assert.equal(scopedRegistrations(host, child).length, 1, `round ${round}: the live child is adopted once`)
  }
  assert.equal(policyOf(host, host.root), NATIVE_TEAM_POLICY.replace(NATIVE_SENTENCE, MANAGED_SENTENCE))
})

test('a crash-and-restart over the same host does not stack a second override (B2)', async () => {
  const host = await loadedHost({ teams: true })
  assert.equal(scopedRegistrations(host, host.root).length, 1)
  await restart(host)
  assert.equal(scopedRegistrations(host, host.root).length, 1, 'the restarted plugin registers exactly one')
  assert.equal(policyOf(host, host.root), NATIVE_TEAM_POLICY.replace(NATIVE_SENTENCE, MANAGED_SENTENCE))
})

test('the retired form is never shown: unload removes the section instead of leaving a notice (B2)', async () => {
  const host = await loadedHost({ teams: true })
  await host.dispose()
  const rendered = host.assembleSystemPrompt(host.root)
  assert.equal(rendered.some(section => /subagent-lite is no longer active/.test(section.text)), false, 'no retirement notice is rendered')
})

// ---- 5. drift guard against the installed native source -------------------

/** Locate the installed `dsh-tool-agent-team` entry, if any. */
function installedAgentTeamSource() {
  const prefix = join(dirname(dirname(process.execPath)), 'lib', 'node_modules')
  const candidates = [
    join(prefix, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tool-agent-team', 'lib', 'index.js'),
    join(prefix, '@deepseek-ai', 'dsh-tool-agent-team', 'lib', 'index.js'),
    join(prefix, '@deepseek-ai', 'dsh-tool-agent-team', 'src', 'index.ts'),
    join(prefix, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tool-agent-team', 'src', 'index.ts'),
  ]
  return candidates.find(path => existsSync(path)) ?? null
}

/** Extract the `TEAM_POLICY` template literal from the native source. */
function extractTeamPolicy(source) {
  const start = source.indexOf('const TEAM_POLICY = `')
  if (start < 0) throw new Error('the installed source has no TEAM_POLICY template literal')
  const from = start + 'const TEAM_POLICY = `'.length
  const end = source.indexOf('`', from)
  if (end < 0) throw new Error('the installed TEAM_POLICY template literal is unterminated')
  return source.slice(from, end)
}

test('the native Teams policy still matches the text this plugin corrects (drift guard)', { skip: installedAgentTeamSource() === null ? 'the installed dsh-tool-agent-team source was not found beside this node binary' : false }, () => {
  const policy = extractTeamPolicy(readFileSync(installedAgentTeamSource(), 'utf8'))
  assert.equal(policy, NATIVE_TEAM_POLICY, 'the fake host carries the installed native text verbatim')
  assert.equal(policy.includes(NATIVE_SENTENCE), true, 'the stale sentence is still there upstream; formal 0.4.x re-verification stays required')
  // The corrected sentence and the stale one must not both appear, and the
  // replacement keeps the rest of the native paragraph intact.
  const corrected = policy.replace(NATIVE_SENTENCE, MANAGED_SENTENCE)
  assert.equal(corrected.includes(NATIVE_SENTENCE), false)
  assert.equal(corrected.includes('The root can reassign tasks to itself or any continuable descendant'), true)
})
