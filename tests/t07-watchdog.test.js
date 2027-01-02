import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ARGS, completed, loadedHost, notificationText, restart, settle, watchdogNotices } from './support.js'

const MINUTE = 60 * 1000

function recordOf(host, delegationId) {
  return host.storage.records('delegations').find(record => record.delegationId === delegationId)
}

/** Visible progress from a stopping execution (assistant message + tool result). */
function emitProgress(host, child) {
  host.emitSessionEvent(child, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [] }, stream: [] })
}

test('a stalled execution alerts the Lead once at 20 minutes of no progress, not at 19', async () => {
  const host = await loadedHost({ manualTime: true })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'slow-worker' }, host.root)
  assert.equal(receipt.status, 'running')
  const child = host.activations[0].child

  host.clock.advance(19 * MINUTE)
  await host.waitFor(() => false, { attempts: 12 }).catch(() => {})
  assert.equal(host.notifications.length, 0, '19 minutes of no progress is not an anomaly')

  host.clock.advance(1 * MINUTE)
  await host.waitFor(() => host.notifications.length === 1)
  const text = notificationText(host.notifications[0])
  assert.match(text, /d-1/)
  assert.match(text, new RegExp(receipt.execution_id))
  assert.match(text, /20 minute/i, 'the alert states the elapsed no-progress time')
  assert.match(text, /watchdog|no visible progress/i)
  assert.match(text, /nothing was stopped|no stop/i, 'an alert is not a stop')

  const record = recordOf(host, 'd-1')
  assert.equal(record.watchdog.alert.kind, 'no-progress')
  assert.equal(record.status, 'running')
  assert.equal(host.interruptCalls.length, 0, 'auto-stop is off by default')

  // The same anomaly is only reported once.
  host.clock.advance(15 * MINUTE)
  await host.waitFor(() => host.scheduler.pendingCount() >= 0)
  assert.equal(host.notifications.length, 1, 'one alert per anomaly')

  // Real progress resets the anomaly; a later stall alerts again as a new anomaly.
  await host.runModelStep(child)
  host.clock.advance(20 * MINUTE)
  await host.waitFor(() => host.notifications.length === 2)
  assert.match(notificationText(host.notifications[1]), /d-1/)
  assert.equal(recordOf(host, 'd-1').watchdog.alert.kind, 'no-progress')
})

test('a long-running tool uses the 45-minute rule instead of stacking the 20-minute rule', async () => {
  const host = await loadedHost({ manualTime: true })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'bash-worker' }, host.root)
  const child = host.activations[0].child
  const call = host.startToolCall(child, 'bash')

  host.clock.advance(44 * MINUTE)
  await host.waitFor(() => false, { attempts: 12 }).catch(() => {})
  assert.equal(host.notifications.length, 0, 'an in-flight long tool does not alert at 20 minutes')

  host.clock.advance(1 * MINUTE)
  await host.waitFor(() => host.notifications.length === 1)
  const text = notificationText(host.notifications[0])
  assert.match(text, /bash/)
  assert.match(text, /45 minute/i)
  const record = recordOf(host, 'd-1')
  assert.equal(record.watchdog.alert.kind, 'same-tool')

  host.finishToolCall(child, call.callId)
  await host.waitFor(() => recordOf(host, 'd-1').watchdog.alert === null)
  host.clock.advance(20 * MINUTE)
  await host.waitFor(() => host.notifications.length === 2)
  assert.equal(recordOf(host, 'd-1').watchdog.alert.kind, 'no-progress')
})

test('known waits (approval, user answer, teammate wait) are never reported as no progress', async () => {
  const host = await loadedHost({ manualTime: true })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'approval-worker' }, host.root)
  const child = host.activations[0].child
  host.pauseAgent(child, 'pause-talk-1')
  host.clock.advance(40 * MINUTE)
  await host.waitFor(() => false, { attempts: 12 }).catch(() => {})
  assert.equal(host.notifications.length, 0, 'a blocking approval/user wait is excluded')
  assert.equal(recordOf(host, 'd-1').watchdog.waitKind, 'approval-or-user')

  host.resumeAgent(child, 'pause-talk-1')
  host.clock.advance(19 * MINUTE)
  await host.waitFor(() => false, { attempts: 12 }).catch(() => {})
  assert.equal(host.notifications.length, 0, 'a wait does not consume the no-progress budget')

  const second = await loadedHost({ manualTime: true })
  await second.callTool('Agent', { ...AGENT_ARGS, name: 'teammate-waiter' }, second.root)
  const waiter = second.activations[0].child
  second.startToolCall(waiter, 'wait_agent')
  second.clock.advance(40 * MINUTE)
  await second.waitFor(() => false, { attempts: 12 }).catch(() => {})
  assert.equal(second.notifications.length, 0, 'a teammate wait is excluded')
  assert.equal(recordOf(second, 'd-1').watchdog.waitKind, 'teammate')
})

