# Implementation conventions

Cross-cutting technical conventions for this plugin. Read before changing
`src/`, `tests/`, `client.js`, or the manifest.

Authority order: `docs-internal/spec.md` > GitHub tickets > `docs-internal/design/` and ADRs > this file.

## Repo/branch workflow

- Branch from `dev`; target `main` only through a topic branch (see `AGENTS.md`).
- Do NOT modify `docs-internal/spec.md`, `AGENTS.md`, or DSH core packages. Do NOT install/enable the bundle or change the DSH profile.
- Never add runtime npm dependencies. The plugin must run from plain ESM `.js` files with no build step (Node 24 host).
- Before reporting done: `npm run check` green, Conventional Commits, integration tip merged in.

## Package shape

- Package name `dsh-subagent-lite`, `type: module`, `private: true`, bundle patch `cordis.patch.yml`, row id `subagent-lite`.
- Host entry `index.js` re-exports `apply` from `src/host/plugin.js`.
- `engines.dsh` is `>=0.4.0-0 <0.5.0-0`: the whole 0.4 line, `0.4.0`'s own prereleases included (`>=0.4.0` would exclude 0.4.0-rc while accepting 0.4.1-alpha — inconsistent). No `@deepseek-ai/*` imports at runtime — use `ctx` services and plain objects that structurally satisfy DSH contracts (see `host-api.md`). The only built-in imports are `node:*` modules.
- Tests use Node's built-in runner: `npm test` -> `node --test "tests/*.test.js"` (Node 24 rejects a directory argument). No external test libs.

```
index.js                    host entry (apply)
client.js                   web client entry (hand-written module-loader format)
cordis.patch.yml
package.json
locale/en.json, locale/zh.json, icon.svg, docs/DETAIL.md, README.md
src/core/                   pure domain logic; no node:fs, no DSH imports; injected ports only
src/host/                   DSH host adapter (ctx services, tool registration, event wiring, storage port)
src/shared/                 pure helpers shared by core/host/client
tests/                      node:test suites + fake host harness
```

## Core / port architecture

- `src/core/` owns every rule: records, state machine, queue, trust, retention, watchdog, reconciliation, view-model building.
- `src/host/` adapts DSH: maps `ctx` services to small ports (`clock`, `store`, `host`, `notifier`, `rolesFs`, ...), registers tools/guards/listeners/remote routes, and maps DSH events to core method calls.
- Also keep a durable-agnostic "managed delegation boundary" (the service methods the Agent/AgentControl tool handlers call) so tests can drive the exact public tool entry with a fake host. Tests must call the registered tool definitions (`definition.execute(args, fakeExec)`), not private functions.
- `tests/fake-host.js` is the shared fake DSH ctx/host used by all tickets. Extend it as tickets need more host semantics; never weaken an existing assertion.

## Storage

- Use the host `ctx.storageDomain` service with a Lite-owned domain `subagent_lite` (UNIT_NAME_RE forbids hyphens), `version: 1`, `layout: 'per-record'`, tables owned by Lite.
- Zero-dependency route: build the domain spec as a plain object with per-table `valueSchema: { parse(value) { ...validate, return value } }` (the host only calls `parse` on open/write and throws `DomainError invalid-record`). Validate strictly by hand. Do not import zod or `@deepseek-ai/dsh-storage-domain`.
- Store one record per delegation + small singletons (tree queue, trust, config-overrides). Records carry `schemaVersion`. Persist BEFORE any external action (create/send/claim/result write). A known write failure rejects with no side effect; an unknown write outcome enters `needs-verification` (待核对) and pauses affected dispatch.
- Never store full native transcripts. Store references, bounded summaries, pending payloads that cannot be reconstructed, and evidence ids.

## Identity and states (use these exact ids)

- `treeId` = root agent session id. `delegationId` = tree-local stable id `d-<n>`. `runId` / `executionId`, `childSessionId`, `memberName`, `taskId` + `taskRevision`, `resultVersion`, `roleName`, `lifetime` (`temporary` | `persistent`).
- Delegation status ids (English id in code, Chinese labels only in UI): `pending-validation`, `accepted`, `waiting-dependency`, `waiting-capacity`, `frozen`, `starting`, `running`, `waiting-lead`, `stopping`, `pending-acceptance`, `failed`, `needs-verification`, `closed`, `accepted-result`, `in-retention`, `reclaimed`.
- Delivery ids: `pending-delivery`, `received`, `failed`, `unknown`. `stopping` is never an end; `delivery-unknown` is never failure.
- Every state/transition record stores reason, evidence refs, time, and caller scope.

