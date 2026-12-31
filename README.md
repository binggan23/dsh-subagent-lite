# dsh-subagent-lite

A managed delegation layer for DeepSeek Harness (DSH) subagents. It adds two model tools, `Agent` and `AgentControl`, on top of DSH's native agent tree, child sessions, subagent capacity, and storage domain. DSH keeps owning sessions, execution, model authorization, messaging, and (later) the Teams board; Lite owns delegation records, role validation, scheduling, result delivery, and acceptance.

## Status

This package is under active implementation. The current build (T01) provides the foundation:

- one managed creation entry, `Agent`, for background delegations with the built-in `general-purpose` role;
- `AgentControl` actions `roles`, `status`, and `result` with bounded output;
- persistent delegation records written before any host creation;
- exactly one sanitized Lead notification per settled background result;
- managed-mode hiding of the native `subagent` / `subagent_fork` tools while native `send_message`, `list_agents`, `wait_agent`, and `team_task_*` stay available.

Not in this build yet: project/user role files and trust (T02), foreground waits, `handoff`, `resume`, `cancel`, `stop`, `accept`, `close` (T03), dependency/capacity queues and Fork (T04), Teams claiming and return (T05), restart reconciliation and capability notices (T06), Watchdog and retention (T07), the sidebar panel and settings page (T08), compatibility gating and uninstall behavior (T09). Those AgentControl actions fail with a clear "not available in this build" error and change nothing.

## Install

The package is a DSH bundle: `package.json` declares `dsh.bundle.patch`, and `cordis.patch.yml` inserts one plugin row (`id: subagent-lite`, `name: dsh-subagent-lite`). Install it into a DSH profile as a local bundle and enable the `subagent-lite` row. Do not copy files into the DSH installation. No runtime npm dependencies or build step are required; the plugin runs from plain ESM `.js` files on Node 24.

The plugin row has no configuration yet. It activates only when the host provides all critical capabilities; otherwise it registers nothing and leaves the native creation tools untouched.

## Tools

### `Agent` (Lead only)

Creates one new delegation in the caller's agent tree. Required: `role`, `lifetime`, and at least one work goal (`task` and/or `task_id`). Optional: `name`, `inherit_context`, `run_in_background`, `model`, `thinking`.

The call persists the delegation before asking the host to start anything, then returns a stable tree-local delegation id (`d-1`, `d-2`, ...), the accepted state, and — only once the host actually created them — the member name, child session id, and Lite execution id. Validation failures, unknown roles, and illegal member names return an actionable error and create nothing, queue nothing, and change no ownership.

Defaults in this build: background Spawn. Foreground (`run_in_background: false`), Fork (`inherit_context: true`), and per-delegation `model`/`thinking` overrides are rejected with an explicit "not available in this build" error instead of being silently ignored.

### `AgentControl` (Lead only)

- `roles`: bounded role name, description, source, and availability. Role instructions are never returned.
- `status`: one delegation (with `delegation_id`) or a bounded list of the newest 20 in this tree. Shows the real state, the next actor, and only identifiers that actually exist. A delegation waiting for creation never shows a member name or child session.
- `result`: distinguishes `unfinished`, `unknown` (needs verification), `unavailable`, and `final` outcomes, with a sanitized, bounded summary or failure diagnostic and the identifiers needed to investigate.

The remaining defined actions (`cancel`, `stop`, `resume`, `handoff`, `accept`, `close`) report `ACTION_NOT_SUPPORTED` in this build.

## Managed mode and capabilities

While managed mode is active, Lite denies the native `subagent` and `subagent_fork` tools for every agent (a per-agent tool restriction plus a monotonic global guard). The Lead's only creation entry is `Agent`; subagents cannot delegate recursively or query another tree. Native messaging, member listing, waiting, and team task tools are untouched.

Managed mode requires all of the following; if any is missing, the plugin registers no tools and installs no guard or restriction:

- the host tools service with `register`, `guard`, and `restrict`;
- the host subagents service with a continuable `spawn` provider;
- a reliable storage domain whose `open` succeeds.

Losing the provider later rejects new delegations with `CAPABILITY_UNAVAILABLE`; already accepted work is never silently handed to the unconstrained native path.

## Storage

Lite owns the per-record storage domain `subagent_lite` (version 1) with tables `delegations` and `trees`. The host's unit-name rule only allows lower-case letters, digits, and underscores, so the human name "subagent-lite" is spelled `subagent_lite` in storage. One delegation is one record keyed by `<treeId>__<delegationId>`; each tree has a small singleton record for its counter and (later) ready queue.

Records carry `schemaVersion` and the full identity model (role/trust, lifetime, task references, member/execution/child-session ids, delivery and notification states, result versions and summary/diagnostic refs, evidence, transitions with reason + time + caller scope, retention baseline). Only the work description that cannot be reconstructed is kept as a pending payload, and it is cleared once the host accepts the initial prompt. Native transcripts are never copied; only bounded, sanitized summaries and references are stored.

The acceptance write is the commit point: a known write failure rejects with no host creation; an unknown outcome leaves the delegation in `needs-verification`, dispatches nothing, and asks the Lead to verify before retrying.

## Role format (planned for T02)

Project and user roles will be Markdown files under `.dsh/agents_lite/` with YAML frontmatter (`name`, `description` required; optional `tools`, `skills`, `preload_skills`, `model`, `thinking`, `max_steps`). The file's base name must equal `name`, and its body is appended to the host instructions. Only `general-purpose` is built in and cannot be replaced by a file. Until T02 lands, `general-purpose` is the only resolvable role.

## Settings

No user-facing settings exist in this build. Queue limits, reminders, retention, Watchdog, auto-stop, trust management, and cleanup are added by later tickets (T02, T04, T07, T08).

## Limitations

- Background delivery only; results are delivered through the Lead's `followup` inbox once per settled execution. No foreground waiting yet.
- No Teams task validation or claiming yet: `task_id` is recorded as a reference and passed to the child in the prompt, but the task is not verified against the board.
- No restart reconciliation yet: a process that stops after the `starting` record or after a result write is reconciled by T06/T09.
- Role instructions, tool/skill restrictions, and trust are not enforced yet (T02).
- `needs-verification` is the durable state for unknown write outcomes; the recovery workflow is T06.

## Tests

`npm test` runs the Node 24 built-in test runner over `tests/*.test.js`. The suites drive the public tools registered through `apply(fakeCtx)` against a shared fake host (`tests/fake-host.js`) with controllable activations, capacity, storage failure injection, per-agent tool restrictions and guards, and root follow-ups.