test('auto-stop is off by default and only an enabled, verifiable execution can be stopped', async () => {
  const host = await loadedHost({ manualTime: true })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'stuck-worker' }, host.root)
  host.clock.advance(60 * MINUTE)
  await host.waitFor(() => host.notifications.length === 1)
  assert.equal(host.interruptCalls.length, 0, 'auto-stop is off by default even after an hour')

  const enabled = await host.ctx.subagentLite.updateSettings({ watchdog_auto_stop_enabled: true })
  assert.equal(enabled.watchdog_auto_stop_enabled, true)
  assert.equal(enabled.watchdog_auto_stop_min_wait_ms, 10 * MINUTE)
  assert.equal(enabled.watchdog_auto_stop_checks, 2)
  host.clock.advance(20 * MINUTE)
  await host.waitFor(() => host.interruptCalls.length === 1)
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'stopping')
  assert.equal(record.stop.requestedBy, 'watchdog')
  assert.equal(host.subagents.capacityOf(host.root).running, 1, 'stopping keeps the slot')
  assert.equal(host.notifications.length, 1, 'the auto-stop itself is not a second alert')
})

test('auto-stop needs the alert plus 10 minutes and two further stalled checks', async () => {
  const host = await loadedHost({ manualTime: true })
  await host.ctx.subagentLite.updateSettings({ watchdog_auto_stop_enabled: true })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'stuck-worker' }, host.root)
  host.clock.advance(20 * MINUTE)
  await host.waitFor(() => host.notifications.length === 1)
  assert.equal(host.interruptCalls.length, 0, 'no stop at the alert itself')

  // One stalled check at +5 minutes: the check count is not there yet.
  host.clock.advance(5 * MINUTE)
  await host.waitFor(() => recordOf(host, 'd-1').watchdog.rechecks >= 1)
  assert.equal(host.interruptCalls.length, 0, 'one recheck is not enough')

  // At +9 minutes the second check has not happened yet either.
  host.clock.advance(4 * MINUTE)
  await host.waitFor(() => false, { attempts: 12 }).catch(() => {})
  assert.equal(host.interruptCalls.length, 0, 'fewer than 10 minutes after the alert does not stop it')

  // +10 minutes and the second stalled check: now the stop is requested.
  host.clock.advance(1 * MINUTE)
  await host.waitFor(() => host.interruptCalls.length === 1)
  assert.equal(recordOf(host, 'd-1').stop.requestedBy, 'watchdog')
  assert.equal(recordOf(host, 'd-1').watchdog.rechecks >= 2, true)
})

test('auto-stop also requires the check count when it is configured higher', async () => {
  const host = await loadedHost({ manualTime: true })
  await host.ctx.subagentLite.updateSettings({ watchdog_auto_stop_enabled: true, watchdog_auto_stop_checks: 3 })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'stuck-worker' }, host.root)
  host.clock.advance(30 * MINUTE)
  await host.waitFor(() => recordOf(host, 'd-1').watchdog.rechecks >= 2)
  assert.equal(host.interruptCalls.length, 0, '10 minutes and two checks are not enough when three are configured')
  host.clock.advance(5 * MINUTE)
  await host.waitFor(() => host.interruptCalls.length === 1)
})

