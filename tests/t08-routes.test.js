import test from 'node:test'
import assert from 'node:assert/strict'
import { loadedHost, AGENT_ARGS } from './support.js'
import { LITE_UI_API, LEAD_ONLY_ACTIONS, parseActionBody, settingsUiView } from '../src/host/ui-routes.js'

async function state(host, tree) {
  const target = tree === undefined
    ? LITE_UI_API.statePath
    : `${LITE_UI_API.statePath}?tree=${encodeURIComponent(tree)}`
  return host.routeRequest('GET', target)
}

async function act(host, body) {
  return host.routeRequest('POST', LITE_UI_API.actionPath, body)
}

function recordOf(host, delegationId) {
  return host.storage.records('delegations').find(record => record.delegationId === delegationId)
}

function roleFile(fields) {
  const lines = Object.entries(fields).filter(([key]) => key !== 'body').map(([key, value]) => `${key}: ${value}`)
  return `---\n${lines.join('\n')}\n---\n\n${fields.body ?? `Body for ${fields.name}.`}`
}

test('the state route lists only accessible projects and Leads, and never auto-selects', async () => {
  const host = await loadedHost()
  host.setSessionTitle(host.root.id, 'Release lead')
  const response = await state(host)
  assert.equal(response.status, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.body.tree, null, 'the first screen never preselects a tree')
  assert.equal(response.body.projects.length, 1)
  assert.equal(response.body.projects[0].leads.length, 1)
  assert.equal(response.body.projects[0].leads[0].tree_id, host.root.id)
  assert.equal(response.body.projects[0].leads[0].title, 'Release lead')
  assert.equal(response.body.actions.cancel, true)
  assert.deepEqual(response.body.actions.lead_only, [])

  host.archiveSession(host.root.id)
  const after = await state(host)
  assert.equal(after.body.projects.length, 0, 'an archived Lead session is no longer visible')
  const denied = await state(host, host.root.id)
  assert.equal(denied.status, 403)
  assert.equal(denied.body.error.code, 'TREE_NOT_ACCESSIBLE')
})

test('a tree that disappears takes its summary, counts and actions with it', async () => {
  const host = await loadedHost()
  const rootId = host.root.id
  await host.callTool('Agent', { ...AGENT_ARGS }, host.root)
  const before = await state(host, rootId)
  assert.equal(before.status, 200)
  assert.equal(before.body.tree.counts.total, 1)

  host.removeAgent(rootId)
  const after = await state(host, rootId)
  assert.equal(after.status, 403)
  assert.equal(after.body.error.code, 'TREE_NOT_ACCESSIBLE')
  const list = await state(host)
  assert.equal(list.body.projects.length, 0)
})

test('the tree payload groups every delegation exactly once with verifiable identities', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  const running = await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  const queued = await host.callTool('Agent', { ...AGENT_ARGS, name: 'second' }, root)
  assert.equal(running.status, 'running')
  assert.equal(queued.status, 'waiting-capacity')

  const response = await state(host, root.id)
  assert.equal(response.status, 200)
  const groups = response.body.tree.groups
  const ids = groups.flatMap(group => group.items.map(item => item.delegation_id))
  assert.deepEqual(ids.sort(), ['d-1', 'd-2'])
  assert.equal(new Set(ids).size, ids.length, 'each delegation appears once')

  const runningItem = groups.flatMap(group => group.items).find(item => item.delegation_id === 'd-1')
  assert.equal(runningItem.group, 'running')
  assert.equal(runningItem.member_name, 'holder')
  assert.equal(runningItem.execution_id, running.execution_id)
  assert.equal(runningItem.child_session_id, running.child_session_id)
  assert.equal(runningItem.session.real, true)
  assert.equal(runningItem.session.openable, true)
  assert.equal(runningItem.can.stop, true)

  const queuedItem = groups.flatMap(group => group.items).find(item => item.delegation_id === 'd-2')
  assert.equal(queuedItem.group, 'waiting')
  assert.equal(queuedItem.wait_kind, 'capacity')
  assert.equal(queuedItem.queue_position, 1)
  assert.equal(Object.hasOwn(queuedItem, 'member_name'), false)
  assert.equal(Object.hasOwn(queuedItem, 'session'), false)
  assert.equal(queuedItem.can.cancel, true)
  assert.equal(queuedItem.can.stop, false)
})