## Tools

- Tool names exactly `Agent` and `AgentControl` (both `host: 'independent'`, registered on the plugin ctx).
- Tool definitions are plain objects: `{ name, description, parameters: <JSON Schema>, output: { schema, render }, execute(args, exec) }`. Validate args defensively inside execute (throw `Error` with actionable message / structured `code`).
- Agent params: `role` required, `lifetime` required enum, `task` / `task_id` (at least one), optional `name`, `inherit_context` (default false), `run_in_background` (default true), optional `model`, `thinking`; later tickets add role-specific constraints but do not rename these.
- AgentControl params: `action` enum (`roles`, `status`, `cancel`, `stop`, `resume`, `handoff`, `accept`, `close`, `result`) + action-specific fields (`delegation_id`, `execution_id`, `result_version`, `question`, ...). Add actions without breaking existing fields.
- Caller identity: `exec.agent` is mandatory. Only a tree root (Lead) may call `Agent`; only Lead may use management actions; only a subagent may call `handoff` for its own current delegation. Reject with an error naming the boundary; never silently substitute.
- Managed mode (plugin active with critical capabilities): deny native `subagent` and `subagent_fork` for agents (agent-scoped `restrict` on `agent.ctx` + a monotonic global `ctx.tools.guard` as defence), keep `send_message`, `list_agents`, `wait_agent`, `team_task_*`. If critical capabilities are missing, register nothing and do not deny native tools (native entry stays available). All registrations are effects and must dispose cleanly with no duplicate listeners/timers on repeated enable/disable.
- Background result delivery: use `delivery: 'caller'` on `startActivation`, await the activation result in the runtime (not in the tool call), sanitize (no credentials/provider raw responses/reasoning), then notify the Lead exactly once through the host port (e.g. `rootAgent.followup(...)`). Foreground waits return the result in the tool call and must not also notify.

## Capabilities

- Critical (missing -> do not take over new delegations, keep native entry): `subagents` service with a continuable spawn provider, `tools` with `restrict`+`guard`, reliable storage (`storageDomain` + json backend open succeeds).
- Optional (missing -> disable that enhancement and surface a notice): `agentTeams`, UI slots, watchdog/monitoring signals.
- Already accepted managed work must never fall back to unconstrained native execution.

## Time, tests, evidence

- All time via injected `clock.now()`; all timers via an injected scheduler (`setTimeout` port) so tests use a manual clock. Never `setInterval`/`Date.now()` inside `src/core`.
- Tests assert observable behavior through the public tool boundary + fake host facts (created agents, messages, task revisions, storage effects), not internal method names.
- Test names in English; comments concise. Every test records host version/client/tree/delegation context where the spec asks for evidence (can be test metadata/assertions).

### The fake host must not be more permissive than the real host

`tests/fake-host.js` is the only thing standing between a bug and production, so
its semantics are load-bearing. A fake host that silently accepts what the real
host refuses (an unscoped `tools.getAll()` returning every tool, a read that
ignores a restriction, an event that fires at the wrong time) hides the bug from
every suite, every acceptance scenario and every review.

Rules:

- Mirror the real permission, scope and ordering semantics. When unsure, read the
  installed `@deepseek-ai` source and record the fact in `docs-internal/IMPLEMENTATION.md`.
- A narrow/empty result is a real outcome, not a convenience default: return what
  the host returns, then let the caller handle it.
- When a real-host run contradicts the fake host, fix the fake host first and add
  the regression to a suite that would have caught it.

The role tool-scope bug is the cautionary case: the fake `getAll()` ignored its
scope argument, so an empty role grant passed 470 tests, 30 acceptance scenarios
and a two-axis review, and only a live install exposed it. See
`docs-internal/IMPLEMENTATION.md` and `tests/t12-tool-scope.test.js`.

## Documentation to keep current

- `README.md`: install/use overview, tools, role file format, settings, limitations.
- `docs/DETAIL.md`: plugin detail text (bounded).
- Add `docs-internal/IMPLEMENTATION.md` notes for non-obvious seams if useful.
