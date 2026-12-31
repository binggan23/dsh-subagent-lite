# dsh-subagent-lite — implementation notes

Authority: `docs/spec.md` > tickets > design docs/ADRs > `.notes/implementation-conventions.md`. This file records the non-obvious seams of the current build so later tickets extend one state model.

## Module map

```
index.js                 re-exports apply/inject from src/host/plugin.js
src/core/                pure rules; no node:* imports, no DSH imports
  errors.js              LiteError { code, message }, describeError/errorCodeOf
  model.js               statuses, record builders, hand-written validators,
                         storage spec, keys, transitions, next-actor guidance
  roles.js               built-in general-purpose, discovery, precedence, trust
  role-file.js           YAML frontmatter subset, role fields, scope/fingerprints
  authority.js           collaboration/management names, permission intersection
  skills.js              skill allowlist helpers and preload message rendering
  validation.js          Agent/AgentControl argument validation
  prompt.js              prompt text assembly (role instructions + task)
  service.js             createLiteService: accept, settle, notify, views
src/shared/text.js       sanitize/bound text, credential redaction, block text extraction
src/host/
  plugin.js              apply(): capability detection, tool/guard/mask registration
  tools.js               Agent / AgentControl plain ToolDefinition objects
  storage.js             storageDomain adapter + store port
  roles-fs.js            read-only role directory port (project/user Markdown)
  model.js               single-run model/thinking resolution + host authorization
  enforcement.js         per-agent role sessions: restrict/guard/pre-step, budget
tests/fake-host.js       shared fake DSH host (tools, restrictions, guards, subagents,
                         storage failure injection, agents/events, root follow-ups)
```

The core talks to the host only through ports injected into `createLiteService`:

- `clock.now()` — all timestamps;
- `store.{read,list,write,remove,isUnknownOutcome}` — table names come from `TABLES`;
- `roles.{list,get,getForSource,approve,revoke}` — the Markdown role catalog and trust store;
- `host.{checkStart,projectRoot,roleFacts,resolveModel,readSkill,startActivation,notifyLead}` — the host adapter wraps `ctx.subagents`, `ctx.tools`, `ctx.workingDirectory`, `ctx.skills`, `ctx.llm`, and the root Agent;
- `log(level, message, error)` — adapter-supplied logging.

Tool handlers are the only public entry: they resolve the caller (`ctx.subagents.rootOf(agent)`), validate arguments, and call the service. Tests call the registered definitions through `apply(fakeCtx)` and the fake host's `callTool`, which enforces per-agent restrictions and guards and validates the tool's declared output schema like the real pipeline does.

## Acceptance protocol (persist before dispatch)

One acceptance performs ordered writes to the `delegations` table before any external action:

1. `pending-validation → needs-verification` (`acceptance-intent`). The record is written *in needs-verification*. If this write is interrupted or its outcome is unknown, a record that landed already says "verify", and no dispatch happens.
2. `needs-verification → accepted` (`acceptance-committed`). Only a successful write here permits dispatch. A known write failure rejects with `STORAGE_WRITE_FAILED`; an unknown outcome returns a `needs-verification` receipt and dispatches nothing.
3. `accepted → starting` (`dispatch-starting`, execution id `r-<n>-1`). This records the attempt before calling `ctx.subagents.startActivation`, so a crash during creation is reconcilable by T06.
4. `ctx.subagents.startActivation({ provider: 'spawn', parent: caller, delivery: 'caller', ... })`.
5. `starting → running` with the real member name, child session id, message id, and start time. The pending `task.text` copy is cleared here.

A start rejection from the host is a final failure: the record transitions to `failed` with a sanitized diagnostic and a `result` version 1; the Agent receipt carries the stable delegation id, `error_code`, and `error`, and no Lead notification is sent (the receipt is the single failure delivery).

The per-tree counter in the `trees` table is only a hint to avoid reusing ids after cleanup; next ids are always `max(tree.nextDelegationNumber, stored delegation ids) + 1`, and a failed counter write never blocks dispatch.

## Background result settlement and notification

`activation.result` is watched outside the tool call. On settlement:

1. Re-read the record; if the stored state is older than the in-memory running record, use the running record.
2. Compute the sanitized, bounded summary from **text blocks only** (reasoning and other non-text blocks are dropped) and the sanitized diagnostic.
3. Persist `pending-acceptance` (for `stopReason: 'completed'`) or `failed`, with result version `n+1`, `notification: 'pending-delivery'`, and `retention.resultReturnedAt`.
4. If that write fails, nothing is notified: mark `needs-verification` best-effort and leave reconciliation to T06/T09.
5. Notify the root Agent exactly once (`root.followup(message)`); an in-memory token keyed by tree/delegation/execution/result version prevents a second notification. The persisted notification state becomes `received` or `failed`; a failed acknowledgement write never triggers a re-notification.