test('the state payload is bounded and carries no raw native log', async () => {
  const host = await loadedHost()
  await host.callTool('Agent', { ...AGENT_ARGS }, host.root)
  const response = await state(host, host.root.id)
  const serialized = JSON.stringify(response.body)
  assert.equal(serialized.includes('"events"'), false, 'no native event log is copied')
  assert.equal(serialized.includes('"transitions"'), false, 'no internal transition log is exposed')
  for (const group of response.body.tree.groups) {
    assert.equal(group.items.length <= 100, true)
  }
  assert.equal(response.body.notices.length <= 8, true)
  assert.equal(typeof response.body.settings.revision, 'number')
  assert.equal(response.body.settings.values.max_unstarted_per_tree, 100)
  assert.equal(response.body.settings.fields.some(field => field.key === 'max_unstarted_per_tree'), true)
  assert.equal(response.body.settings.native_parallelism_separate, true)
})

test('settings save validates, keeps a newer revision and never carries trust', async () => {
  const host = await loadedHost()
  const ok = await act(host, { action: 'update_settings', values: { retention_min_lead_steps: 7 }, revision: 0 })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.settings.values.retention_min_lead_steps, 7)
  assert.equal(ok.body.settings.revision, 1)

  const invalid = await act(host, { action: 'update_settings', values: { watchdog_auto_stop_min_wait_ms: 1000 }, revision: 1 })
  assert.equal(invalid.status, 422)
  assert.equal(invalid.body.error.code, 'INVALID_SETTINGS')
  assert.equal(invalid.body.settings.revision, 1, 'the current values come back with the refusal')

  const conflict = await act(host, { action: 'update_settings', values: { max_unstarted_per_tree: 5 }, revision: 0 })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error.code, 'SETTINGS_CONFLICT')
  assert.equal(conflict.body.settings.revision, 1)
  assert.equal(conflict.body.settings.values.max_unstarted_per_tree, 100, 'a newer value is never overwritten')

  const trust = await act(host, { action: 'update_settings', values: { approved_by: 'user' }, revision: 1 })
  assert.equal(trust.status, 400)
  assert.equal(trust.body.error.code, 'INVALID_SETTINGS')
  assert.match(trust.body.error.message, /trust/i)
})

test('cancel only applies to an undispatched request and never becomes a stop', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  const root = host.root
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'second' }, root)

  const cancelled = await act(host, { action: 'cancel_queued', tree_id: root.id, delegation_id: 'd-2' })
  assert.equal(cancelled.status, 200)
  assert.equal(cancelled.body.receipt.state, 'cancelled')
  assert.equal(host.interruptCalls.length, 0, 'cancel must never send a stop')

  const started = await act(host, { action: 'cancel_queued', tree_id: root.id, delegation_id: 'd-1' })
  assert.equal(started.status, 409)
  assert.equal(started.body.error.code, 'CANCEL_NOT_APPLIED')
  assert.equal(host.interruptCalls.length, 0, 'a started execution is never cancelled or stopped')
})

test('stop targets exactly the execution the user saw', async () => {
  const host = await loadedHost()
  const root = host.root
  const running = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)

  const stale = await act(host, { action: 'stop_execution', tree_id: root.id, delegation_id: 'd-1', execution_id: 'r-9-9' })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.error.code, 'STALE_EXECUTION')
  assert.equal(host.interruptCalls.length, 0)

  const stopped = await act(host, { action: 'stop_execution', tree_id: root.id, delegation_id: 'd-1', execution_id: running.execution_id })
  assert.equal(stopped.status, 200)
  assert.equal(stopped.body.receipt.status, 'stopping')
  assert.equal(host.interruptCalls.length, 1)
  assert.equal(host.interruptCalls[0].targetSessionId, running.child_session_id)
  const record = host.storage.records('delegations').find(item => item.delegationId === 'd-1')
  assert.equal(record.stop.requestedBy, 'user')
  assert.equal(record.transitions.at(-1).callerScope, 'user')
})