test('progress, a new execution or insufficient evidence cancels auto-stop', async () => {
  // (a) progress resumes before the gate is satisfied.
  const progressed = await loadedHost({ manualTime: true })
  await progressed.ctx.subagentLite.updateSettings({ watchdog_auto_stop_enabled: true })
  await progressed.callTool('Agent', { ...AGENT_ARGS, name: 'recovering-worker' }, progressed.root)
  const child = progressed.activations[0].child
  progressed.clock.advance(20 * MINUTE)
  await progressed.waitFor(() => progressed.notifications.length === 1)
  progressed.clock.advance(5 * MINUTE)
  await progressed.waitFor(() => recordOf(progressed, 'd-1').watchdog.rechecks >= 1)
  assert.equal(progressed.interruptCalls.length, 0)
  // Progress arrives before the 10-minute gate: the armed auto-stop is reset.
  await progressed.runModelStep(child)
  await progressed.waitFor(() => recordOf(progressed, 'd-1').watchdog.alert === null)
  progressed.clock.advance(15 * MINUTE)
  await progressed.waitFor(() => false, { attempts: 12 }).catch(() => {})
  assert.equal(progressed.interruptCalls.length, 0, 'progress resets the anomaly, so no auto-stop')
  assert.equal(progressed.notifications.length, 1, 'the old alert is not repeated')

  // (b) insufficient monitoring evidence never auto-stops.
  const degraded = await loadedHost({ manualTime: true, optionalCapabilities: { monitoring: false } })
  const settings = await degraded.ctx.subagentLite.updateSettings({ watchdog_auto_stop_enabled: true })
  assert.equal(settings.watchdog_auto_stop_enabled, true)
  const snapshot = await degraded.ctx.subagentLite.capabilities()
  assert.equal(snapshot.auto_stop_allowed, false)
  await degraded.callTool('Agent', { ...AGENT_ARGS, name: 'unverified-worker' }, degraded.root)
  degraded.clock.advance(90 * MINUTE)
  await degraded.waitFor(() => degraded.notifications.length >= 1)
  assert.equal(degraded.interruptCalls.length, 0, 'auto-stop is refused when monitoring evidence is insufficient')
  assert.match(notificationText(degraded.notifications[0]), /auto-stop|monitoring/i)
})

test('a Watchdog-confirmed abnormal stop settles through the T05 task-return seam', async () => {
  const host = await loadedHost({ manualTime: true, teams: true })
  await host.ctx.subagentLite.updateSettings({ watchdog_auto_stop_enabled: true })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'bound-worker', task_id: 'task-1' }, host.root)
  assert.equal(host.getTask('task-1').ownerId, receipt.child_session_id)
  host.clock.advance(40 * MINUTE)
  await host.waitFor(() => host.interruptCalls.length === 1)
  const record = recordOf(host, 'd-1')
  assert.equal(record.stop.requestedBy, 'watchdog')
  host.settleActivation(0, { output: [], stopReason: 'aborted' })
  await host.waitFor(() => recordOf(host, 'd-1').status === 'failed')
  await host.waitFor(() => host.getTask('task-1').status === 'pending')
  const settled = recordOf(host, 'd-1')
  assert.equal(settled.result.failureKind, 'watchdog-stop-confirmed')
  assert.equal(host.getTask('task-1').ownerId ?? null, null, 'the failed member task was returned')
  assert.equal(settled.taskReturns.at(-1).outcome, 'returned')
  assert.equal(settled.lastStop.requestedBy, 'watchdog', 'the outcome remembers the Watchdog stop')
  const resultNotice = host.notifications.find(note => /failed \(aborted\)/.test(notificationText(note)))
  assert.notEqual(resultNotice, undefined, 'the failure result is delivered once')
  assert.match(notificationText(resultNotice), /Watchdog requested this stop/)
  assert.match(notificationText(resultNotice), /task-1: returned/)
})

test('a Lead-requested stop keeps task ownership and is not a Watchdog-confirmed return', async () => {
  const host = await loadedHost({ manualTime: true, teams: true })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'bound-worker', task_id: 'task-1' }, host.root)
  const stop = await host.callTool('AgentControl', { action: 'stop', delegation_id: 'd-1', execution_id: receipt.execution_id }, host.root)
  assert.equal(stop.state, 'stopping')
  host.settleActivation(0, { output: [], stopReason: 'aborted' })
  await host.waitFor(() => recordOf(host, 'd-1').status === 'failed')
  host.clock.advance(10 * MINUTE)
  await host.waitFor(() => false, { attempts: 10 }).catch(() => {})
  const record = recordOf(host, 'd-1')
  assert.equal(record.result.failureKind ?? null, null)
  assert.equal(host.getTask('task-1').status, 'in_progress', 'a Lead stop keeps task ownership')
  assert.equal(host.getTask('task-1').ownerId, receipt.child_session_id)
  assert.equal(record.taskReturns.length, 0)
})

