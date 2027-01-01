# dsh-subagent-lite

A managed delegation layer for DeepSeek Harness (DSH) subagents. It adds two model tools, `Agent` and `AgentControl`, on top of DSH's native agent tree, child sessions, subagent capacity, and storage domain. DSH keeps owning sessions, execution, model authorization, messaging, and (later) the Teams board; Lite owns delegation records, role discovery and trust, runtime role enforcement, result delivery, and acceptance.

## Status

This package is under active implementation. The current build (T01 + T02 + T03 + T04 + T05 + T06) provides:

- one managed creation entry, `Agent`, for background delegations and immediate foreground waits, with built-in `general-purpose` and Markdown-defined project/user roles;
- project/user role discovery under `.dsh/agents_lite/`, per-role diagnostics, built-in protection, whole-definition project precedence, and user-approved project role trust;
- runtime role enforcement: business-tool whitelists, skill allowlists, preload skills, single-run model/thinking overrides, and per-execution `max_steps`, attached on `agent/created` and re-checked at every restricted tool call;
- Spawn and native Fork creation (`inherit_context: true`) with the same role enforcement, and explicit rejection when a real Fork cannot be provided;
- `AgentControl` actions `roles`, `status`, `result`, `cancel`, `stop`, `resume`, `handoff`, `accept`, and `close`, with bounded output, caller scope, and explicit version/execution matching;
- persistent delegation records written before any host creation, and exactly one sanitized Lead notification per settled background result;
- per-tree persisted ready FIFOs shared by new delegations and cold resumes (ordered by ready time), capacity waiting admitted only by the host's admission result, dependency waiting for bound Teams tasks, configurable per-tree unstarted limits and capacity/dependency wait reminders, foreground-to-background conversion receipts, dequeue revalidation, and freeze/unfreeze through Lead confirmation;
- Teams task binding after start: the child claims its authorized task under its own identity with the current native revision, business tools/skills stay blocked until the claim is confirmed (a claim failure/conflict ends the execution with no business side effects and reports the native error code once), and the persisted task snapshot/revision is refreshed after the claim;
- authorized-task-only board authority: a bound member can only complete its authorized task through `team_task_update`; cross-task targets, reassign, delete, dependency changes, edit, release, reopen and claim are denied, and the old member's business work is blocked and reported when the task is returned, reassigned, completed, or no longer verifiable;
- terminal-failure task returns across every observable member (Lite-managed and third-party): per item, re-verified tree/project/owner-session/revision/newer-execution/write authority, CAS `release` to unowned `pending`, and itemized `returned` / `reassigned` / `completed` / `conflict` / `unverified` / `skipped` reporting in one Lead notice (also exposed on `AgentControl result`/`status` as `task_returns`); normal end only reminds the Lead about in-progress tasks and never auto-completes or returns them;
- managed-mode hiding of the native `subagent` / `subagent_fork` tools while native `send_message`, `list_agents`, `wait_agent`, `team_task_list`, `team_task_get`, and the T03 handoff path stay available; management authority (`Agent`, `interrupt_agent`, `team_task_create`, `team_task_update`) is hidden from role-managed subagents except for `team_task_update` on a bound member's own authorized task when its claim is confirmed;
- explicit delivery uncertainty for initial prompts, cold-resume messages, task claims and result notifications (`pending-delivery` / `received` / `failed` / `unknown`), a reserved child-session id persisted before every creation, and restart recovery that never auto-continues: pre-restart work is classified as provably unstarted, possibly executed, or terminal, is gated behind Lead confirmation (`AgentControl resume` batch `delegation_ids` for unstarted, `confirm: true` for checked possibly-executed items), and restores known terminal results, task returns, acceptance and retention baselines without re-dispatch, re-return or re-accept;
- a bounded host capability/notice snapshot (critical capabilities gate managed mode; missing Teams, UI slots or monitoring signals only disable that enhancement and surface notices; insufficient monitoring keeps `auto_stop_allowed` false for T07).

Not in this build yet: Watchdog and retention (T07), the sidebar panel and settings page (T08), compatibility gating and uninstall behavior (T09). The T04 settings are persisted and have host-side getters/setters; the settings UI arrives in T08. The Watchdog calls the T05 reconciliation seam `service.triggerTerminalFailure(...)` (see Teams task binding and returns) and must consume the capability snapshot's `auto_stop_allowed`.

## Install

The package is a DSH bundle: `package.json` declares `dsh.bundle.patch`, and `cordis.patch.yml` inserts one plugin row (`id: subagent-lite`, `name: dsh-subagent-lite`). Install it into a DSH profile as a local bundle and enable the `subagent-lite` row. Do not copy files into the DSH installation. No runtime npm dependencies or build step are required; the plugin runs from plain ESM `.js` files on Node 24.

The plugin row has no configuration yet. It activates only when the host provides all critical capabilities; otherwise it registers nothing and leaves the native creation tools untouched.

## Tools

### `Agent` (Lead only)

Creates one new delegation in the caller's agent tree. Required: `role`, `lifetime`, and at least one work goal (`task` and/or `task_id`). Optional: `name`, `inherit_context`, `run_in_background`, `model`, `thinking`.

The call validates the role, trust, model authorization, capabilities and arguments before persisting anything, persists the delegation, re-checks the latest role at the actual start boundary, and then asks the host to create the child. It returns a stable tree-local delegation id (`d-1`, `d-2`, ...), the accepted state, and — only once the host actually created them — the member name, child session id, and Lite execution id. Validation failures, unknown roles, untrusted/invalid roles, unauthorized models, and illegal member names return an actionable error and create nothing, queue nothing, and change no ownership. An explicitly chosen role is never replaced with `general-purpose`.

Defaults in this build: background Spawn. A background request is persisted and either started, queued for a free subagent slot, queued for its bound team task dependencies, or frozen; its final result is still delivered to the Lead exactly once. With `run_in_background: false` the call waits synchronously only when it can start immediately and returns the final result or a handoff question as the **one** terminal delivery (no duplicate background notice). If it must wait for capacity or task dependencies, the call returns an immediate **background-conversion receipt** (`converted_to_background: true`, `queue_reason: "waiting-capacity" | "waiting-dependency"`, the next actor, and the message "converted to background"); it never hangs. The eventual result is delivered once as a background notification.