test('role trust is approved only for the exact reviewed fingerprint, by the user', async () => {
  const host = await loadedHost()
  host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', description: 'Reviews', tools: '[read]' }))
  const list = await state(host, host.root.id)
  const roles = list.body.roles.entries
  const reviewer = roles.find(role => role.name === 'reviewer')
  assert.equal(reviewer.source, 'project')
  assert.equal(reviewer.trust, 'untrusted')
  assert.equal(reviewer.available, false)
  assert.equal(typeof reviewer.fingerprint, 'string')
  assert.equal(reviewer.editable, undefined)
  assert.equal(list.body.roles.editable, false)

  const stale = await act(host, {
    action: 'approve_role_trust',
    tree_id: host.root.id,
    role_name: 'reviewer',
    fingerprint: 'stale-fingerprint',
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.error.code, 'TRUST_STALE')

  const approved = await act(host, {
    action: 'approve_role_trust',
    tree_id: host.root.id,
    role_name: 'reviewer',
    fingerprint: reviewer.fingerprint,
  })
  assert.equal(approved.status, 200)
  assert.equal(approved.body.receipt.state, 'trusted')
  const trustRecords = host.storage.records('trust')
  assert.equal(trustRecords.length, 1)
  assert.equal(trustRecords[0].approvedBy, 'user')

  const after = await state(host, host.root.id)
  const trusted = after.body.roles.entries.find(role => role.name === 'reviewer')
  assert.equal(trusted.trust, 'trusted')
  assert.equal(trusted.available, true)
  assert.equal(typeof trusted.body, 'string')

  const revoked = await act(host, { action: 'revoke_role_trust', tree_id: host.root.id, role_name: 'reviewer' })
  assert.equal(revoked.status, 200)
  assert.equal(revoked.body.receipt.state, 'revoked')
})

test('a normal settings save never grants role trust', async () => {
  const host = await loadedHost()
  host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer' }))
  const response = await act(host, { action: 'update_settings', values: { max_unstarted_per_tree: 4 }, revision: 0 })
  assert.equal(response.status, 200)
  assert.equal(host.storage.records('trust').length, 0)
})

test('every Lead-only model action is unreachable through the action route', async () => {
  const host = await loadedHost()
  for (const action of LEAD_ONLY_ACTIONS) {
    const response = await act(host, { action, tree_id: host.root.id, delegation_id: 'd-1', result_version: 1 })
    assert.equal(response.status, 403, `${action} must be refused`)
    assert.equal(response.body.error.code, 'LEAD_ONLY')
  }
  assert.equal(host.storage.records('delegations').length, 0)
})

test('cleanup is blocked with reasons while work is unresolved and preserves native facts', async () => {
  const host = await loadedHost()
  const running = await host.callTool('Agent', { ...AGENT_ARGS }, host.root)
  const view = await state(host, host.root.id)
  assert.equal(view.body.cleanup.eligible, false)
  assert.equal(view.body.cleanup.blocked.some(item => item.reason === 'unresolved-work'), true)
  assert.equal(view.body.cleanup.targets.native_sessions, false)
  assert.equal(view.body.cleanup.targets.role_files, false)

  const refused = await act(host, { action: 'cleanup', kind: 'all', confirmed: true })
  assert.equal(refused.status, 409)
  assert.equal(refused.body.error.code, 'CLEANUP_BLOCKED')
  assert.equal(host.storage.records('delegations').length, 1, 'nothing was removed')

  const unconfirmed = await act(host, { action: 'cleanup', kind: 'ended' })
  assert.equal(unconfirmed.status, 428)
  assert.equal(unconfirmed.body.error.code, 'CONFIRMATION_REQUIRED')

  // Finish the work: the delegation is still awaiting Lead review.
  host.settleChild(running.child_session_id, { output: [{ type: 'text', text: 'done' }], stopReason: 'completed' })
  const pending = await state(host, host.root.id)
  assert.equal(pending.body.cleanup.eligible, false)
  assert.equal(pending.body.cleanup.blocked.some(item => item.reason === 'unresolved-work'), true)
})

test('ended cleanup removes only reviewed Lite records and keeps native sessions', async () => {
  const host = await loadedHost({ manualTime: true })
  await host.ctx.subagentLite.updateSettings({ retention_min_lead_steps: 0 })
  const root = host.root
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, root)
  host.settleChild(receipt.child_session_id, { output: [{ type: 'text', text: 'done' }], stopReason: 'completed' })
  await host.waitFor(() => recordOf(host, 'd-1').status === 'pending-acceptance')
  const accepted = await host.callTool('AgentControl', { action: 'accept', delegation_id: 'd-1', result_version: 1 }, root)
  assert.equal(accepted.state, 'accepted')
  await host.waitFor(() => recordOf(host, 'd-1').status === 'reclaimed')

  const plan = await state(host, root.id)
  assert.equal(plan.body.cleanup.eligible, true)
  assert.equal(plan.body.cleanup.actions.ended.allowed, true)

  const ended = await act(host, { action: 'cleanup', kind: 'ended', confirmed: true })
  assert.equal(ended.status, 200)
  assert.equal(ended.body.cleanup.removed.delegations, 1)
  assert.equal(ended.body.cleanup.native_preserved, true)
  assert.equal(host.storage.records('delegations').length, 0, 'the Lite record is gone')
  assert.notEqual(host.agents.get(receipt.child_session_id), undefined, 'the native child session stays')
  assert.equal(host.taskUpdates.length, 0, 'no native task write happened')
})