test('a stop without end evidence escalates to the Lead once and is not end evidence', async () => {
  const host = await loadedHost({ manualTime: true })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'stoppable' }, host.root)
  await host.callTool('AgentControl', { action: 'stop', delegation_id: 'd-1', execution_id: receipt.execution_id }, host.root)
  assert.equal(host.notifications.length, 0)
  const capacityBefore = host.subagents.capacityOf(host.root).running

  host.clock.advance(4 * MINUTE)
  await host.waitFor(() => false, { attempts: 8 }).catch(() => {})
  assert.equal(host.notifications.length, 0, 'escalation only after 5 minutes')

  host.clock.advance(1 * MINUTE)
  await host.waitFor(() => host.notifications.length === 1)
  const text = notificationText(host.notifications[0])
  assert.match(text, /d-1/)
  assert.match(text, /not end evidence/i)
  assert.match(text, /capacity/i)
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'stopping')
  assert.equal(record.watchdog.escalation.executionId, receipt.execution_id)
  assert.equal(host.subagents.capacityOf(host.root).running, capacityBefore, 'capacity is still held')

  host.clock.advance(30 * MINUTE)
  await host.waitFor(() => false, { attempts: 12 }).catch(() => {})
  assert.equal(host.notifications.length, 1, 'the escalation reminder is sent once')

  // Real end evidence settles it by the real outcome.
  host.settleActivation(0, { output: [{ type: 'text', text: 'finished anyway' }], stopReason: 'completed' })
  await host.waitFor(() => recordOf(host, 'd-1').status === 'pending-acceptance')
  assert.equal(recordOf(host, 'd-1').result.outcome, 'success', 'a real success after a stop request counts as success')
})

test('the stop escalation survives a restart without duplicating the reminder', async () => {
  const host = await loadedHost({ manualTime: true })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'stoppable' }, host.root)
  await host.callTool('AgentControl', { action: 'stop', delegation_id: 'd-1', execution_id: receipt.execution_id }, host.root)
  host.clock.advance(5 * MINUTE)
  await host.waitFor(() => host.notifications.length === 1)
  await restart(host)
  host.clock.advance(30 * MINUTE)
  await host.waitFor(() => false, { attempts: 12 }).catch(() => {})
  assert.equal(host.notifications.length, 1, 'the persisted escalation is never repeated')
})

test('watchdog settings validate, keep the T04 defaults and enforce the auto-stop floors', async () => {
  const host = await loadedHost({ manualTime: true })
  const defaults = await host.ctx.subagentLite.getSettings()
  assert.equal(defaults.retention_min_lead_steps, 50)
  assert.equal(defaults.watchdog_check_ms, 5 * MINUTE)
  assert.equal(defaults.watchdog_no_progress_ms, 20 * MINUTE)
  assert.equal(defaults.watchdog_same_tool_ms, 45 * MINUTE)
  assert.equal(defaults.watchdog_auto_stop_enabled, false)
  assert.equal(defaults.watchdog_auto_stop_min_wait_ms, 10 * MINUTE)
  assert.equal(defaults.watchdog_auto_stop_checks, 2)
  assert.equal(defaults.stop_escalation_ms, 5 * MINUTE)
  assert.equal(defaults.max_unstarted_per_tree, 100, 'T04 defaults are kept')

  const updated = await host.ctx.subagentLite.updateSettings({
    revision: 0,
    retention_min_lead_steps: 0,
    watchdog_check_ms: 60 * 1000,
    watchdog_no_progress_ms: 2 * MINUTE,
    watchdog_same_tool_ms: 3 * MINUTE,
    stop_escalation_ms: 60 * 1000,
    watchdog_auto_stop_checks: 4,
  })
  assert.equal(updated.revision, 1)
  assert.equal(updated.retention_min_lead_steps, 0)
  assert.equal(updated.watchdog_check_ms, 60 * 1000)
  assert.equal(updated.watchdog_auto_stop_checks, 4)
  assert.equal(updated.stop_escalation_ms, 60 * 1000)
  assert.equal(host.storage.records('settings')[0].retentionMinLeadSteps, 0)

  const rejects = [
    [{ retention_min_lead_steps: -1 }, 'retention'],
    [{ watchdog_no_progress_ms: 1.5 }, 'watchdog_no_progress_ms'],
    [{ watchdog_auto_stop_enabled: 'yes' }, 'watchdog_auto_stop_enabled'],
    [{ watchdog_auto_stop_min_wait_ms: 60 * 1000 }, '10 minutes'],
    [{ watchdog_auto_stop_checks: 1 }, 'checks'],
    [{ watchdog_check_ms: 0 }, 'watchdog_check_ms'],
  ]
  for (const [patch, pattern] of rejects) {
    await assert.rejects(
      host.ctx.subagentLite.updateSettings(patch),
      error => error.code === 'INVALID_SETTINGS' && new RegExp(pattern).test(error.message),
      JSON.stringify(patch),
    )
  }
  assert.equal((await host.ctx.subagentLite.getSettings()).revision, 1, 'rejected updates change nothing')
  await assert.rejects(
    host.ctx.subagentLite.updateSettings({ revision: 0, watchdog_check_ms: 1000 }),
    error => error.code === 'SETTINGS_CONFLICT',
  )
})