- `inherit_context: true` starts a real native Fork (provider `fork`) with the same role enforcement. If the host has no genuine Fork provider (continuable, inheriting the parent context) or the provider cannot apply the requested role model override, the combination is rejected explicitly and never changed into Spawn. A Fork inherits the Lead conversation history at its **actual start** (the native fork point excludes the currently unfinished step and its tool batch), so a queued Fork may include messages added while it waited; the submission receipt carries that warning. A queued Fork whose provider disappears at dequeue is frozen as `fork-unavailable` and is never converted to Spawn.
- `task_id` requires the native Agent Teams board and locates a task on **this tree's** board only; a `task` text is supplementary and never creates or owns a task. The board is read at submission and again at every dequeue: an unknown, deleted, completed, or already-owned task rejects with no side effects; a pending task whose `blockedBy` dependencies are incomplete waits in the separate dependency-waiting set (no capacity, no ready-queue entry, no task owner reserved). Creating a task or writing a role name into it never dispatches work. Duplicate concurrent delegations for the same task are rejected; queuing never reserves ownership. Upstream task completion moves the request into the ready FIFO with a **new** ready time, without waiting for Lead acceptance. Task edits, ownership changes, completion, or deletion while waiting freeze the request for Lead review rather than claiming over a new owner.
- After the child is created, Lite performs the native claim itself (`updateTask` with the child as caller and the current revision) and confirms the child is the task owner before any business tool/skill may run. Until then business calls are denied with `TASK_CLAIM_PENDING`; a claim failure/conflict (`TEAM_TASK_ALREADY_CLAIMED`, `TEAM_TASK_STALE_REVISION`, `TEAM_TASK_BLOCKED`, `TEAM_TASK_DELETED`, `TEAM_DISABLED`, ...) keeps business calls blocked with `TASK_CLAIM_FAILED`, records the native code/diagnostic, safely requests the idle execution to stop, and reports once (the direct tool receipt or one Lead notification for a queued start). The claim is never retried blindly against a changed revision; a persistence-unknown claim is confirmed by re-reading the task.
- The per-tree unstarted limit (default 100 accepted-but-unstarted requests, configurable) rejects a new request with `QUEUE_LIMIT_REACHED` before any write when exceeded. Validation failures, unknown roles, untrusted/invalid roles, unauthorized models, illegal member names, queue-limit rejections, duplicate-task rejections, and missing Teams capability create nothing, queue nothing, and change no ownership.
- `model` and `thinking` are single-run overrides. `model` is `provider/model` or a plain model id resolved against the current provider (the role provider when the role names one, otherwise the inherited provider). An explicit model without `thinking` uses that model's default effort and never inherits the parent effort. The override is validated against the host subagent model allowlist (when that setting service exists), the host model catalog, and `ctx.llm.resolveCallConfig`, and is never persisted as a default or applied to later runs.
- When the Lead does not override, role-level `model`/`thinking` defaults are carried for this execution.

### `AgentControl` (Lead only, except `handoff` for a subagent's own work)

- `roles`: bounded role name, description, source, availability, trust state (`builtin`, `not-required`, `untrusted`, `trusted`, `stale`, `invalid`), `effective`, and — for roles with a valid definition — the authorization fingerprint the user approves. Role instructions are never returned. Usable dedicated roles are listed before `general-purpose`.
- `status`: one delegation (with `delegation_id`) or a bounded list of the newest 20 in this tree. Shows the real state, the next actor, wait metadata (`wait_reason`, `waiting_since`, `ready_at`, `reminder_sent_at`), freeze metadata (`frozen_reason`, `frozen_code`, `frozen_detail`), delivery state, claim/return details (`task_claim`, `task_returns`, `open_tasks`, `task_blocks`), the restart `recovery` block (`category`, `state`, `requires`, `evidence`, and `verify` — what the Lead must check) and the bounded `capabilities`/`notices` snapshot, and only identifiers that actually exist. A delegation waiting for creation never shows a member name or child session; a queued resume keeps its existing child session and a pending-delivery message. A reserved child-session id is internal and is never shown before the host confirms creation.
- `result`: distinguishes `unfinished`, `unknown` (needs verification), `unavailable`, and `final` outcomes, with a sanitized, bounded summary or failure diagnostic and the identifiers needed to investigate. Final failure results expose `failure_kind`, `task_claim` and the bounded `task_returns` items (task id, revision, outcome, reason, time, evidence); normal completion exposes still-in-progress `open_tasks`.