test('full cleanup clears Lite rows only, after the plan proves nothing is unresolved', async () => {
  const host = await loadedHost({ manualTime: true })
  await host.ctx.subagentLite.updateSettings({ retention_min_lead_steps: 0 })
  const root = host.root
  host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', description: 'Reviews' }))
  const reviewer = (await state(host, root.id)).body.roles.entries.find(role => role.name === 'reviewer')
  await act(host, { action: 'approve_role_trust', tree_id: root.id, role_name: 'reviewer', fingerprint: reviewer.fingerprint })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS }, root)
  host.settleChild(receipt.child_session_id, { output: [{ type: 'text', text: 'done' }], stopReason: 'completed' })
  await host.waitFor(() => recordOf(host, 'd-1').status === 'pending-acceptance')
  await host.callTool('AgentControl', { action: 'accept', delegation_id: 'd-1', result_version: 1 }, root)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'reclaimed')

  const all = await act(host, { action: 'cleanup', kind: 'all', confirmed: true })
  assert.equal(all.status, 200)
  assert.equal(all.body.cleanup.removed.delegations, 1)
  assert.equal(all.body.cleanup.removed.trust, 1)
  assert.equal(host.storage.records('delegations').length, 0)
  assert.equal(host.storage.records('trust').length, 0)
  assert.notEqual(host.agents.get(receipt.child_session_id), undefined, 'native sessions are never deleted')
  // The role file itself is untouched: the catalog still lists it as untrusted.
  const after = await state(host, root.id)
  const again = after.body.roles.entries.find(role => role.name === 'reviewer')
  assert.equal(again.trust, 'untrusted')
  assert.equal(again.available, false)
})