test('repeated enable/disable never duplicates the Watchdog timer', async () => {
  const host = await loadedHost({ manualTime: true })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, host.root)
  const armed = host.scheduler.pendingCount()
  assert.equal(armed, 1, 'exactly one Watchdog timer while an execution is active')
  await host.ctx.subagentLite.updateSettings({ watchdog_check_ms: 2 * MINUTE })
  await host.ctx.subagentLite.updateSettings({ watchdog_check_ms: 3 * MINUTE })
  assert.equal(host.scheduler.pendingCount(), 1, 'a settings change re-arms one timer, never stacks')

  await restart(host)
  assert.equal(host.scheduler.pendingCount() <= 1, true, 'a restart arms at most one timer')
  await host.dispose()
  assert.equal(host.scheduler.pendingCount(), 0, 'unload releases the Watchdog timer')

  // A settled execution disarms the Watchdog: nothing left to watch.
  const settled = await loadedHost({ manualTime: true })
  await settled.callTool('Agent', { ...AGENT_ARGS, name: 'short-worker' }, settled.root)
  settled.settleActivation(0, completed('done'))
  await settled.waitFor(() => settled.storage.records('delegations')[0].status === 'pending-acceptance')
  await settled.waitFor(() => settled.scheduler.pendingCount() === 0)
  assert.equal(settled.notifications.length, 1, 'only the result notification')
})

test('an execution replaced between the alert and the stop request is never auto-stopped', async () => {
  const host = await loadedHost({ manualTime: true })
  await host.ctx.subagentLite.updateSettings({ watchdog_auto_stop_enabled: true })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'stuck-worker' }, host.root)
  host.clock.advance(20 * MINUTE)
  await host.waitFor(() => host.notifications.length === 1)
  host.clock.advance(5 * MINUTE)
  await host.waitFor(() => recordOf(host, 'd-1').watchdog.rechecks >= 1)

  // The stalled execution ends and a new one starts before the auto-stop gate.
  host.settleActivation(0, completed('finished at the last moment'))
  await host.waitFor(() => recordOf(host, 'd-1').status === 'pending-acceptance')
  await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', message: 'one more round' }, host.root)
  await host.waitFor(() => recordOf(host, 'd-1').status === 'running')
  const oldExecutionId = receipt.execution_id
  const newExecutionId = recordOf(host, 'd-1').execution.id
  assert.notEqual(newExecutionId, oldExecutionId)
  assert.equal(recordOf(host, 'd-1').watchdog.alert, null, 'the new execution starts without the old alert')

  // The old alert would have fired its stop at +10 minutes; the new execution
  // is only 10 minutes old and has had no alert yet, so nothing is stopped.
  host.clock.advance(10 * MINUTE)
  await host.waitFor(() => false, { attempts: 12 }).catch(() => {})
  assert.equal(host.interruptCalls.length, 0, 'the old anomaly never stops the new execution')
  assert.equal(recordOf(host, 'd-1').stop ?? null, null)
  assert.equal(recordOf(host, 'd-1').watchdog.alert, null)

  // The new execution gets its own alert and, after the gate, its own stop.
  host.clock.advance(10 * MINUTE)
  await host.waitFor(() => recordOf(host, 'd-1').watchdog.alert !== null)
  host.clock.advance(10 * MINUTE)
  await host.waitFor(() => host.interruptCalls.length === 1)
  assert.equal(recordOf(host, 'd-1').stop.executionId, newExecutionId, 'the stop targets only the new execution')
})

