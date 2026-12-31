# dsh-subagent-lite

A managed delegation layer for DeepSeek Harness (DSH) subagents. It adds two model tools, `Agent` and `AgentControl`, on top of DSH's native agent tree, child sessions, subagent capacity, and storage domain. DSH keeps owning sessions, execution, model authorization, messaging, and (later) the Teams board; Lite owns delegation records, role discovery and trust, runtime role enforcement, result delivery, and acceptance.

## Status

This package is under active implementation. The current build (T01 + T02 + T03) provides:

- one managed creation entry, `Agent`, for background delegations and immediate foreground waits, with built-in `general-purpose` and Markdown-defined project/user roles;
- project/user role discovery under `.dsh/agents_lite/`, per-role diagnostics, built-in protection, whole-definition project precedence, and user-approved project role trust;
- runtime role enforcement: business-tool whitelists, skill allowlists, preload skills, single-run model/thinking overrides, and per-execution `max_steps`, attached on `agent/created` and re-checked at every restricted tool call;
- Spawn and native Fork creation (`inherit_context: true`) with the same role enforcement, and explicit rejection when a real Fork cannot be provided;
- `AgentControl` actions `roles`, `status`, `result`, `cancel`, `stop`, `resume`, `handoff`, `accept`, and `close`, with bounded output, caller scope, and explicit version/execution matching;
- persistent delegation records written before any host creation, and exactly one sanitized Lead notification per settled background result;
- managed-mode hiding of the native `subagent` / `subagent_fork` tools while native `send_message`, `list_agents`, `wait_agent`, `team_task_list`, and the T03 handoff path stay available; management authority (`Agent`, `interrupt_agent`, `team_task_create`, `team_task_update`) is hidden from role-managed subagents.

Not in this build yet: dependency/capacity queues and queued Fork history boundaries (T04), Teams claiming and return (T05), restart reconciliation and capability notices (T06), Watchdog and retention (T07), the sidebar panel and settings page (T08), compatibility gating and uninstall behavior (T09).

## Install

The package is a DSH bundle: `package.json` declares `dsh.bundle.patch`, and `cordis.patch.yml` inserts one plugin row (`id: subagent-lite`, `name: dsh-subagent-lite`). Install it into a DSH profile as a local bundle and enable the `subagent-lite` row. Do not copy files into the DSH installation. No runtime npm dependencies or build step are required; the plugin runs from plain ESM `.js` files on Node 24.

The plugin row has no configuration yet. It activates only when the host provides all critical capabilities; otherwise it registers nothing and leaves the native creation tools untouched.

## Tools

### `Agent` (Lead only)

Creates one new delegation in the caller's agent tree. Required: `role`, `lifetime`, and at least one work goal (`task` and/or `task_id`). Optional: `name`, `inherit_context`, `run_in_background`, `model`, `thinking`.

The call validates the role, trust, model authorization, capabilities and arguments before persisting anything, persists the delegation, re-checks the latest role at the actual start boundary, and then asks the host to create the child. It returns a stable tree-local delegation id (`d-1`, `d-2`, ...), the accepted state, and — only once the host actually created them — the member name, child session id, and Lite execution id. Validation failures, unknown roles, untrusted/invalid roles, unauthorized models, and illegal member names return an actionable error and create nothing, queue nothing, and change no ownership. An explicitly chosen role is never replaced with `general-purpose`.

Defaults in this build: background Spawn. With `run_in_background: false` the call waits synchronously when the delegation can start immediately and returns the final result or a handoff question as the **one** terminal delivery (no duplicate background notice). If it cannot start immediately, the call returns a structured `CAPACITY_UNAVAILABLE` or `DEPENDENCY_UNAVAILABLE` error with no record and no child; it never hangs and is never silently converted to background. Foreground delegation with a `task_id` is rejected until T04/T05 evaluate dependencies.