test('resetting trust removes only this project’s Lite trust rows', async () => {
  const host = await loadedHost()
  host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', description: 'Reviews' }))
  const reviewer = (await state(host, host.root.id)).body.roles.entries.find(role => role.name === 'reviewer')
  await act(host, { action: 'approve_role_trust', tree_id: host.root.id, role_name: 'reviewer', fingerprint: reviewer.fingerprint })
  assert.equal(host.storage.records('trust').length, 1)
  const reset = await act(host, { action: 'cleanup', kind: 'trust', confirmed: true, tree_id: host.root.id })
  assert.equal(reset.status, 200)
  assert.equal(reset.body.cleanup.removed.trust, 1)
  assert.equal(host.storage.records('trust').length, 0)
  assert.equal(host.storage.records('delegations').length, 0)
})

test('the route refuses cross-site requests', async () => {
  const host = await loadedHost()
  const response = await host.routeRequest('POST', LITE_UI_API.actionPath, { action: 'update_settings', values: {}, revision: 0 })
  assert.equal(response.status, 200)
  const crossSite = await host.routeRequest('POST', LITE_UI_API.actionPath, { action: 'update_settings', values: {} }, { headers: { 'sec-fetch-site': 'cross-site' } })
  assert.equal(crossSite.status, 403)
  assert.equal(crossSite.body.error.code, 'FORBIDDEN')
})

test('the state route carries capability notices instead of hiding a degraded host', async () => {
  const host = await loadedHost({ optionalCapabilities: { monitoring: false } })
  const response = await state(host)
  assert.equal(response.status, 200)
  assert.equal(response.body.capabilities.auto_stop_allowed, false)
  assert.equal(response.body.notices.some(notice => notice.code === 'MONITORING_SIGNALS_INSUFFICIENT'), true)
})

test('a host without the connection service still runs Lite tools and exposes no UI API', async () => {
  const host = await loadedHost({ connection: false })
  assert.equal(host.fetchRoutes.size, 0)
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS }, host.root)
  assert.equal(receipt.status, 'running')
})

test('the route rejects unknown and malformed actions with a stable error body', async () => {
  const host = await loadedHost()
  const unknown = await act(host, { action: 'nope' })
  assert.equal(unknown.status, 400)
  assert.equal(unknown.body.error.code, 'UNKNOWN_ACTION')
  const malformed = await host.routeRequest('POST', LITE_UI_API.actionPath, 'not json')
  assert.equal(malformed.status, 400)
  assert.equal(malformed.body.error.code, 'INVALID_REQUEST')
  const missing = await act(host, { action: 'cancel_queued' })
  assert.equal(missing.status, 400)
  assert.equal(missing.body.error.code, 'INVALID_REQUEST')
})

test('opening a session only works for a real, accessible child session', async () => {
  const host = await loadedHost()
  const root = host.root
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS }, root)
  const ok = await act(host, { action: 'open_session', tree_id: root.id, child_session_id: receipt.child_session_id })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.session.real, true)
  assert.equal(ok.body.navigation, 'client')

  const missing = await act(host, { action: 'open_session', tree_id: root.id, child_session_id: 'not-a-session' })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'SESSION_NOT_FOUND')

  host.archiveSession(receipt.child_session_id)
  const archived = await act(host, { action: 'open_session', tree_id: root.id, child_session_id: receipt.child_session_id })
  assert.equal(archived.status, 403)
  assert.equal(archived.body.error.code, 'SESSION_NOT_ACCESSIBLE')
})

test('parseActionBody and settingsUiView keep the wire contract explicit', () => {
  assert.deepEqual(parseActionBody({ action: 'cleanup', kind: 'all' }), { action: 'cleanup', body: { action: 'cleanup', kind: 'all' } })
  assert.throws(() => parseActionBody(null), /JSON object/)
  assert.throws(() => parseActionBody({}), /"action" string/)
  const view = settingsUiView({ revision: 3, max_unstarted_per_tree: 9, capacity_wait_reminder_ms: 1000, dependency_wait_reminder_ms: 2000, retention_min_lead_steps: 0, watchdog_check_ms: 1000, watchdog_no_progress_ms: 2000, watchdog_same_tool_ms: 3000, watchdog_auto_stop_enabled: true, watchdog_auto_stop_min_wait_ms: 600000, watchdog_auto_stop_checks: 2, stop_escalation_ms: 1000 })
  assert.equal(view.revision, 3)
  assert.equal(view.values.max_unstarted_per_tree, 9)
  assert.equal(view.fields.find(field => field.key === 'retention_min_lead_steps').min, 0)
  assert.equal(view.defaults.max_unstarted_per_tree, 100)
})