test('a recovered, adopted execution is watched from the confirmation time, not the crash', async () => {
  const host = await loadedHost({ manualTime: true })
  const root = host.root
  const hold = host.holdNextStartResult()
  const pending = host.callTool('Agent', { ...AGENT_ARGS, name: 'recovered' }, root)
  await host.waitFor(() => host.activations.length === 1)
  await host.dispose()
  hold.release()
  await settle()
  await restart(host)
  host.clock.advance(120 * MINUTE)
  await host.waitFor(() => false, { attempts: 12 }).catch(() => {})
  assert.equal(host.notifications.length, 0, 'pre-restart time is not counted as a stall')

  const confirmed = await host.callTool('AgentControl', { action: 'resume', delegation_id: 'd-1', confirm: true }, root)
  assert.equal(confirmed.state, 'running')
  const record = recordOf(host, 'd-1')
  assert.equal(record.watchdog.progressAt >= host.clock.now(), true, 'the baseline starts at adoption')
  assert.equal(record.watchdog.alert, null)
  await host.waitFor(() => host.scheduler.pendingCount() >= 1)

  host.clock.advance(5 * MINUTE)
  await host.runModelStep(host.activations[0].child)
  host.clock.advance(5 * MINUTE)
  await host.waitFor(() => recordOf(host, 'd-1').watchdog.progressAt > record.watchdog.progressAt)
  assert.equal(host.notifications.length, 0)
  host.clock.advance(20 * MINUTE)
  await host.waitFor(() => host.notifications.length === 1)
  assert.equal(recordOf(host, 'd-1').watchdog.alert.kind, 'no-progress')
})

test('recovery-gated and stopped work never produces a Watchdog alert', async () => {
  // A pre-restart record that still waits for Lead confirmation is not watched.
  const gated = await loadedHost({ capacityLimit: 1, manualTime: true })
  await gated.callTool('Agent', { ...AGENT_ARGS, name: 'holder' }, gated.root)
  await gated.callTool('Agent', { ...AGENT_ARGS, name: 'queued' }, gated.root)
  await restart(gated)
  gated.clock.advance(120 * MINUTE)
  await gated.waitFor(() => false, { attempts: 12 }).catch(() => {})
  assert.equal(gated.notifications.length, 0, 'gated pre-restart work is not an anomaly')

  // A stopping execution raises at most the one escalation, never a stall alert.
  const stopping = await loadedHost({ manualTime: true })
  const receipt = await stopping.callTool('Agent', { ...AGENT_ARGS, name: 'stoppable' }, stopping.root)
  await stopping.callTool('AgentControl', { action: 'stop', delegation_id: 'd-1', execution_id: receipt.execution_id }, stopping.root)
  stopping.clock.advance(60 * MINUTE)
  await stopping.waitFor(() => stopping.notifications.length === 1)
  await stopping.waitFor(() => false, { attempts: 12 }).catch(() => {})
  assert.equal(stopping.notifications.length, 1, 'only the escalation reminder')
  assert.match(notificationText(stopping.notifications[0]), /Stop escalation/i)
  assert.equal(/no visible progress/i.test(notificationText(stopping.notifications[0])), false)
  assert.equal(stopping.interruptCalls.length, 1, 'a stopping execution is never auto-stopped twice')
})

test('a handoff waiting-lead execution is not reported as stalled', async () => {
  const host = await loadedHost({ manualTime: true })
  await host.ctx.subagentLite.updateSettings({ watchdog_auto_stop_enabled: true })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'questioning-worker' }, host.root)
  const child = host.activations[0].child
  await host.callTool('AgentControl', { action: 'handoff', question: 'Which branch?' }, child)
  host.settleChild(child.id, { output: [], stopReason: 'completed' })
  await host.waitFor(() => recordOf(host, 'd-1').execution.endedAt !== null)
  host.clock.advance(120 * MINUTE)
  await host.waitFor(() => false, { attempts: 12 }).catch(() => {})
  assert.equal(watchdogNotices(host).length, 0, 'a handoff is a Lead wait, not a stall')
  assert.equal(host.interruptCalls.length, 0)
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'waiting-lead')
  assert.equal(record.execution.endedAt !== null, true)
  assert.equal(record.taskReturns.length, 0)
  assert.equal(receipt.status, 'running')
})