- `cancel`: revokes only a request that has not been dispatched. A cancel that races a start returns the real state (`starting`/`running`) as `not-cancelled` and never becomes a stop. Cancelling a queued new delegation removes its FIFO entry, clears the stored prompt and leaves no child session (its record closes with a cancelled marker). Cancelling a queued resume withdraws only that resume request, restores the delegation's previous status and delivery state, and clears the extra message text; the existing child session is kept.
- `stop`: targets one active execution by `execution_id`. A successful host interrupt only enters `stopping`; capacity and ownership stay with the execution until the host confirms it ended, then it settles by the real outcome (`completed` = success, `aborted`/`error`/`refusal`/`max-tokens` = failure). A stale execution id never affects a newer execution or another member.
- `handoff` (subagent only): the calling subagent may hand back only its own current work. It records the pending question, ends that execution through the host turn conclusion, moves to `waiting-lead`, keeps the delegation, child session and task ownership, and releases the slot only when the host confirms the end. It is not success/acceptance and starts no retention.
- `resume` (Lead only): continues the same delegation and child session as a new execution after a handoff reply (`message`) or a cold resume. It re-reads the latest role/trust/host authorization/model through the continuation seam, resets the per-execution step budget, and records a new execution id while preserving the delegation id and child session. Concurrent resumes are serialized per delegation and, at capacity, join the same tree ready FIFO as new delegations (ordered by ready time) with the message kept as `pending-delivery` until the host inbox accepts it. A cold resume calls the host's `sendMessage` on the existing child session; no new child or member is created. For a **frozen** delegation, `resume` is the Lead's explicit confirmation: without a message it only unfreezes and re-queues the request with a new ready time (it creates no execution); a message is rejected for a never-started delegation and appended as a new queued resume for one with a child session. If the condition has not recovered, the call fails and the request stays frozen. After a **restart**, `resume` is also the Lead's recovery confirmation: `delegation_ids: [...]` batch-confirms only provably-unstarted requests (anything that may have executed is rejected with `NOT_BATCH_CONFIRMABLE` and nothing changes); `delegation_id` + `confirm: true` individually confirms a checked possibly-executed request after reviewing the native evidence shown by `status`. Each confirmed request is revalidated (project, role trust, model, task authorization) before it re-enters the ready queue with a new ready time; a failed revalidation keeps it frozen. A payload whose stored text is gone is reported (`PAYLOAD_UNAVAILABLE`) and never reconstructed or resent.
- `accept` (Lead only): accepts the latest successful result only when `result_version` matches; a stale version, a failure result, an active execution, or another tree is rejected. Repeating the same acceptance is idempotent and writes nothing.
- `close` (Lead only): closes a temporary delegation whose final outcome is failure/refusal/output-limit/step-budget-exhausted with no successful result. It preserves the real failure, diagnostic and native failed session reference, never rewrites the outcome as success, and does not complete or return Teams tasks. Persistent, running, successful, stale and cross-tree closes are rejected.

## Scheduling, waiting, and freezing

- **One ready FIFO per root tree.** New delegations and cold resumes compete for the tree's shared native capacity in the same persisted FIFO ordered by ready time (ties keep insertion order). Different trees never share ordering or capacity, and a resident member's ordinary native messaging is never queued.
- **Capacity admission uses the host result.** Lite never reserves a slot by hand: it asks the host to start and treats `ACTIVATION_LIMIT_REACHED` as "keep the request queued", retrying on `subagent/end` events, capacity changes, new local work, the periodic pump tick, and settings changes. A native execution racing Lite for the last slot therefore cannot be overcommitted and the Lite request is not lost. A foreground request that loses that race converts to background instead of persisting a failure.
- **Foreground interruption only stops its own execution.** Aborting the caller of a foreground wait requests a stop of that exact execution through the normal stop path (`stopping`, host interrupt, capacity and ownership retained, end-evidence rules); no background or unrelated execution is stopped. The stop settles by the real outcome and is delivered once as a background notification. A caller abort racing the result write falls back to the same single delivery.
- **Dependency waiting.** A bound team task that is not ready waits outside the ready queue with no capacity and no owner reserved. The native `team/task`/`team/mode` session events (and the pump tick) trigger a re-read of the board; when the blocker completes, the request enters the ready queue with a new ready time.
- **Reminders.** Waiting for capacity reminds the Lead once after 30 minutes by default; waiting for dependencies reminds once after 120 minutes. A reminder never drops the request, and each new waiting phase gets its own one-shot reminder. Both thresholds and the per-tree unstarted limit are configurable through Lite-owned settings (see Settings).
- **Freeze and confirmation.** A project switch, Teams being turned off (for task-bound work), lost role/trust/model authorization, or a task whose owner/status/revision changed while waiting freezes only the affected waiting/queued delegations. They are never migrated to another project or downgraded to plain work, and they remain visible with the missing condition. After the condition recovers, the Lead must confirm explicitly with `AgentControl resume` (no message); the request then re-enters the ready FIFO with a **new** ready time, so it cannot use its old priority. Other delegations keep running or waiting.
- **Dequeue revalidation.** Every dispatch re-reads the latest role/trust/authorization/model, project, capability availability, and task owner/readiness/revision from the native board. A never-dispatched request that fails revalidation is frozen for the Lead; a direct submission that fails its start-time recheck still returns a failure receipt.
- **Persistence.** The ready queue lives in the per-tree `trees` record; wait metadata (`readyAt`, wait reason, reminder state), the freeze reason, and the task snapshot live on the delegation record. Resume request ids are monotonically increasing per delegation so removing one replied message never withdraws a newer one. A failed ready-queue write leaves the waiting record as the durable retry source: the next pump reconciles the missing FIFO entry (idempotently) instead of stranding the request. One process restart reconciliation is T06.

## Delivery uncertainty, fault windows and restart recovery (T06)

Every external action is preceded by a durable intent and followed by a durable outcome.

- **Initial prompt.** The dispatch intent (`starting`, execution id/attempt, reserved child-session id) is persisted before `startActivation({childId})`. `delivery.state` is `pending-delivery` until the host accepts; a full-capacity rejection is a provable non-delivery and returns to the ready FIFO (retried when capacity changes); any other explicit host rejection is reported once (`failed`, with the host code/detail) and never retried; a crash between host acceptance and the outcome write leaves a delivery that recovery can only prove from native facts (see below).
- **Cold-resume message.** The queued message stays stored (`resumeQueue`) and `pending-delivery` until `sendMessage` returns its inbox id (`received`); an explicit rejection clears the queue entry and records `failed`; a crash with an unproven acceptance leaves `unknown` and is never resent. A new run baseline (`execution.priorRunId`) is captured before the send so recovery can tell whether a run actually started.
- **Task claim.** `taskClaim.state` moves `claiming` (`pending-delivery`) → `claimed` (`received`) or `failed` (explicit) / `unverified` (`unknown`). A claim is never retried by recovery; ownership is re-read from the native board.
- **Result write and notification.** A result write that fails persists a `needs-verification` marker and sends **no** notification. A pending result notification that crosses a restart is unproven delivery: it becomes `unknown` and is never re-sent (the Lead reads the persisted result). An explicit notification failure is recorded `failed` and not retried.
- **Reserved child session id.** Before a new creation the service reserves a child session id (a UUID), persists it in the internal record and passes it as `startActivation({ childId })`. The id is never exposed as a member or child session until the host confirms creation. After a crash, the native member catalog (`listDescendants`) and live agents (`agents.get`) tell whether creation happened: absent → provably not created (re-queue after Lead confirmation); present → possibly executed (never recreated).