test('external native child sessions are monitored only and never get delegation actions', async () => {
  const host = await loadedHost()
  const outside = host.addSubagent({ parent: host.root, name: 'outside-worker' })
  const response = await state(host, host.root.id)
  assert.equal(response.status, 200)
  assert.equal(response.body.tree.external.length, 1)
  assert.equal(response.body.tree.external[0].session_id, outside.id)
  assert.equal(response.body.tree.external[0].external_only, true)
  assert.equal(Object.hasOwn(response.body.tree.external[0], 'can'), false)
  assert.equal(response.body.tree.counts.total, 0, 'an external execution is not a Lite delegation')
  assert.equal(response.body.tree.groups.length, 0)
  const listed = await state(host)
  assert.equal(listed.body.projects[0].leads[0].counts.total, 0)
})

test('a project whose workspace disappears stops being visible, with its Leads and counts', async () => {
  const host = await loadedHost()
  const rootId = host.root.id
  await host.callTool('Agent', { ...AGENT_ARGS }, host.root)
  assert.equal((await state(host)).body.projects.length, 1)
  host.removeWorkspace('ws-1')
  const after = await state(host)
  assert.equal(after.status, 200)
  assert.equal(after.body.projects.length, 0)
  const denied = await state(host, rootId)
  assert.equal(denied.status, 403)
  assert.equal(denied.body.error.code, 'TREE_NOT_ACCESSIBLE')
})

test('one tree is only operable as one tree: a cross-tree action is refused', async () => {
  const host = await loadedHost({ capacityLimit: 1 })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, host.root)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, host.root)
  const second = host.addRoot({ id: 'root-two' })
  // Three delegations in the second tree, so its third id exists only there
  // (tree one has d-1 and d-2).
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'other-one' }, second)
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'other-two' }, second)
  const other = await host.callTool('Agent', { ...AGENT_ARGS, name: 'other-three' }, second)
  assert.equal(other.delegation_id, 'd-3')

  const stateOne = await state(host, host.root.id)
  const ids = stateOne.body.tree.groups.flatMap(group => group.items.map(item => item.delegation_id))
  assert.equal(ids.includes('d-1'), true)
  const listed = await state(host)
  assert.equal(listed.body.projects.length, 1)
  assert.equal(listed.body.projects[0].leads.length, 2)

  // The route scopes the action to the named tree; tree one cannot cancel
  // tree two's delegation and a cross-tree id is refused.
  const cross = await act(host, { action: 'cancel_queued', tree_id: host.root.id, delegation_id: other.delegation_id })
  assert.equal(cross.status, 403)
  assert.equal(cross.body.error.code, 'CROSS_TREE_DENIED')
  // The same id in the other tree is not touched by the refused action.
  const untouched = host.storage.records('delegations').filter(record => record.treeId === 'root-two')
  assert.equal(untouched.length, 3)
  assert.equal(untouched.some(record => record.status === 'running'), true)
  assert.equal(host.storage.records('delegations').find(record => record.delegationId === 'd-1').status, 'running')
})