test('child steps never count as Lead steps and counters are per tree', async () => {
  const host = await loadedHost({ manualTime: true, roots: 2 })
  const [rootA, rootB] = host.roots
  const child = await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker' }, rootA)
  host.settleActivation(0, completed('done'))
  await host.waitFor(() => recordOf(host, 'd-1').status === 'pending-acceptance')
  const childAgent = host.agents.get(child.child_session_id)

  // A child model step is progress for the Watchdog, never a Lead step.
  await host.runModelStep(childAgent)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.storage.records('counters').length, 0, 'a child step does not create a Lead step counter')

  // A Lead step on another tree does not advance this tree's counter.
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'worker-b' }, rootB)
  host.leadStep(rootB)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.storage.records('counters').some(item => item.treeId === rootA.id), false)
  host.leadStep(rootA)
  await host.waitFor(() => host.storage.records('counters').some(item => item.treeId === rootA.id && item.leadSteps === 1))
  assert.equal(host.storage.records('counters').find(item => item.treeId === rootB.id)?.leadSteps, 1)
})

test('a tool dispatch is visible progress and starts a separate 45-minute anomaly', async () => {
  const host = await loadedHost({ manualTime: true })
  await host.callTool('Agent', { ...AGENT_ARGS, name: 'mixed-worker' }, host.root)
  const child = host.activations[0].child
  host.clock.advance(20 * MINUTE)
  await host.waitFor(() => host.notifications.length === 1)
  assert.equal(recordOf(host, 'd-1').watchdog.alert.kind, 'no-progress')

  // A new tool dispatch is visible activity: the earlier alert is cleared,
  // and the call itself is governed by the 45-minute rule (not at 20 minutes).
  const call = host.startToolCall(child, 'bash')
  await host.waitFor(() => recordOf(host, 'd-1').watchdog.alert === null)
  host.clock.advance(44 * MINUTE)
  await host.waitFor(() => false, { attempts: 12 }).catch(() => {})
  assert.equal(host.notifications.length, 1, 'the in-flight tool does not alert at 20 or at 44 minutes')
  host.clock.advance(1 * MINUTE)
  await host.waitFor(() => host.notifications.length === 2)
  assert.equal(recordOf(host, 'd-1').watchdog.alert.kind, 'same-tool')

  // The result resets it; a later stall is a new anomaly again.
  host.finishToolCall(child, call.callId)
  await host.waitFor(() => recordOf(host, 'd-1').watchdog.alert === null)
  host.clock.advance(20 * MINUTE)
  await host.waitFor(() => host.notifications.length === 3)
  assert.equal(recordOf(host, 'd-1').watchdog.alert.kind, 'no-progress')
})

test('the result view exposes the same bounded retention and watchdog state as status', async () => {
  const host = await loadedHost({ manualTime: true })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'viewed-worker' }, host.root)
  host.clock.advance(20 * MINUTE)
  await host.waitFor(() => host.notifications.length === 1)
  const status = await host.callTool('AgentControl', { action: 'status', delegation_id: 'd-1' }, host.root)
  assert.equal(status.delegation.watchdog.alert.kind, 'no-progress')
  assert.equal(typeof status.delegation.watchdog.last_progress_at, 'number')
  const result = await host.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, host.root)
  assert.equal(result.state, 'unfinished')
  assert.equal(result.watchdog.alert.kind, 'no-progress', 'the unfinished result carries the Watchdog state')

  host.settleActivation(0, completed('done'))
  await host.waitFor(() => recordOf(host, 'd-1').status === 'pending-acceptance')
  const finalResult = await host.callTool('AgentControl', { action: 'result', delegation_id: 'd-1' }, host.root)
  assert.equal(finalResult.state, 'final')
  assert.equal(finalResult.watchdog?.alert, undefined, 'a settled execution has no outstanding alert')
  assert.equal(finalResult.retention.state, 'review-required')
  assert.equal(finalResult.retention.remaining_lead_steps, 50)
  assert.equal(finalResult.execution_id, receipt.execution_id)
})

