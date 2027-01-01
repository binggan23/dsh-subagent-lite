# Compatibility and release checklist (T09)

This document records what was **actually executed** for the DSH 0.4 compatibility
gate, what is still unverified, and which combinations block a release. It never
claims acceptance on `0.4.0-rc.2`: that version is the research environment, not a
target.

Design rationale: [compatibility contract](design/compatibility.md) ·
[capability degradation ADR](adr/0010-capability-degradation.md) ·
[persistence](design/persistence.md) · [lifecycle](design/lifecycle.md).

## 1. Manifest range

`package.json` declares `engines.dsh: ">=0.4.0 <0.5.0-0"`.

- Space is the SemVer **AND** operator; `&` is not a valid range and is never used.
- The range admits the whole 0.4 line (`0.4.0` through the last `0.4.x`) including
  its own prereleases (the evaluator runs with `includePrerelease: true`), and
  excludes every `0.5.0*` prerelease and `0.5.0` itself.
- `0.4.0-rc.2` stays **below** the lower bound and is rejected by design.
- The bundle requests **no version exemptions** and declares no
  `peerDependencies["@deepseek-ai/dsh"]`; `engines.dsh` alone decides compatibility.

## 2. Matrix verification (executed)

`npm run verify:compat -- --dsh <DSH installation>` evaluates this bundle's own
manifest with the **installed host's** evaluator
(`evaluatePluginCompatibility` from `@deepseek-ai/dsh-app-boot`), the same function
the loader uses to decide whether a bundle may load.

Executed on the research environment:

```
node scripts/verify-compat.mjs --dsh /home/cookie/.nvm/versions/node/v24.19.0/lib/node_modules/@deepseek-ai/dsh
```

| candidate    | expected | actual | verdict |
| ------------ | -------- | ------ | ------- |
| 0.4.0-rc.2   | reject   | reject | OK      |
| 0.4.0        | accept   | accept | OK      |
| 0.4.1-rc.1   | accept   | accept | OK      |
| 0.4.9        | accept   | accept | OK      |
| 0.5.0-rc.1   | reject   | reject | OK      |
| 0.5.0        | reject   | reject | OK      |

`installed runtime 0.4.0-rc.2: reject` — the research environment correctly refuses
this bundle, so no acceptance claim is possible on it.