test('a changed role definition is re-reviewed with a diff and the old fingerprint is rejected', async () => {
  const host = await loadedHost()
  host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', description: 'Reviews', tools: '[read]' }))
  const first = (await state(host, host.root.id)).body.roles.entries.find(role => role.name === 'reviewer')
  const approved = await act(host, { action: 'approve_role_trust', tree_id: host.root.id, role_name: 'reviewer', fingerprint: first.fingerprint })
  assert.equal(approved.status, 200)

  // The definition changes after approval: tools expand and the body changes.
  host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', description: 'Reviews', tools: '[read, grep]', body: 'A new body that materially changes the instructions.' }))
  const after = await state(host, host.root.id)
  const changed = after.body.roles.entries.find(role => role.name === 'reviewer')
  assert.equal(changed.trust, 'stale')
  assert.equal(changed.available, false)
  assert.equal(changed.approved.fingerprint, first.fingerprint)
  assert.equal(changed.change.changes.some(item => item.kind === 'tools_added' && item.names.includes('grep')), true)
  assert.equal(changed.change.changes.some(item => item.kind === 'body'), true)

  const stale = await act(host, { action: 'approve_role_trust', tree_id: host.root.id, role_name: 'reviewer', fingerprint: first.fingerprint })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.error.code, 'TRUST_STALE')

  const reapproved = await act(host, { action: 'approve_role_trust', tree_id: host.root.id, role_name: 'reviewer', fingerprint: changed.fingerprint })
  assert.equal(reapproved.status, 200)
  const final = (await state(host, host.root.id)).body.roles.entries.find(role => role.name === 'reviewer')
  assert.equal(final.trust, 'trusted')
  assert.equal(final.available, true)
  assert.equal(host.storage.records('trust')[0].approvedBy, 'user')
})

test('the settings page reads roles and cleanup for a project and acts by project id', async () => {
  const host = await loadedHost()
  host.setRoleFile('project', 'reviewer.md', roleFile({ name: 'reviewer', description: 'Reviews' }))
  const projectId = host.projectRoot
  const scoped = await host.routeRequest('GET', `${LITE_UI_API.statePath}?project=${encodeURIComponent(projectId)}`)
  assert.equal(scoped.status, 200)
  assert.equal(scoped.body.tree, null, 'the settings page needs no tree selection')
  assert.equal(scoped.body.cleanup !== null, true)
  assert.equal(scoped.body.roles.available, true)
  const reviewer = scoped.body.roles.entries.find(role => role.name === 'reviewer')
  assert.equal(typeof reviewer.fingerprint, 'string')

  const approved = await act(host, { action: 'approve_role_trust', project_id: projectId, role_name: 'reviewer', fingerprint: reviewer.fingerprint })
  assert.equal(approved.status, 200)
  assert.equal(host.storage.records('trust').length, 1)

  const wrongProject = await act(host, { action: 'approve_role_trust', project_id: '/not-visible', role_name: 'reviewer', fingerprint: reviewer.fingerprint })
  assert.equal(wrongProject.status, 403)
  assert.equal(wrongProject.body.error.code, 'TREE_NOT_ACCESSIBLE')

  const reset = await act(host, { action: 'cleanup', kind: 'trust', confirmed: true, project_id: projectId })
  assert.equal(reset.status, 200)
  assert.equal(reset.body.cleanup.removed.trust, 1)
})

test('unloading the plugin removes both UI routes', async () => {
  const host = await loadedHost()
  assert.equal(host.fetchRoutes.size, 2)
  await host.dispose()
  assert.equal(host.fetchRoutes.size, 0)
  const after = await host.routeRequest('GET', LITE_UI_API.statePath)
  assert.equal(after.status, 404)
})

test('degraded mode serves a state payload that explains why managed delegation is off', async () => {
  const { apply } = await import('../index.js')
  const { createFakeHost } = await import('./fake-host.js')
  const host = createFakeHost({ subagents: false })
  await apply(host.ctx)
  const response = await host.routeRequest('GET', LITE_UI_API.statePath)
  assert.equal(response.status, 200)
  assert.equal(response.body.degraded, true)
  assert.equal(response.body.projects.length, 0)
  assert.equal(response.body.notices.some(notice => notice.code === 'CAPABILITY_SUBAGENTS_UNAVAILABLE'), true)
  const refused = await host.routeRequest('POST', LITE_UI_API.actionPath, { action: 'update_settings', values: {} })
  assert.equal(refused.status, 403)
  assert.equal(refused.body.error.code, 'CAPABILITY_UNAVAILABLE')
})