- `inherit_context: true` starts a real native Fork (provider `fork`) with the same role enforcement. If the host has no genuine Fork provider (continuable, inheriting the parent context) or the provider cannot apply the requested role model override, the combination is rejected explicitly and never changed into Spawn.
- `model` and `thinking` are single-run overrides. `model` is `provider/model` or a plain model id resolved against the current provider (the role provider when the role names one, otherwise the inherited provider). An explicit model without `thinking` uses that model's default effort and never inherits the parent effort. The override is validated against the host subagent model allowlist (when that setting service exists), the host model catalog, and `ctx.llm.resolveCallConfig`, and is never persisted as a default or applied to later runs.
- When the Lead does not override, role-level `model`/`thinking` defaults are carried for this execution.

### `AgentControl` (Lead only, except `handoff` for a subagent's own work)

- `roles`: bounded role name, description, source, availability, trust state (`builtin`, `not-required`, `untrusted`, `trusted`, `stale`, `invalid`), `effective`, and — for roles with a valid definition — the authorization fingerprint the user approves. Role instructions are never returned. Usable dedicated roles are listed before `general-purpose`.
- `status`: one delegation (with `delegation_id`) or a bounded list of the newest 20 in this tree. Shows the real state, the next actor, and only identifiers that actually exist. A delegation waiting for creation never shows a member name or child session.
- `result`: distinguishes `unfinished`, `unknown` (needs verification), `unavailable`, and `final` outcomes, with a sanitized, bounded summary or failure diagnostic and the identifiers needed to investigate.