test('progress while stopping never erases the escalation and never re-fires it', async () => {
  const host = await loadedHost({ manualTime: true })
  await host.ctx.subagentLite.updateSettings({ watchdog_auto_stop_enabled: true })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'watched-stopper' }, host.root)
  const child = host.activations[0].child

  // Alert at 20 minutes, Watchdog auto-stop at 30, escalation at 35.
  host.clock.advance(30 * MINUTE)
  await host.waitFor(() => host.interruptCalls.length === 1)
  assert.equal(recordOf(host, 'd-1').status, 'stopping')
  host.clock.advance(5 * MINUTE)
  await host.waitFor(() => host.notifications.filter(note => /Stop escalation/i.test(notificationText(note))).length === 1)
  const escalations = () => host.notifications.filter(note => /Stop escalation/i.test(notificationText(note))).length
  const recordAfterEscalation = recordOf(host, 'd-1')
  assert.equal(recordAfterEscalation.watchdog.escalation.executionId, receipt.execution_id)
  assert.equal(host.subagents.capacityOf(host.root).running, 1, 'the stop still holds its slot')

  // The execution keeps producing visible progress while stopping: this is
  // not a new anomaly and must not resurrect the one-shot escalation.
  emitProgress(host, child)
  host.clock.advance(5 * MINUTE)
  await new Promise(resolve => setImmediate(resolve))
  emitProgress(host, child)
  host.clock.advance(10 * MINUTE)
  await host.waitFor(() => false, { attempts: 12 }).catch(() => {})

  assert.equal(escalations(), 1, 'exactly one escalation reminder per stop request')
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'stopping', 'progress does not settle the stopping execution')
  assert.equal(record.stop.requestedBy, 'watchdog', 'the stop request marker is preserved')
  assert.equal(record.watchdog.stopRequest.at, recordAfterEscalation.watchdog.stopRequest.at)
  assert.equal(record.watchdog.escalation.at, recordAfterEscalation.watchdog.escalation.at)
  assert.equal(record.result.version, 0, 'progress is not end evidence')
  assert.equal(host.interruptCalls.length, 1, 'no second stop is requested')
  assert.equal(host.subagents.capacityOf(host.root).running, 1, 'capacity is still held')

  // Real end evidence still settles by the real outcome.
  host.settleActivation(0, { output: [], stopReason: 'aborted' })
  await host.waitFor(() => recordOf(host, 'd-1').status === 'failed')
  assert.equal(recordOf(host, 'd-1').result.failureKind, 'watchdog-stop-confirmed')
})

test('a Lead-requested stop with an outstanding alert keeps its single escalation', async () => {
  const host = await loadedHost({ manualTime: true })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'lead-stopper' }, host.root)
  const child = host.activations[0].child
  host.clock.advance(20 * MINUTE)
  await host.waitFor(() => host.notifications.length === 1)
  assert.equal(recordOf(host, 'd-1').watchdog.alert.kind, 'no-progress')

  await host.callTool('AgentControl', { action: 'stop', delegation_id: 'd-1', execution_id: receipt.execution_id }, host.root)
  host.clock.advance(5 * MINUTE)
  await host.waitFor(() => host.notifications.filter(note => /Stop escalation/i.test(notificationText(note))).length === 1)
  const escalations = () => host.notifications.filter(note => /Stop escalation/i.test(notificationText(note))).length

  emitProgress(host, child)
  host.clock.advance(15 * MINUTE)
  await host.waitFor(() => false, { attempts: 12 }).catch(() => {})
  assert.equal(escalations(), 1, 'progress while stopping never re-arms the escalation')
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'stopping')
  assert.equal(record.stop.requestedBy, 'lead')
  assert.equal(record.watchdog.escalation.executionId, receipt.execution_id)
})

test('a stop escalation pending across a restart is delivered once, not lost', async () => {
  const host = await loadedHost({ manualTime: true })
  const receipt = await host.callTool('Agent', { ...AGENT_ARGS, name: 'restarted-stopper' }, host.root)
  await host.callTool('AgentControl', { action: 'stop', delegation_id: 'd-1', execution_id: receipt.execution_id }, host.root)
  assert.equal(host.notifications.length, 0)

  // Restart inside the 5-minute window: the in-memory timer is gone.
  host.clock.advance(1 * MINUTE)
  await restart(host)
  const escalations = () => host.notifications.filter(note => /Stop escalation/i.test(notificationText(note))).length
  assert.equal(escalations(), 0, 'the restart itself is not an escalation')

  host.clock.advance(30 * MINUTE)
  await host.waitFor(() => escalations() === 1)
  const record = recordOf(host, 'd-1')
  assert.equal(record.status, 'stopping', 'the restarted record still waits for end evidence')
  assert.equal(record.watchdog.escalation.executionId, receipt.execution_id)
  assert.match(notificationText(host.notifications.find(note => /Stop escalation/i.test(notificationText(note)))), /not end evidence/i)

  // It is still one-shot: more time and another restart do not repeat it.
  host.clock.advance(30 * MINUTE)
  await restart(host)
  host.clock.advance(30 * MINUTE)
  await host.waitFor(() => false, { attempts: 12 }).catch(() => {})
  assert.equal(escalations(), 1, 'a restart never duplicates an escalation that was already sent')
})