**Startup reconciliation.** On activation, every persisted delegation is classified once (`recovery` block) and nothing is auto-dispatched or auto-continued:

| category | state | meaning | Lead action |
|---|---|---|---|
| `terminal` | `restored` | a final result or closure is already persisted | read it; nothing is re-dispatched, re-returned, re-accepted or re-counted |
| `unstarted` | `pending-confirmation` | accepted but never dispatched (no dispatch intent, or a reserved child proven absent) | batch-confirm with `resume {delegation_ids}` (or confirm individually); each item is revalidated and re-queued with a new ready time |
| `possibly-executed` | `needs-verification` | a creation/message/claim/result intent exists without a durable outcome | review `recovery.evidence` and `recovery.verify`, then confirm individually with `resume {delegation_id, confirm: true}` |

Gated records leave the ready FIFO, arm no reminders, and are never dispatched by the pump, a new submission or a settings change. Frozen conditions still require Lead confirmation (a restart never unfreezes silently). Confirmation re-reads native facts at that moment:

- a **live run** is adopted as evidence (no second creation or send), and its native end settles the result once;
- a **native run that ended** while Lite was down is restored from the host evidence (stop reason + output when available) without restarting;
- **delivery unknown** (child exists but no proven prompt/message acceptance, or a run with no stop reason) stays `needs-verification`; the unproven queued message copy is cleared and reported, and a later explicit `resume` message starts a new instruction;
- **provably not created** is revalidated and re-queued for a fresh attempt (new attempt id, new reserved child id);
- a **bound task claim** is reconciled from the native owner/revision (`claimed` observed, or `unverified` — never re-claimed).

Pending payload copies follow a strict hygiene rule: work text and queued resume messages are stored only until the host accepts them or the request is cancelled/failed, and are cleared then. A payload that is gone but whose delivery is unproven is reported (`PAYLOAD_UNAVAILABLE`) and never reconstructed or guessed.

**Restart ordering.** Plugin activation runs the reconciliation before registering the tools; it reads the durable delegation table plus native facts (`subagents.listDescendants`, `agents.get`, the optional test seam `liteSessionFacts` for run facts, `agentTeams.getTask`, and a `sessionPersistence.stat` existence fallback). Run ids/terminal run outputs are not exposed by the installed host, so without the seam recovery proves what it can and asks the Lead to verify the rest; live-host verification is T09/T10.

## Capability notices and degradation (T06)

A bounded snapshot is published through the host user API (`ctx.get('subagentLite').capabilities()` / `.notices()`) and included in `AgentControl status` (`capabilities`, `notices`). It names critical and optional capabilities and lists notices (`severity`, `capability`, `message`).

- **Critical** (all required for managed mode): `subagents` with a continuable spawn provider, the tool boundary (`register` + `guard` + `restrict`), and reliable storage (open succeeded). If any is missing at startup, managed mode is off: no `Agent`/`AgentControl`, no guard, no masks, and the native creation entry remains. The degraded user API still exposes the snapshot/notices (`mode: "degraded"`, `auto_stop_allowed: false`).
- **Runtime loss** of a critical capability (for example the spawn provider is removed) freezes accepted waiting work with `frozen.reason: "capability-lost"`, removes it from the FIFO, reports once to the Lead, rejects new delegations with `CAPABILITY_UNAVAILABLE`, and never falls back to unconstrained native execution. Restoring the capability does not auto-unfreeze: the Lead confirms with `resume`. Already-running executions keep their installed restrictions; loss of the tool boundary itself cannot be compensated and is reported.
- **Optional:** missing Teams disables task-bound delegations (ordinary ones still work); missing UI slots disable only the panel/settings enhancement; insufficient monitoring signals keep `auto_stop_allowed: false` (T07 must not enable auto-stop). Optional gaps never block ordinary delegation.

For tests, the fake host models the optional signals through `options.optionalCapabilities` (`uiSlots`, `monitoring`) and emits `subagent/provider-removed`/`provider-added` from `setProvider`.

## Teams task binding, claims and returns (T05)