The Lead notice is an ordinary user-role message built without importing `@deepseek-ai/dsh-llm`:

```js
{ id: randomUUID(), role: 'user', content: [{ type: 'text', text }],
  source: { kind: 'subagent-lite', form: 'notice', summary } }
```

This matches what the installed host requires at its message boundary (`id`, `role`, `content`, `source.kind`; unknown producer kinds are allowed and fall through in UI projections) and what `Agent.followup` accepts. `rootOf(caller)` is resolved at call time, and the root object is kept by reference for the later notification; if the root is gone the notification is marked failed and not retried.

## Record model and forward compatibility

`parseDelegationRecord` checks every field this build writes (schemaVersion, ids, role/trust snapshot plus optional role scope/fingerprint/project root, lifetime, request incl. model/thinking, task, status, member, childSessionId, execution, delivery, result, retention, taskReturns, evidence, transitions, timestamps) and deliberately allows additional fields, so T03–T10 can add fields without a migration. A breaking change bumps `SCHEMA_VERSION` and `DOMAIN_VERSION` together. `validateStorageSpec` mirrors the host's `defineDomain` checks (unit-name regex, non-negative integer version, layout, `compatibleVersions`, table names, `valueSchema.parse`) because this build cannot import `@deepseek-ai/dsh-storage-domain`.

Every transition goes through `applyTransition`, which appends an evidence entry (`id`, `kind`, `at`, `reason`, `callerScope`, `ref`) and a transition (`from`, `to`, `reason`, `callerScope`, `evidenceIds`), and never mutates the input record.

## Role catalog, canonicalization, and trust (T02)

`src/core/role-file.js` parses one Markdown file with a deliberately small YAML subset (top-level scalars, quoted strings, inline lists, block lists; nested mappings and tabs are rejected). It validates the confirmed fields, the file-basename rule, and rejects `prompt`, unknown fields, management tools in `tools`, invalid model/thinking, and non-positive `max_steps`. Structural errors become a per-role diagnostic; the catalog never throws for one bad file.

Role scope (`roleScopeOf`) is canonical:

- `tools`: `{ mode: 'inherit' | 'list', names }` — the list form is filtered to business tools; collaboration/skill/management names are validated but never widen the scope.
- `skills`: `{ mode: 'inherit' | 'list', names }`; `preload` is a sorted unique list.
- `skillSources`: `{ name: source }` only for **explicitly listed** skills, so an omitted `skills` field inherits the live catalog without churning the trust fingerprint when the catalog changes.
- `model`, `thinking`, `maxSteps` as declared.

`authorizationFingerprint = SHA-256(canonicalJson({ scope, body: SHA-256(normalizedBody) }))`. `normalizeBody` converts CRLF/CR to LF, strips trailing whitespace, drops blank lines (so blank-line/formatting edits are no-ops), and trims. Description and field order are not part of the fingerprint. `classifyScopeChange` compares the current scope to the stored approved scope: a tool/skill/preload subset or a lower/new `maxSteps` is narrowing; any expansion, model/thinking change, explicit-skill source change, or body digest change is sensitive. Project roles with no approval, a mismatched fingerprint and a sensitive change, or an invalid definition are `available:false` with a reason (`untrusted`/`stale`/`invalid`); narrowing keeps `trusted`.

Precedence is by role name then source: a trusted project definition fully replaces the user definition (no merging); an untrusted, stale or invalid project definition leaves a valid user definition effective and stays listed as an unavailable diagnostic; without a user definition the name is unavailable. `general-purpose` is the fixed built-in, listed first, with a same-name file diagnosed and ignored. Effective dedicated roles are ordered before `general-purpose` in the model-facing view so the Lead is guided to prefer them.

Trust records live in the `trust` table (one record per project root + role, keyed by a hash) and store the approved scope, body digest and fingerprint. `approve` requires `approvedBy: 'user'` and a fingerprint matching the current definition (`TRUST_STALE` otherwise); `revoke` writes a revoked record. The only exposed trust path is the host-side `subagentLite` service (`approveRoleTrust`/`revokeRoleTrust`); no model tool can approve trust. Approval/revocation normalize errors to `LiteError` codes (`USER_ONLY`, `TRUST_STALE`, `ROLE_NOT_FOUND`, …).