`tests/t09-compat.test.js` re-runs the same matrix in the automatic suite (it skips
with an explicit reason when no installed DSH is found beside the running Node
binary, and never adds a runtime dependency: it imports the host's own module).

### What this proves and what it does not

Proves: the range is a valid SemVer AND expression, the boundaries are where the
design says they are, and the host's own loader evaluator produces those verdicts.

Does **not** prove: that the plugin runs on any formal 0.4.x release. No formal
0.4.x host was installed, so **every behavioural item below is unverified for
formal 0.4.x** and is marked accordingly.

### Unverified formal-0.4.x items

| item | status |
| ---- | ------ |
| Plugin boots and registers tools on a formal `0.4.x` host | **unverified** (no formal release used) |
| Host API surface unchanged between `0.4.0-rc.2` and formal `0.4.0`/`0.4.x` | **unverified**; verified only against `0.4.0-rc.2` sources |
| Client slots (`main`, `settings.section`) present on a formal `0.4.x` web client | **unverified** |
| Locale/theme/accessibility behaviour on a formal client | **unverified** |
| Automatic upgrade path from this rc-based build to a formal-0.4.x build | **unverified** |
| `storageDomain` domain-version behaviour on formal `0.4.x` | **unverified**; modelled as `invalid-record` on open |

## 3. Release checklist (formal 0.4.x)

Each row is a behaviour with its reproduction and the evidence that must exist
before release. All rows are **unverified** until executed on a real formal
`0.4.x` host inside a real client; the fake-host regression that covers the same
contract is named where it exists.

| # | scenario | repro | expected evidence | status |
| - | -------- | ----- | ----------------- | ------ |
| 1 | **Hot disable** while an execution runs | Start a delegation, disable the bundle without restarting the process | New delegations refused (`PLUGIN_STOPPING`); running execution gets a durable `stopping` record (`stop.requestedBy: "shutdown"`); capacity and task ownership retained; native `subagent`/`subagent_fork` visible again; UI routes gone; no Lite tool/guard left | **unverified** (fake host: `tests/t09-lifecycle.test.js`, `t02-enforcement.test.js`) |
| 2 | **Restart required** (host asks to restart to finish disabling) | Disable, accept the host's restart prompt, restart | Pre-restart waiting/queued work is `frozen` with reason `plugin-stopped`, gated behind Lead confirmation; running work is `stopping`; nothing auto-dispatches; after re-enable the Lead must confirm | **unverified** (fake host: `t09-lifecycle`, `t06-recovery`) |
| 3 | **Upgrade failure** (validation rejects the new version) | Corrupt or bump the stored domain version so the open fails, then enable | Open rejected; nothing overwritten/auto-started; native entry untouched; failure surfaced with its real code through `capabilities()` and the state route `failure` block | **unverified** (fake host: `t09-lifecycle` storage-open and malformed-record cases) |
| 4 | **Uninstall** | Remove the bundle and restart the host | Lite data kept (disable/uninstall never deletes user data); no Lite tool/guard/route/prompt section/timer left (including the per-Agent `team:policy` override); native entry, native Teams policy and native collaboration intact | **unverified** (fake host: `t09-lifecycle` repeated-cycle and policy-override release cases, `b2-team-policy`) |
| 5 | **Reopen native history with a role** | After unload, open an old child session from native history and continue it | A live managed child keeps its captured grant (mask + agent-scoped guard) for the rest of that execution; a cold resume of a **Spawn** child fails closed through its Lite preset, while a directly revived session is outside that guarantee | **partially verified**: live case by fake host (`t09-lifecycle` "cannot exceed its grant after unload"); Spawn cold resume by `t11-preset-protection`. A session revived directly (`host.addSubagent`), bypassing its recorded preset, is not covered |
| 6 | **Cold resume after unload** | With Lite unloaded, resume a *disposed* managed child through native history or a native message | No wider tool/skill grant than the recorded role | **Spawn: verified on the fake host** (`t11-preset-protection`: the derived preset is unregistered on teardown and the resume is refused `NOT_RESUMABLE` with no native start). **Fork: unverified and release-blocking** — a Fork cannot carry a preset and is warned through `fork_protection_warning`. Formal 0.4.x and a real uninstall remain unverified |
| 7 | **Client slots / accessibility** | Load the panel and settings page in the real client, switch theme, narrow the window, run with a keyboard and a screen reader | Panel and settings entry appear; no DOM/CSS leakage outside the Lite root; focus order and return; 44px touch targets; contrast; zh/en switching | **unverified** (T08 covered the contract and the pure view model only) |
| 8 | **Capability missing** | Boot with `subagents`, `tools`, `storageDomain` or `connection` absent, or with a non-continuable spawn provider | Managed mode off, no tool/guard registered, native entry untouched, a notice naming the missing capability | **unverified** (fake host: `t01-agent`, `t06-capability`) |
| 9 | **Teams guidance consistency** | Ask the Lead to delegate with Agent Teams enabled | The Lead's prompt does not tell it to use hidden `subagent`/`subagent_fork`; it names `member_name` (from `Agent`), `list_agents` or an existing owner; `team_task_*`, `send_message`, `list_agents`, `wait_agent` keep working | **verified on the fake host** (`tests/b2-team-policy.test.js`): managed mode now overrides the `team:policy` section in each managed Agent's own scope, so the stale sentence is replaced rather than contradicted. The **native source text still hardcodes the hidden names**, so formal 0.4.x re-verification remains required (B2) |
| 10 | **Managed mode does not rerun work unconstrained** | Interrupt the process during creation/send/claim/result write, then restart | Possibly-executed work is gated and item-verified; no re-dispatch, no resend, no reclaim; a real success after a stop still counts as success | **unverified** (fake host: `t06-faults`, `t06-recovery`) |
| 12 | **Run-scoped stop** | Stop execution X after the same child session has started a newer native run (a native message waking it) | The stop is NOT sent; the record stays `running` with `stop-run-stale` evidence and the action returns `STALE_EXECUTION`; the newer run is untouched | **partially verified** (fake host: `t03-control` "stop is run-scoped"); the host `subagents.interrupt` API is session-scoped, so run identity can only come from the optional `liteSessionFacts` seam or the observed `subagent/start` stream — a host exposing neither can still only interrupt by session (the check runs synchronously immediately before `subagents.interrupt`, so no in-process run can start between the check and the call) |
| 11 | **Repeated enable/disable** | Toggle the bundle 5+ times and restart between cycles | Exactly one tool registration, one managed guard, one role guard, two routes, at most one Lite timer; live children adopted, never double-restricted | **unverified** (fake host: `t09-lifecycle`) |

## 4. Release blockers

### B1 — Cold resume after unload (Spawn now fail-closed; Fork remains a warned gap)

**Claim.** Once Lite is unloaded, a *cold* resume (a disposed child session restored
by the host) must not run wider than the role it was created under.

**Why the host makes this hard.** Per the verified host model recorded in the
native-runtime research ([global delegation research §9](research/global-delegation.md))
and the installed host sources:

- `agent.ctx.tools.restrict` / `agent.ctx.tools.guard` are effects on the **Agent's
  own fiber**. They hold for a **live** Agent after the plugin unloads (this build
  keeps them and re-adopts them on re-enable), but a disposed Agent's scope is gone.
- The host restores a cold session from the **preset the session recorded**, not
  from any plugin registration. `restoreTarget` calls `agentPresets.mount(childCtx, id)`,
  `retain()` throws `agent-preset/not-found` when the definition is not registered,
  and `restoreTarget` wraps that as `SubagentError('…is unavailable', 'NOT_RESUMABLE')`.
- Only `agentPresets.register(definition)` creates a definition, and its returned
  disposer unregisters it.
- The host exposes no "post-restore, pre-step" hook that an unloaded plugin could
  use, and an unloaded plugin has no fiber to register one on.

**What this build does now for Spawn (fail-closed).** The recorded preset is a hook
this plugin *can* own, so a Spawn child is created under a **Lite-owned preset**:

- The delegating root's current preset id is read from
  `ctx.agentPresets.composedPreset(rootAgent.ctx)` (falling back to
  `presetForSession(rootAgent.session)`), and its child rows are read from the
  profile (`configEditor.configuration()`, the `@deepseek-ai/dsh-agent-preset` row
  whose `config.id` matches).
- A derived definition with the stable id **`lite:<parentId>`** is registered once
  per parent preset per lifecycle, with the parent's `plugins` rows copied
  **verbatim** (so the registry audits the composition it already audited, and no
  second composition is invented). Only the id, name and description differ.
- The derived id is passed as `startActivation({ agentPreset })`, which writes it
  into the child session header.
- On plugin teardown the disposer unregisters it, so a later cold resume is refused
  by the host (`NOT_RESUMABLE`) instead of starting with wider grants. Re-enabling
  re-registers the same deterministic id — including from the records of existing
  managed children — so their cold resume works again.

Verified by `tests/t11-preset-protection.test.js` on the fake host (which models
`register`/disposer, the recorded session preset, and the `NOT_RESUMABLE` refusal):
a Spawn records the derived preset; unloading unregisters it and a cold resume
fails closed with **no native start**; re-enabling re-registers the same id so the
same child resumes; and repeated enable/disable registers once per lifecycle
without stacking definitions.

**What is deliberately not claimed.** Preset protection is *optional hardening*, not
a precondition: a host without `agentPresets`, a preset-free tree, or a parent preset
the profile does not declare still delegates, and the receipt/status/record say
`preset_protection: false` with a reason. It also does not narrow the child below
its role — it keeps the host's own composition and relies on the host refusing an
unregistered definition, so it is a fail-closed *availability* guarantee, not a
second permission system.

**Fork remains a documented, warned gap (still a release blocker).** A Fork's
provider sets `agentPreset: false`, and `assertCapabilities` rejects `agentPreset`
for a provider with `inheritsParentContext` or without `capabilities.agentPreset`.
A Fork child therefore cannot carry the Lite preset and gets **no** fail-closed cold
resume. Every Fork receipt, `AgentControl status`/`result` view and T08 payload now
carries a bounded `fork_protection_warning` (client copy in zh/en), so the gap is
never a silent fact. Because the gap cannot be closed with a supported host
mechanism, a build that claims "role hard constraints survive uninstall" *for Fork
children* remains blocked; the release note must say Spawn is fail-closed and Fork
is not.

**What still holds for every child:**

- Live managed children keep a hard constraint after unload: the agent-scoped mask,
  the agent-scoped monotonic guard and the budget listeners stay on the Agent's
  fiber, and the guard reads only the captured session (never plugin routing), so
  it keeps denying. Verified by tests.
- A **native wake of a still-loaded** plugin reattaches the recorded bounds
  (`reattach` / `managedChildren`). The re-bound grant never exceeds the recorded
  role scope, and for records written by this build it never exceeds the
  **start-time effective grant** either: `role.captured` snapshots the resolved
  `inherit` grant (concrete business-tool and skill names) when the execution
  starts, and a rebuild intersects against it instead of resolving `inherit`
  against the catalog of the moment. A record written by an older build has no
  `role.captured`; rebuilding it falls back to the current role scope, so its
  `inherit` grant is bounded by the role but may include tools/skills that appeared
  in the catalog after it started. That legacy gap is covered by B1's general
  "only safe while loaded" statement.
- Cold resume is therefore only safe while Lite is **loaded** (its `sendMessage`
  path revalidates the role, trust, model, project and task before dispatch) or for
  sessions whose role happens to equal the host default.

**Evidence in the suite.** `tests/t11-preset-protection.test.js` covers the Spawn
fail-closed path, the deterministic re-registration and the no-stacking guarantee;
`tests/t09-lifecycle.test.js` still pins what a *directly revived* session
(`host.addSubagent` after unload, bypassing the recorded preset) exposes, which is
the residual case preset protection does not cover by itself. "a rebuilt inherit
grant is intersected with the start-time snapshot, not the current catalog" proves
the `role.captured` contract: a business tool registered after the execution started
is denied to a rebuilt session.

**Release decision.** Spawn cold resume now fails closed on the *verified* host
semantics above. Still **unverified**: the formal 0.4.x behaviour with a real
uninstall (this evidence is from the fake host, which mirrors the source-confirmed
`retain`/`restoreTarget` path) and the Fork gap, which has no supported host
mechanism. Do not ship a blanket "role hard constraints survive uninstall" claim;
ship "Spawn fails closed, Fork is a warned gap" and re-verify on a real host.

### B2 — Native Teams guidance still names the hidden creation tools (resolved in the plugin)

The shipped Agent Teams prompt section tells the Lead to use names returned by
`subagent` / `subagent_fork` as task owners. Managed mode hides both tools, so the
sentence pointed at tools the model could not call.

**Fix (B2 follow-up).** DSH resolves prompt sections per scope: a section
registered on an Agent's own scope layer replaces the global one of the same name
for that Agent (and its assemblies). Managed mode now registers a same-name
`team:policy` section on the scope of every Agent it manages — the Lead and every
descendant — instead of adding a second, additive section beside the native one.
The override mirrors the native registration exactly (same `order` from
`systemPrompt.getSectionOrder('TEAM_POLICY')`, same retirement notice, empty text
when Agent Teams is not enabled for that Agent, empty text when `agentTeams` is
absent) and changes only the stale sentence:

> Use the `member_name` returned by `Agent`, a name from `list_agents`, or an
> existing task's owner when assigning or filtering shared tasks.

Every other line of the native text is preserved verbatim. The registration is
owned by the Agent's own scope and released from this plugin's teardown, so an
unload/disable restores the native section text, and repeated
enable/disable/adoption cycles keep exactly one override per Agent (a registration
left by a crashed instance is adopted, never stacked).

**Evidence.** `tests/b2-team-policy.test.js` covers the corrected text reaching the
Lead and every descendant, the Teams-disabled and no-`agentTeams` empty cases, the
orphaned-root (`UNAUTHORIZED` → empty) case, unload restoring the native text,
repeated cycles and crash/restart not duplicating the registration, and a drift
guard that re-extracts the installed `TEAM_POLICY` template literal and asserts our
text equals it with only that one sentence replaced. `t09-lifecycle` keeps covering
the model-facing contract through the new mechanism.

**Residual risk.** The native *source text* still hardcodes the hidden names; this
build removes the stale sentence from what a managed Agent reads, not from the
upstream package. Rewriting another plugin's source is out of bounds. Not
release-blocking, but the formal-0.4.x acceptance run must still verify that the
Lead actually uses `Agent`, and the drift guard fails on the next DSH upgrade if
the surrounding native text changes.

## 4b. Cleanup scope (T09 review of T08)

The spec requires three separate user actions, explicit blockers, and preservation
of native facts. Verified in `tests/t09-lifecycle.test.js` and the T08 route suite:

- **Actions.** `ended` removes only reviewed/ended Lite delegation records and
  prunes their stale queue entries; `trust` removes only the selected project's
  Lite trust rows; `all` wipes Lite rows (delegations, trees, counters, trust) for
  the scoped trees/project. Each needs its own explicit `confirmed: true`.
- **Scope.** The UI passes the selected project's accessible Lead trees and that
  project; inaccessible trees are never counted, named, blocked on or removed.
  Settings are configuration and are kept. `cleanupPlan()`/`runCleanup()` with no
  scope cover all Lite rows (host API only).
- **Blockers.** `all` refuses while any unresolved work (including a
  `plugin-stopped` freeze or a `stopping` unload request), an unknown delivery,
  or a required security association exists. `ended` and `trust` stay available
  independently; `ended` still refuses records with unknown delivery or a security
  association. `storage-unavailable` blocks too.
- **Preservation.** Cleanup never touches native sessions, boards, task history or
  role Markdown files; `native_preserved: true` is reported on every result.

## 5. Degradation rules actually implemented

| missing | behaviour |
| ------- | --------- |
| `tools` / `subagents` / `storageDomain` / a continuable spawn provider | managed mode off; no tool, guard, timer or prompt section registered; native entry untouched; the missing capability is named in the notice and in the degraded state payload |
| `connection` (UI) | Lite tools keep working, no UI API is exposed, no route registered |
| `agentTeams` | task binding is refused with an explicit code; plain work still available |
| monitoring evidence (Watchdog) | notices only; `auto_stop_allowed: false`; no auto-stop |
| UI slots | the panel enhancement is disabled; the settings entry is independent |
| storage open / version mismatch / malformed record | managed mode off; **existing data is not overwritten**, nothing auto-starts, the native entry stays; the real error code and detail are surfaced |

## 6. Reproducing everything in this document

```bash
npm test                                                          # full suite
node --check client.js                                            # client entry parses
npm run verify:compat -- --dsh <path to @deepseek-ai/dsh>          # matrix
```

The compatibility script exits non-zero when any candidate verdict differs from the
expected matrix, so it is usable as a release gate in CI.
