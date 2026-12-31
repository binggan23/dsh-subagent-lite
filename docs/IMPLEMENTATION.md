# dsh-subagent-lite — implementation notes

Authority: `docs/spec.md` > tickets > design docs/ADRs > `.notes/implementation-conventions.md`. This file records the non-obvious seams of the current build so later tickets extend one state model.

## Module map

```
index.js                 re-exports apply/inject from src/host/plugin.js
src/core/                pure rules; no node:* imports, no DSH imports
  errors.js              LiteError { code, message }, describeError/errorCodeOf
  model.js               statuses, record builders, hand-written validators,
                         storage spec, keys, transitions, next-actor guidance
  roles.js               built-in general-purpose role + roles port
  validation.js          Agent/AgentControl argument validation
  prompt.js              prompt text assembly (role instructions + task)
  service.js             createLiteService: accept, settle, notify, views
src/shared/text.js       sanitize/bound text, credential redaction, block text extraction
src/host/
  plugin.js              apply(): capability detection, tool/guard/mask registration
  tools.js               Agent / AgentControl plain ToolDefinition objects
  storage.js             storageDomain adapter + store port
tests/fake-host.js       shared fake DSH host (tools, restrictions, guards, subagents,
                         storage failure injection, agents/events, root follow-ups)
```

The core talks to the host only through ports injected into `createLiteService`:

- `clock.now()` — all timestamps;
- `store.{read,list,write,remove,isUnknownOutcome}` — table names come from `TABLES`;
- `roles.{list,get}` — T02 replaces the provider, not the core;
- `host.{canCreate,startActivation,notifyLead}` — the host adapter wraps `ctx.subagents`, `ctx.tools`, and the root Agent;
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

`parseDelegationRecord` checks every field this build writes (schemaVersion, ids, role/trust snapshot, lifetime, request, task, status, member, childSessionId, execution, delivery, result, retention, taskReturns, evidence, transitions, timestamps) and deliberately allows additional fields, so T02–T10 can add fields without a migration. A breaking change bumps `SCHEMA_VERSION` and `DOMAIN_VERSION` together. `validateStorageSpec` mirrors the host's `defineDomain` checks (unit-name regex, non-negative integer version, layout, table names, `valueSchema.parse`) because this build cannot import `@deepseek-ai/dsh-storage-domain`.

Every transition goes through `applyTransition`, which appends an evidence entry (`id`, `kind`, `at`, `reason`, `callerScope`, `ref`) and a transition (`from`, `to`, `reason`, `callerScope`, `evidenceIds`), and never mutates the input record.

## Deviations / host facts worth remembering

- **Storage domain name.** The conventions name the domain `subagent-lite`, but the installed host's `UNIT_NAME_RE` is `/^[a-z][a-z0-9_]*$/` (hyphens invalid), so the domain and its unit are `subagent_lite`. Tables are `delegations` and `trees`. Record keys are `<treeId>__<delegationId>`; session ids are UUIDs, so keys satisfy the JSON backend's `[a-zA-Z0-9_-]+` key rule.
- **`storageDomain.put` does not validate.** The host validates records only when opening a domain. The adapter therefore runs the same hand-written `parse` before every write.
- **Raw tool definitions do not get parameter validation.** Only the host's `defineTool` wrapper validates arguments. The plugin uses plain definitions (no `@deepseek-ai` imports) and validates defensively inside `execute`.
- **`startActivation` with `delivery: 'caller'`** returns no parent notice and does not inject return guidance; local children still enter the parent catalog and accept a requested `name`. That is why the plugin owns result presentation and sanitization.
- **Test runner.** Node 24 does not accept a directory argument for `node --test`, so `npm test` is `node --test "tests/*.test.js"` rather than `node --test tests/`.
- **Unverified against a live DSH host.** All host calls were checked against the installed `@deepseek-ai/dsh@0.4.0-rc.2` sources, but the plugin has not been installed or enabled in a DSH profile (out of scope for T01). Real-host verification is T09/T10.

## Current scope boundaries

- `Agent` rejects `run_in_background: false`, `inherit_context: true`, `model`, and `thinking` with `UNSUPPORTED_OPTION` until T02/T03/T04 implement them. It never silently converts them.
- `AgentControl` implements `roles`, `status`, `result`; other defined actions throw `ACTION_NOT_SUPPORTED` before any caller check or state access.
- Roles are built-in `general-purpose` only until T02 wires filesystem discovery and trust into the `roles` port.
- No queueing: host capacity rejection becomes a failed delegation with `ACTIVATION_LIMIT_REACHED`; T04 replaces this with `waiting-capacity` and the per-tree FIFO.
- `needs-verification` records have no recovery action yet; T06/T09 own reconciliation.
- Tests cover: two independent delegations, persist-before-dispatch ordering, validation/zero-side-effect errors, known/unknown storage failures, omitted names, capability-missing no-op, recursion denial, native tool hiding/retention/release, cross-tree denial, result-state distinctions, bounded outputs, single sanitized delivery (success, failure, rejection), and foreground rejection.