## Runtime role enforcement (T02)

At acceptance (`createDelegation`), Lite resolves the project, reads host role facts (`knownTools` from `tools.getAll`, `knownSkills` from `skills.list`), resolves the effective role, validates the model plan, and only then persists. Before the actual host start it re-reads the effective role, computes the intersection of the accepted scope and the latest scope, loads preload skill bodies, re-validates the model, and records a failed delegation with `role-recheck-failed` if any of that fails; no host child is created. `grant` passed to the host contains concrete or inherit-mode tool/skill sets, `maxSteps`, and allowed preload names.

`src/host/enforcement.js` keeps a per-agent role session. `startActivation` registers a pending intent before calling `ctx.subagents.startActivation`; the `agent/created` listener consumes it (matching the parent session) and attaches:

1. `agent.ctx.tools.restrict({ deny })` hides `SUBAGENT_DENIED_TOOL_NAMES` (Agent, interrupt_agent, team_task_create/update, native create) and every current business tool outside the effective set; `skill` is hidden when the effective skill set is empty.
2. a per-agent `session/event` listener counts `step/start` events for `max_steps`; the `agent/pre-step` listener rejects the step that would exceed the budget, and the activation result is finalized to `step-budget-exhausted` (unless the execution completed within budget). The same pre-step listener refreshes the latest role/authorization so the visible mask follows a narrowing or invalidation before the next model step.
3. preload skill bodies are injected through `agent.inject()` as a plugin-authored user context message (`source.kind: 'subagent-lite'`) at execution start.

The global `tools/pre-execute` listener re-resolves the role from the **execution's recorded source** (not the current effective precedence, so a running user role does not silently switch when a project role becomes trusted) and only permits tools inside `grant ∩ latest`. A deleted/invalid/untrusted role empties the permission sets and denies. The monotonic `ctx.tools.guard` independently re-checks the cached session, so a nearer same-name tool registration or bypassed mask cannot re-permit a call. A project-root change denies. Every agent-scoped disposer is tracked and released by the plugin effect on unload and on `agent/disposed`.

Skills: `skills` (omitted = host catalog, list = strict whitelist, `[]` = none) is snapshotted at start as a concrete set, so later catalog additions never widen a running execution. The `skill` tool is checked asynchronously before dispatch and again in the guard; preload is a subset check at discovery and again content-loaded at start. The host skill catalog itself remains visible to the model; only invocation is denied (see README limitation).

Continuation hook for T03: `liteServiceOf(ctx).planContinuation({ caller, record })` re-reads the same-source latest role, re-checks trust, host authorization and that the tree still runs in the granted project, re-validates the model, and returns `{ role, projectRoot, provider, modelPlan, grant, preload, knownSkills }` or throws `ROLE_UNAVAILABLE`/`PROJECT_CHANGED`/model codes (deleted/invalid/untrusted/role-source switch). `liteEnforcementOf(ctx).prepareContinuation(agent, { parentId, role: plan.role, projectId: plan.projectRoot, grant: plan.grant, preload: plan.preload, knownSkills: plan.knownSkills })` releases the previous execution's session and attaches a fresh one, resetting `max_steps` and preload delivery. T03's resume must call both before starting a new execution. `liteServiceOf`/`liteEnforcementOf` are module exports backed by the `subagentLiteService`/`subagentLiteEnforcement` services; they are host seams, not model tools.

## Model resolution and step budget (T02)

`src/host/model.js` selects model/thinking per execution (override > role > inherited parent). A new model without `thinking` sends no effort so the host clears the inherited effort and applies the model default; a thinking-only override validates the effort against the effective route. Route authorization checks `ctx.subagentModelSelection.allowedRoutes()` when present (disabled = explicit routes limited to the parent route), `ctx.llm.isModelInCatalog` when present, and `ctx.llm.resolveCallConfig`; it maps host failures to `MODEL_NOT_ALLOWED`, `MODEL_NOT_FOUND`, `THINKING_NOT_SUPPORTED`, `MODEL_UNAVAILABLE`, or `INVALID_MODEL_FORMAT` before any persistence. Agent options carry only this execution's selection.

`max_steps` is enforced entirely in the host adapter: a per-agent `session/event` listener counts `step/start` for the child's own session, so parallel tool calls and in-step model retries (`assistant/attempt`, tool calls inside one step) count once. The budget comes from the grant fixed at start; role-file changes do not widen it. Completing the last allowed step is success; a rejected next pre-step is finalized to `step-budget-exhausted` and recorded as a terminal failure reason for T05/T07.