- `cancel`: revokes only a request that has not been dispatched. A cancel that races a start returns the real state (`starting`/`running`) as `not-cancelled` and never becomes a stop. Cancelling a not-started delegation leaves no child session and no queue entry (its delegation record closes with a cancelled marker).
- `stop`: targets one active execution by `execution_id`. A successful host interrupt only enters `stopping`; capacity and ownership stay with the execution until the host confirms it ended, then it settles by the real outcome (`completed` = success, `aborted`/`error`/`refusal`/`max-tokens` = failure). A stale execution id never affects a newer execution or another member.
- `handoff` (subagent only): the calling subagent may hand back only its own current work. It records the pending question, ends that execution through the host turn conclusion, moves to `waiting-lead`, keeps the delegation, child session and task ownership, and releases the slot only when the host confirms the end. It is not success/acceptance and starts no retention.
- `resume` (Lead only): continues the same delegation and child session as a new execution after a handoff reply (`message`) or a cold resume. It re-reads the latest role/trust/host authorization/model through the T02 continuation seam, resets the per-execution step budget, and records a new execution id while preserving the delegation id and child session. Concurrent resumes are serialized per delegation; at capacity the request is queued (`waiting-capacity`) for T04's ready queue instead of failing.
- `accept` (Lead only): accepts the latest successful result only when `result_version` matches; a stale version, a failure result, an active execution, or another tree is rejected. Repeating the same acceptance is idempotent and writes nothing.
- `close` (Lead only): closes a temporary delegation whose final outcome is failure/refusal/output-limit/step-budget-exhausted with no successful result. It preserves the real failure, diagnostic and native failed session reference, never rewrites the outcome as success, and does not complete or return Teams tasks. Persistent, running, successful, stale and cross-tree closes are rejected.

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
- Communication and collaboration (`send_message`, `list_agents`, `wait_agent`, `team_task_list`) and the T03 handoff path stay available regardless of the business whitelist, but never grant management authority. Management tools (`Agent`, `AgentControl`'s management actions, `interrupt_agent`, `team_task_create`, `team_task_update`, native creation) are never available to a role-managed subagent.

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
- Role-managed subagents see `send_message`, `list_agents`, `wait_agent`, `team_task_list`, and `AgentControl` (for the T03 handoff path). Management actions on `AgentControl` remain Lead-only in the service.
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

While managed mode is active, Lite denies the native `subagent` and `subagent_fork` tools for every agent (a per-agent tool restriction plus a monotonic global guard). The Lead's only creation entry is `Agent`; subagents cannot delegate recursively or query another tree. Native messaging, member listing, waiting, and team task list remain available. Role-managed subagents also have management tools hidden (`Agent`, `interrupt_agent`, `team_task_create`, `team_task_update`).

Managed mode requires all of the following; if any is missing, the plugin registers no tools and installs no guard or restriction:

- the host tools service with `register`, `guard`, and `restrict`;
- the host subagents service with a continuable `spawn` provider;
- a reliable storage domain whose `open` succeeds.

Losing the provider later rejects new delegations with `CAPABILITY_UNAVAILABLE`; already accepted work is never silently handed to the unconstrained native path. A missing continuable `fork` provider rejects `inherit_context` with `FORK_UNAVAILABLE`; a provider that cannot apply a requested model override rejects with `MODEL_OVERRIDE_UNAVAILABLE`; neither is converted into Spawn.

## Storage

Lite owns the per-record storage domain `subagent_lite` (version 2, compatible with version 1 records) with tables `delegations`, `trees`, and `trust`. The host's unit-name rule only allows lower-case letters, digits, and underscores, so the human name "subagent-lite" is spelled `subagent_lite` in storage. One delegation is one record keyed by `<treeId>__<delegationId>`; each tree has a small singleton record for its counter and (later) ready queue; each trust approval is one `trust` record keyed by a hash of project root and role name.

Records carry `schemaVersion` and the full identity model (role/trust, role scope and fingerprint snapshot, project root, lifetime, task references, member/execution/child-session ids, delivery and notification states, result versions and summary/diagnostic refs, evidence, transitions with reason + time + caller scope, retention baseline). Only the work description that cannot be reconstructed is kept as a pending payload, and it is cleared once the host accepts the initial prompt. Role instruction bodies are not stored in delegation records; the latest role file is re-read at each boundary. Native transcripts are never copied; only bounded, sanitized summaries and references are stored.

The acceptance write is the commit point: a known write failure rejects with no host creation; an unknown outcome leaves the delegation in `needs-verification`, dispatches nothing, and asks the Lead to verify before retrying.

## Settings

No user-facing settings page exists in this build. The host-side trust actions above are the seam T08's settings page will call. Queue limits, reminders, retention, Watchdog, auto-stop, and cleanup are added by later tickets (T04, T07, T08).

## Limitations

- Background results are delivered through the Lead's `followup` inbox once per settled execution; foreground waits return the same result in the tool call and do not notify again.
- No Teams task validation or claiming yet: `task_id` is recorded as a reference and passed to the child in the prompt, but the task is not verified against the board.
- No restart reconciliation yet: a process that stops after the `starting` record or after a result write is reconciled by T06/T09. Cold resume is wired to the continuation hooks (`planContinuation` + `prepareContinuation`); restart-time reconciliation and native session restoration across processes remain T06.
- **Cold resume host boundary.** The ticket contract says resume uses `startActivation` with `childId` for a cold resume; the installed `dsh-subagent` 0.4.0-rc.2 source treats `startActivation({childId})` as *reserved-id creation* (`DUPLICATE_CHILD` when the session already exists) and resumes cold children through `sendMessage`/`restoreTarget`. The fake host models the ticket contract. Real-host cold resume must be verified in T09/T10; `src/host/plugin.js` is the single place to adapt it.
- The skill catalog still lists all host skills to the model; role limits are enforced on skill invocation and preloads (see Runtime enforcement). User `/name` invocation is host-native and not filtered.
- Preload skills are injected with `agent.inject` at child creation; this is a plugin-authored context message, not a native preload API. Real-host delivery timing is unverified until T09/T10.
- `Agent` role/model/thinking and trust behavior is verified against the fake host only; live DSH host verification remains T09/T10.
- `needs-verification` is the durable state for unknown write outcomes; the recovery workflow is T06.

## Tests

`npm test` runs the Node 24 built-in test runner over `tests/*.test.js`. The suites drive the public tools registered through `apply(fakeCtx)` against a shared fake host (`tests/fake-host.js`) with controllable activations and settlement, interrupt acknowledgement separate from end evidence, cold-resume by child id, turn conclusion, capacity, storage failure injection, per-agent tool restrictions and guards, role files, skills, a model catalog, session step events, and root follow-ups. Suites cover role discovery/trust/enforcement (T02), foreground waits, handoff/resume, cancel/stop races and end evidence, accept/close versioning, and native start/end correlation (T03).