- **Claim gate before business work.** A new task-bound execution is gated in the host adapter: after `startActivation` returns a live child, Lite calls the native `agentTeams.updateTask(childAgent, { taskId, expectedRevision, action: 'claim' })` with the child's own identity, then confirms the owner from the returned view (or a re-read after `TEAM_TASK_PERSISTENCE_UNCONFIRMED`). Business tools, `skill`, and board writes are denied (`TASK_CLAIM_PENDING`, then `TASK_CLAIM_FAILED`) until that confirmation. A claim failure never lets business work run: the delegation is recorded `failed` with `result.failureKind = 'task-claim-failed'` and the native code/diagnostic, the child gets an ancestor interrupt request, and the one report is the direct tool receipt or a single Lead notification for a queued start. There is no blind claim retry, no claim over a changed owner/revision, and no automatic new claim. A continuation of an already-claimed member does not claim again: its task ownership and revision are revalidated at dequeue and before every business/board-write call. If the claim write is persistence-unknown and the immediate follow-up re-read also fails, the claim is recorded `taskClaim.state = 'unverified'` with `uncertain: true`, business stays blocked, and the failure path runs the safe return reconciliation instead of retrying the claim: it re-reads the board, releases the task only if the failed child is provably its in-progress owner, and records `taskClaim.returnPending` when the board was still unverifiable so a later T07 `triggerTerminalFailure` call (with `runId`) can re-read and return it once readable.
- **Snapshot refresh.** After the claim succeeds the delegation's stored `task` snapshot (`revision`, `status`, `ownerId`, `ownerName`, `ready`, `blockedBy`) and `taskClaim` are updated from the claimed view, so a later continuation's dequeue revalidation compares against the member's real claimed revision instead of freezing on a false `task-changed`.
- **Authorized-task-only board authority.** A bound member (claim confirmed) sees `team_task_update` and may use it only with `task_id` equal to its authorized task and `action: "complete"`; that completes the native task, which unlocks downstream dependency waits without any Lead acceptance. All other targets/actions (`claim`, `release`, `edit`, `set_dependencies`, `reopen`, `delete`, `reassign`, and any other task id) are denied with `TASK_TOOL_DENIED` before the native writer is reached; unbound role-managed subagents still have `team_task_update` hidden. The check is enforced in both the asynchronous pre-execute hook and the monotonic guard, so a nearer registration cannot bypass it. `team_task_get` / `team_task_list` stay read-only collaboration.
- **Runtime task authorization.** Every business/skill call and board write of a task-bound member re-reads the native task: it must exist, be `in_progress`, and be owned by that member's session id. A returned (`pending`, unowned), reassigned, completed, deleted, or unverifiable task (Teams disabled, lookup failed) blocks the call (`TASK_AUTHORIZATION_LOST` / `TASK_AUTHORIZATION_UNVERIFIED`), records a `taskBlocks` entry and `task-work-blocked` evidence, and reports the blocked old work once per member/task/code. The member cannot reclaim the task or clear the native inbox; completing the authorized task ends business-tool authorization for that execution (do all business work before completing). `team_task_update` completion is collaboration authority, but it is still subject to latest role/trust/host-authorization revalidation at call time: a deleted, invalid or untrusted role denies the board write (`ROLE_TOOL_DENIED`) before the native writer, in both pre-execute and the monotonic guard.
- **Normal end.** A successful execution with tasks still `in_progress` owned by the member never auto-completes or auto-returns them: the one result notification (or foreground receipt) carries the `openTasks` reminder, and `accept`/`close` never touch the board. Each new execution start clears `openTasks`, and each normal end replaces it with the current board scan (including an empty list), so a previous execution's reminder never appears in a later result/status. Internal retries, a handoff/waiting-lead end, an aborted/requested stop, a foreground wait abort, and maintenance-style stops do not trigger return.
- **Terminal failure return.** For a confirmed terminal failure (`error`, `refusal`, `max-tokens`, `step-budget-exhausted`, or `watchdog-stop-confirmed`) Lite snapshots all tasks `in_progress` owned by the failed member's session id on the tree's board at the native end event (plus the Lite-bound task), then per item re-verifies: same tree, project (Lite grant project or the member's live session cwd), owner **session id** (not display name), task revision, no newer execution for the member, and write authority (live Lead/root or the still-live member). Only when all conditions are provable does it write `release` with the observed revision through the native CAS; a changed revision/owner/completed task, a rejected permission, or an unverifiable state is never force-written. Unknown write outcomes (`TEAM_TASK_PERSISTENCE_UNCONFIRMED`) re-read the task and report its real state. Nothing is rolled back, rerun, or cleared from any inbox.
- **Itemized report.** `taskReturns` items carry `taskId`, `revision`, `outcome` (`returned` / `reassigned` / `completed` / `conflict` / `unverified` / `skipped`), `reason`, `at`, and `evidence`, with optional `code`, observed fields, and `unconfirmed`. They are attached to the failed delegation, exposed through `AgentControl result`/`status` (`task_returns`, bounded to the last 20), and included in the single failure notice. Third-party members have no Lite delegation record: their itemized return report is delivered as one Lead notification (no record is invented).
- **Old-message wake.** A native message waking an old task-bound member without a Lite continuation is blocked: an existing execution session gets the runtime task check (returned/reassigned/completed task -> deny + report), and a disposed/recreated session gets a blocked-wake session with no business tools and a report. It never grants a new claim or task authority.
- **T07 seam.** `service.triggerTerminalFailure({ treeId?, memberSessionId, failureKind, stopReason?, runId?, executionId?, source? })` reconciles a Watchdog-confirmed stop after end evidence. `failureKind` must be a terminal kind (for example `watchdog-stop-confirmed`); `runId` or `executionId` is required so a newer execution can be ruled out (T07 passes `runId` when available). It returns `{ triggered, report }` (or `{ triggered: false, deduped: true }`), notifies the Lead with the itemized report, and dedupes repeated triggers for the same run/execution; a failed delegation with `taskClaim.returnPending` is retried once readable under a fresh retry token. Plain `aborted` ends are not terminal failure kinds and are ignored by the automatic path.

## Settings

Lite-owned settings are persisted in the `settings` table and exposed through the host-side `subagentLite` service (this is the seam T08's settings page will call; no model tool can change them):

```js
await ctx.get('subagentLite').getSettings()
await ctx.get('subagentLite').updateSettings({
  revision,                       // optional optimistic-concurrency guard
  max_unstarted_per_tree: 100,    // default 100
  capacity_wait_reminder_ms: 30 * 60 * 1000,
  dependency_wait_reminder_ms: 120 * 60 * 1000,
})
```

Updates validate every field, increment `revision`, persist before returning, and reject a stale `revision` with `SETTINGS_CONFLICT` (nothing changes). Both snake_case and camelCase field names are accepted. Reminder timers are re-armed immediately for existing waiting phases; a settings change is also a pump trigger.

## Role format

A role is one Markdown file in `<projectRoot>/.dsh/agents_lite/*.md` (project) or `~/.dsh/agents_lite/*.md` (user). The project root is the tree's working directory resolved through the host `workingDirectory` service; the user directory comes from the OS home. Tests inject the same read-only filesystem port through the host's `liteRoleFs` seam. One file defines one role; the file's base name must equal `name`. Only `.md` files are read.

```markdown
---
name: reviewer
description: Review a change and point out regressions with verification steps.
tools: [read, grep]
skills: [code-review]
preload_skills: [code-review]
model: provider/model
thinking: medium
max_steps: 12
---

Check the change against the task first; then inspect affected callers.
```

- `name` and `description` are required. `name` must equal the file base name and match `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`.
- The body may be empty and is appended to the host's instructions as role instructions. There is no `prompt:` field; the body never replaces host instructions.
- The accepted YAML subset is top-level `key: value`, quoted or plain scalars, inline lists `[a, b]`, and block lists (`tools:` followed by `- read`). Nested mappings and tabs are rejected. Unknown fields, including `prompt`, make the role invalid.
- `tools`: omitted or `all` inherits the host's allowed business tools; a list is a strict whitelist; `[]` forbids every business tool. Unknown tool names, and tools that carry management authority, reject the role.
- `skills`: omitted inherits the model-invocable host skill catalog; a list restricts callable skills; `[]` allows no skill. Every listed skill must exist and be model-invocable. `preload_skills` must be a subset of the allowed skills and is loaded at execution start as a plugin-authored context message — never a bypass of callable-skill permission.
- `model`: `provider/model` or a plain model id resolved against the current provider; `thinking`: a model reasoning effort id; `max_steps`: a positive integer model-step budget per execution.
- Communication and collaboration (`send_message`, `list_agents`, `wait_agent`, `team_task_list`, `team_task_get`) and the T03 handoff path stay available regardless of the business whitelist, but never grant management authority. Management tools (`Agent`, `AgentControl`'s management actions, `interrupt_agent`, `team_task_create`, `team_task_update`, native creation) are never available to a role-managed subagent, except that a member bound to a Teams task gets `team_task_update` once its claim is confirmed and may only apply `complete` to that authorized task.

Invalid or conflicting files are diagnosed individually: they appear in `roles` as unavailable with a reason and never crash discovery. Any file named `general-purpose` is diagnosed and ignored; the built-in can never be replaced.

### Discovery, precedence, and diagnostics

- Only `general-purpose` is built in; it is always available and has no body, no tool restriction, no skill restriction, and no step budget.
- A project role with the same name as a user role fully replaces it only while trusted. Fields are never merged. While the project definition is untrusted, stale, or invalid, the user role remains effective when present; otherwise the name is unavailable pending user trust. The project entry is still listed as an unavailable diagnostic.
- Every invalid file is listed with `available: false` and a `reason`; invalid definitions never override `general-purpose` or a valid user role.

### Trust and canonicalization

Trust is bound to the project root, the role name, and the exact authorization scope the user saw. A project role is effective only when a stored approval matches the current **authorization fingerprint**:

```
fingerprint = SHA-256(canonical JSON of {
  scope: {
    tools:   { mode: "inherit" | "list", names: sorted unique business tool names },
    skills:  { mode: "inherit" | "list", names: sorted unique names },
    preload: sorted unique skill names,
    model:   raw model string or null,
    thinking: raw thinking effort or null,
    maxSteps: integer or null,
    skillSources: { name: source } for explicitly listed skills only
  },
  body: SHA-256(normalized body)
})
```

- The **body** is normalized before hashing: CRLF/CR become LF, trailing whitespace on a line is removed, blank lines are dropped, and the result is trimmed. Formatting-only body changes keep the fingerprint.
- `description` and field ordering are excluded; display-only and formatting changes do not re-ask.
- Lists are sorted and de-duplicated in the scope, so reordering is not a change.
- **Narrowing** — a tool list subset, a skill list subset, a preload subset, or a lower/new step budget — keeps the prior approval. **Sensitive changes** — first use, any tool/skill/preload expansion, a model or thinking change, a skill-source change (for explicitly listed skills), or a substantive body change — mark the project role `stale` and require fresh user approval.
- The model provider is part of `model`; any model change is treated as sensitive. Role files are never re-trusted silently.

Only a host-side user action can approve trust:

```js
// host UI route (T08) — never exposed as a model tool
await ctx.get('subagentLite').approveRoleTrust({
  roleName: 'reviewer',
  fingerprint,              // the fingerprint shown by AgentControl roles
  projectRoot,              // optional; defaults to the tree/project route
  approvedBy: 'user',
})
await ctx.get('subagentLite').revokeRoleTrust({ roleName: 'reviewer', projectRoot })
```

The action rejects any `approvedBy` other than `'user'` with `USER_ONLY`, and it rejects a fingerprint that does not match the current definition with `TRUST_STALE` (the user must reload and review the new definition). The model-facing `AgentControl` has no trust action.

Trust approvals are persisted in the Lite-owned `trust` table keyed by `SHA-256(projectRoot, roleName)`; revoking writes a revoked record and the project role becomes untrusted again.

### Runtime enforcement

- At acceptance, at the actual start boundary, before a continuation (the T03 resume hook), and before every restricted business-tool or skill call, Lite re-reads the latest role definition, re-evaluates trust and host authorization, and intersects the result with the grant captured at execution start. An invalid, deleted, or untrusted latest definition denies; a running execution never auto-widens when a file changes.
- Enforcement attaches on `agent/created`: `agent.ctx.tools.restrict({ deny })` hides forbidden business tools and management tools from the model, a monotonic global guard re-checks the session at call time, and a global `tools/pre-execute` listener performs the asynchronous latest-definition recheck. All agent-scoped restrictions/listeners are released on agent disposal and on plugin unload.
- Role-managed subagents see `send_message`, `list_agents`, `wait_agent`, `team_task_list`, `team_task_get`, and `AgentControl` (for the T03 handoff path). A task-bound member additionally sees `team_task_update` only while its claim is confirmed, and the guard/pre-execute policy limits it to `complete` on its authorized task. Management actions on `AgentControl` remain Lead-only in the service.
- The host's model-facing **skill catalog still lists the host's skills**; role limits are enforced on the `skill` tool call itself and on preloads. A user's explicit `/name` skill invocation is host-native and is not filtered by this build. This visibility limitation is bounded by call-time denial, not by hiding catalog text.

### Model resolution order

For each execution:

1. Lead single-run `model`/`thinking` override;
2. role `model`/`thinking` default;
3. inherited parent/DSH default route.

An explicit model at any layer without `thinking` uses that model's default effort (the host's child-option merging clears the inherited effort when the route changes). A Lead model override does not carry the role or parent thinking. A thinking-only override keeps the effective model (role model or parent route) and validates the effort against it. Plain model ids resolve against the effective current provider. Validation uses the host `subagentModelSelection` allowlist when that service exists (when disabled, an explicit route must match the parent route), `ctx.llm.isModelInCatalog` when available, and `ctx.llm.resolveCallConfig`; failures reject with `MODEL_NOT_ALLOWED`, `MODEL_NOT_FOUND`, `THINKING_NOT_SUPPORTED`, `INVALID_MODEL_FORMAT`, or `MODEL_UNAVAILABLE` and create nothing.

### Step budget

`max_steps` counts model steps of that execution only. The host adapter counts each child `step/start` session event for the execution; tool concurrency and in-step model retries do not add steps, and parallel calls inside one step count once. Completing the last allowed step successfully is success. When the next step is needed at the cap, the `agent/pre-step` listener rejects it and the settled failure is recorded with stop reason `step-budget-exhausted` (distinguished from the model's `max-tokens` output limit). The role's step budget is fixed for the execution at start; changing the file does not widen a running execution.

## Managed mode and capabilities

While managed mode is active, Lite denies the native `subagent` and `subagent_fork` tools for every agent (a per-agent tool restriction plus a monotonic global guard). The Lead's only creation entry is `Agent`; subagents cannot delegate recursively or query another tree. Native messaging, member listing, waiting, and team task reads (`team_task_list`, `team_task_get`) remain available. Role-managed subagents also have management tools hidden (`Agent`, `interrupt_agent`, `team_task_create`, `team_task_update`); `team_task_update` becomes visible to a task-bound member only after its claim is confirmed and remains limited to `complete` on its authorized task.

Managed mode requires all of the following; if any is missing, the plugin registers no tools and installs no guard or restriction:

- the host tools service with `register`, `guard`, and `restrict`;
- the host subagents service with a continuable `spawn` provider;
- a reliable storage domain whose `open` succeeds.

Losing the provider later rejects new delegations with `CAPABILITY_UNAVAILABLE`; already accepted work is never silently handed to the unconstrained native path. A missing continuable `fork` provider rejects `inherit_context` with `FORK_UNAVAILABLE`; a provider that cannot apply a requested model override rejects with `MODEL_OVERRIDE_UNAVAILABLE`; neither is converted into Spawn.

## Storage

Lite owns the per-record storage domain `subagent_lite` (version 3, compatible with version 1 and 2 records) with tables `delegations`, `trees`, `trust`, and `settings`. The host's unit-name rule only allows lower-case letters, digits, and underscores, so the human name "subagent-lite" is spelled `subagent_lite` in storage. One delegation is one record keyed by `<treeId>__<delegationId>`; each tree has a small singleton record for its counter and its ready FIFO (`queue` entries carry the delegation id, kind `new`/`resume`, ready time, and resume request id); each trust approval is one `trust` record keyed by a hash of project root and role name; the Lite settings singleton lives under key `lite`.

Records carry `schemaVersion` and the full identity model (role/trust, role scope and fingerprint snapshot, project root, lifetime, task references plus the native task snapshot, member/execution/child-session ids, delivery and notification states, result versions and summary/diagnostic refs, wait and freeze metadata, evidence, transitions with reason + time + caller scope, retention baseline, task claim/return details). T05 adds optional `taskClaim` (state, native code/detail, revision/owner, persistence confirmation), `taskReturns` (bounded itemized reconciliation results), `openTasks` (normal-end reminder snapshot) and `taskBlocks` (blocked old-work reports), plus `result.failureKind`; older records remain valid because each field is optional. Only work text that cannot be reconstructed is kept as a pending payload: a queued new prompt or a queued resume message is cleared once the host accepts it, on cancellation, or on a terminal failure. Role instruction bodies are not stored in delegation records; the latest role file is re-read at each boundary. Native transcripts are never copied; only bounded, sanitized summaries and references are stored.

The acceptance write is the commit point: a known write failure rejects with no host creation; an unknown outcome leaves the delegation in `needs-verification`, dispatches nothing, and asks the Lead to verify before retrying.

T06 adds optional fields: `execution.reservedChildId`, `execution.intentAt`, `execution.priorRunId`, `execution.adopted`; `delivery.code`/`delivery.detail`/`delivery.intentAt`; `taskClaim.delivery`; and the restart `recovery` block (`category`, `state`, `requires`, `at`, `evidence[]`, `verify`, `confirmedAt`, `confirmedBy`, `disposition`, `detail`). Older records remain valid because every field is optional.

## Host-side actions

No user-facing settings page exists in this build. The `subagentLite` host service exposes the user-only actions (`approveRoleTrust`, `revokeRoleTrust`, `roles`) and the Lite settings getter/setter (`getSettings`, `updateSettings`) as the seams T08's settings page will call; the model has no path to them. Retention, Watchdog, auto-stop, and cleanup settings are added by later tickets (T07, T08).

## Limitations

- Background results are delivered through the Lead's `followup` inbox once per settled execution; foreground waits return the same result in the tool call and do not notify again. If a foreground wait is interrupted by the caller, Lite only requests a stop of that exact execution (state `stopping`, host interrupt, capacity and ownership retained) and stops no other member or background work; the real outcome is delivered once as a background notification when end evidence arrives. A caller abort racing the result write still delivers the result exactly once.
- Teams task facts are read from the native board at submission, dequeue, claim time and every business/board-write call of a task-bound member; task-bound requests are rejected/frozen without Teams. Lite claims the bound task itself after the child exists and confirms ownership before business tools work. Completing the authorized task ends business-tool authorization for that execution, so the member must finish all business work before calling `team_task_update` with `complete`.
- **Return scope and third-party reports.** Terminal-failure reconciliation covers Lite-managed members and third-party members observed through native `subagent/start`/`subagent/end`. A third-party member has no Lite delegation record, so its itemized return report is delivered as a Lead notification only (not stored on a delegation, and not exposed through `AgentControl`). Tree resolution uses the live member, its live parent, or a Lite record; when neither the member nor the Lead/root is live, or the member project cannot be verified, no board write is attempted and the item is reported skipped/unverified. A member that starts a newer execution before reconciliation has its old tasks skipped.
- **Task refresh timing.** The claim uses the revision read immediately before the native `claim` CAS; a task edited between dequeue revalidation and that read fails with `TEAM_TASK_STALE_REVISION` rather than claiming the newer definition. A task changed after the claim is detected by the member's next business/board-write gate (blocked and reported).
- **Watchdog seam.** T07 owns Watchdog alerts, stop escalation and retention. T05 exposes `service.triggerTerminalFailure(...)` for a Watchdog-confirmed stop; without `runId` or `executionId` the seam refuses (a newer execution could not be ruled out), and an `aborted` end by itself never returns tasks.
- **Third-party project proof (T09 live-host risk).** Without a Lite delegation record, the same-project condition for a third-party member relies on a live member profile (`agents.get(member).session.header.cwd`). If the real host disposes the child before `subagent/end`, or exposes no session cwd, reconciliation reports the item skipped/unverified rather than writing. Verify live-host event ordering and profile availability in T09; T06 may add durable reconstruction.
- **Claim-unknown retry.** The immediate recovery after an unknown claim write runs the safe return path once. If the board is still unreadable, `taskClaim.returnPending` stays true and a later T07 `triggerTerminalFailure` call (with `runId`) retries under a fresh token when the native state is readable. A restart does not retry it automatically: the failed delegation is terminal with `taskClaim.state: "unverified"` and recovery restores it as-is.
- **Bounded reporting state.** In-memory bookkeeping is capped: `knownTaskMembers` keeps the newest 500 task-bound members, `reconciledTokens` 600, `blockedWorkReports` 300, `endSnapshots` 200, and `memberRunStarts` 500 (oldest evicted). Eviction only affects very old blocked-wake/duplicate-trigger protection; durable delegation facts and `taskReturns`/`taskBlocks` remain on records.
- **Restart recovery relies on native facts that the installed host exposes only partially.** `listDescendants`, `agents.get`, the task board and `sessionPersistence.stat` are used; run ids and terminal run output come from the fake host's `liteSessionFacts` seam and are not available from the host's public API. Without run facts, a possibly-executed record is item-verified by the Lead instead of auto-restored. Live-host verification is T09/T10.
- **Live-member adoption after a plugin-only restart does not reinstall a per-agent role session for the already-live child**; the old plugin's per-agent restrictions are released on unload (T02). A real process restart also disposes live agents, so a host-restored child normally re-enters through `agent/created`; the plugin-only reload case is left to T09's unload/upgrade verification. Waiting work is never handed to an unconstrained path: it stays frozen until the Lead confirms.
- **Cold resume host boundary.** The installed `dsh-subagent` 0.4.0-rc.2 treats `startActivation({childId})` as *reserved-id creation* (`DUPLICATE_CHILD` when the session already exists) and resumes cold children through `sendMessage`/`restoreTarget`. The host adapter now uses `sendMessage` for cold resume and correlates the new execution through `subagent/start` (run + child session) and `subagent/end`; a late old end can never settle a newer execution. The fake host models the real `sendMessage` semantics (capacity rejection, inbox acceptance, start/end events). Live-host verification remains T09/T10.
- The skill catalog still lists all host skills to the model; role limits are enforced on skill invocation and preloads (see Runtime enforcement). User `/name` invocation is host-native and not filtered.
- Preload skills are injected with `agent.inject` at child creation; this is a plugin-authored context message, not a native preload API. Real-host delivery timing is unverified until T09/T10.
- `Agent` role/model/thinking and trust behavior is verified against the fake host only; live DSH host verification remains T09/T10.
- `needs-verification` is the durable state for unknown write outcomes; the recovery workflow is T06.

## Tests

`npm test` runs the Node 24 built-in test runner over `tests/*.test.js`. The suites drive the public tools registered through `apply(fakeCtx)` against a shared fake host (`tests/fake-host.js`) with controllable activations and settlement, interrupt acknowledgement separate from end evidence, `sendMessage` cold resume (capacity rejection, inbox acceptance, start/end events), turn conclusion, capacity per tree, storage failure injection and an in-flight write hold, per-agent tool restrictions and guards, role files, skills, a model catalog, session step events, root follow-ups, a controllable manual clock/scheduler, a fake native Teams board (per-tree boards, dependency readiness, claims/releases/edits/completes/reassigns with CAS errors, persistence-unknown write rules, update/list hooks, task change events, native `team_task_update`/`team_task_get` tools), and a fork history boundary. Suites cover role discovery/trust/enforcement (T02), foreground waits, handoff/resume, cancel/stop races and end evidence, accept/close versioning, native start/end correlation (T03), per-tree FIFO/queueing, dependency waits, reminders/settings, freeze/unfreeze, queued Fork boundaries, foreground conversion and abort→stop, settlement/abort race, monotonic resume request ids, queue-write retry, Fork-origin cold resume, and failure notification (T04), T05 task binding/claim gating (claim success/conflict/persistence-unknown, claim write unknown with a failed follow-up read and pending-return retry, snapshot refresh, continuation revalidation), authorized-task-only board policy (including role/trust invalidation denying board completion), normal-end reminders and stale-openTasks replacement across executions, terminal-failure partial returns, third-party reconciliation, concurrent reassign/edit conflicts, persistence-unknown releases, late terminals, old-message/cold wake blocking, the T07 seam and stopReasons, and T06 delivery uncertainty and restart recovery (`tests/t06-recovery.test.js`, `t06-faults.test.js`, `t06-delivery.test.js`, `t06-capability.test.js`): four delivery states across prompts/messages/claims/notifications, reserved-child creation and restart classification (batch-confirmed unstarted, item-verified possibly-executed, restored terminal results/task returns/acceptance/retention), host-recovered live run adoption and finished-run restoration, interrupted creation/message/claim/result-write windows, frozen and cleared-payload handling, and capability snapshots with critical runtime loss and optional notices.

The fake host models durable per-record storage across close/reopen, a descendant catalog (`listDescendants`), per-child native run facts (`liteSessionFacts`: active/last run, stop reason, output text), restart holds (`holdNextStartResult`, `holdNextSend`, `holdNextSendResult`), a controllable notification failure (`failNextNotification`), skip-N write failures, and provider add/remove events. `restart(host)` in `tests/support.js` unloads and re-applies the plugin over the same store and native state. The T04 re-enable timer test now observes durable storage and recovery gating and still passes.