## Deviations / host facts worth remembering

- **Storage domain name and version.** The conventions name the domain `subagent-lite`, but the installed host's `UNIT_NAME_RE` is `/^[a-z][a-z0-9_]*$/` (hyphens invalid), so the domain and its unit are `subagent_lite`. Version 2 adds the `trust` table and declares `compatibleVersions: [1]` so version-1 records remain readable without a migration; record `schemaVersion` stays 1. Tables are `delegations`, `trees`, and `trust`. Delegation keys are `<treeId>__<delegationId>`; trust keys are `trust_<sha256(projectRoot, roleName)>`; session ids are UUIDs, so keys satisfy the JSON backend's `[a-zA-Z0-9_-]+` key rule.
- **Role filesystem seam.** The real adapter (`src/host/roles-fs.js`) reads `~/.dsh/agents_lite` and `<workingDirectory>/.dsh/agents_lite`; tests inject `liteRoleFs` (same `{homeDir, readDir}` shape) through the fake host, so `src/core` has no `node:fs` import. Project root comes from `ctx.workingDirectory.ensure(rootAgent, signal)` with a session-header fallback.
- **Model and skill host facts are optional.** A missing `subagentModelSelection` service skips the allowlist (still validates via `llm.resolveCallConfig`); a missing `skills` service yields an empty catalog (explicit skills/preloads then reject the role). `skills.list`/`get` are read with the calling agent scope and workspace cwd.
- **Preload injection is `agent.inject()`.** There is no native preload API; the plugin renders skill content itself and injects a user-role message at child creation. Exact delivery timing relative to the first model step is unverified against a live host (T09/T10).
- **Skill catalog visibility.** The host's skill catalog message still lists all host skills; role limits deny disallowed `skill` invocations and preloads at call time. User `/name` invocation is not filtered by this build.
- **`storageDomain.put` does not validate.** The host validates records only when opening a domain. The adapter therefore runs the same hand-written `parse` before every write.
- **Raw tool definitions do not get parameter validation.** Only the host's `defineTool` wrapper validates arguments. The plugin uses plain definitions (no `@deepseek-ai` imports) and validates defensively inside `execute`.
- **`startActivation` with `delivery: 'caller'`** returns no parent notice and does not inject return guidance; local children still enter the parent catalog and accept a requested `name`. That is why the plugin owns result presentation and sanitization.
- **Test runner.** Node 24 does not accept a directory argument for `node --test`, so `npm test` is `node --test "tests/*.test.js"` rather than `node --test tests/`.
- **Unverified against a live DSH host.** All host calls were checked against the installed `@deepseek-ai/dsh@0.4.0-rc.2` sources, but the plugin has not been installed or enabled in a DSH profile (out of scope for T01). Real-host verification is T09/T10.

## Current scope boundaries

- `Agent` rejects only `run_in_background: false` with `UNSUPPORTED_OPTION` until T03 implements foreground waits. It never silently converts it.
- `Agent` implements `inherit_context: true` as a real native Fork and `model`/`thinking` as validated single-run overrides (T02). Foreground stays rejected until T03.
- `AgentControl` implements `roles`, `status`, `result`; other defined actions throw `ACTION_NOT_SUPPORTED` before any caller check or state access.
- Roles are discovered from project/user `.dsh/agents_lite/*.md`, evaluated against the Lite trust table, and enforced per agent (T02). Trust approval is a host-side user action on the `subagentLite` service; the model has no trust path.
- No queueing: host capacity rejection becomes a failed delegation with `ACTIVATION_LIMIT_REACHED`; T04 replaces this with `waiting-capacity` and the per-tree FIFO.
- `needs-verification` records have no recovery action yet; T06/T09 own reconciliation.
- Cold continuation must call `planContinuation` (service) and `prepareContinuation` (enforcement) before starting a new execution; T03 wires that to `AgentControl resume`.
- Tests cover: two independent delegations, persist-before-dispatch ordering, validation/zero-side-effect errors, known/unknown storage failures, omitted names, capability-missing no-op, recursion denial, native tool hiding/retention/release, cross-tree denial, result-state distinctions, bounded outputs, single sanitized delivery (success, failure, rejection), foreground rejection (T01), plus T02 role discovery/diagnostics, built-in protection, project/user precedence, trust transitions and stale detection, bounded role views, tool/skill/preload enforcement, collaboration and management denial, Spawn/Fork restrictions, model/thinking overrides, step-budget boundaries, unload release, and the continuation hook.
