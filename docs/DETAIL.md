# Subagent lite

Subagent lite gives a DSH Lead one managed way to hand work to subagents and get the result back reliably. It keeps DSH's native agent tree, child sessions, capacity, messaging, and storage, and adds delegation records, role definitions and trust, runtime role enforcement, and a single creation entry.

## What you can do

- **Delegate with `Agent`.** Name a role, choose whether the child is `temporary` or `persistent`, and give the work as `task` text and/or a `task_id` from this tree. The call returns a stable tree-local delegation id (`d-1`, `d-2`, ...) and who must act next. Omit `name` to let DSH choose a valid member name. `inherit_context: true` starts a real native Fork; `model` and `thinking` are validated single-run overrides.
- **Define roles in Markdown.** Put one role per `.md` file in `<project>/.dsh/agents_lite/` or `~/.dsh/agents_lite/` with `name`, `description`, optional `tools`, `skills`, `preload_skills`, `model`, `thinking`, `max_steps`, and an appended instruction body. The file base name must equal `name`; only the built-in `general-purpose` cannot be replaced by a file.
- **Query with `AgentControl`.** `roles` lists bounded role names, descriptions, sources, availability, trust state, and the authorization fingerprint without loading role text. `status` shows a delegation's real state, the next actor, and the identifiers that exist; omit `delegation_id` to list the newest delegations in this tree. `result` reports whether the outcome is unfinished, unknown, unavailable, or final, with a bounded summary or failure diagnostic.
- **Receive background results once.** After the host accepts the initial prompt, the call returns. When the subagent settles, the Lead receives one notice with the sanitized result (or the failure and a diagnostic), the delegation id, member, child session, and execution. The notice never includes reasoning blocks or credential-shaped text.
- **Keep native collaboration.** `send_message`, `list_agents`, `wait_agent`, and `team_task_list` continue to work. The native `subagent` and `subagent_fork` creation tools are hidden while managed mode is active so there is only one creation entry.

## What is enforced

- Validation happens before anything is created, queued, or claimed. Missing `role`, `lifetime`, or work goal, an unknown role, a stale/untrusted/invalid role, an unknown tool, a missing skill, an unauthorized model, or an illegal member name returns an error that says how to fix it and changes nothing. An explicitly chosen role is never replaced with `general-purpose`.
- A project role with the same name as a user role fully replaces it only while the user has approved the exact authorization scope (tools/skills/preload, model, thinking, step budget, and normalized body). Narrowing and display/formatting changes keep trust; expansion, model or skill-source changes, and substantive body changes need fresh approval from a host-side user action. The model has no trust path.
- At the start boundary, before a continuation, and before every restricted business-tool or skill call, the latest role and host authorization are re-checked. A running execution never widens when a file changes; a deleted, invalidated, or untrusted definition denies business tools while collaboration stays available.
- Role tool whitelists, skill allowlists, preload subsets, `max_steps`, and model authorization are enforced at runtime; the model cannot approve trust or gain management authority. A Fork that the host cannot honor is rejected, never turned into a Spawn.
- The delegation is saved before the host starts a subagent. If saving definitely fails, nothing starts. If the save outcome is unknown, the delegation stays in `needs-verification` and nothing starts; verify before retrying.
- Only the tree root (the Lead) may create delegations or query/manage this tree. Subagents cannot delegate recursively or see another tree's delegations.
- A delegation waiting for creation shows no member name or child session; identifiers appear only after the host creates them.
- If the host lacks the subagent service, a continuable spawn provider, enforced tool boundaries, or reliable storage, Subagent lite takes no action and leaves the native entry as it was.

## Current limits

This build supports background Spawn and Fork delegations, Markdown roles with trust and runtime enforcement, single-run model/thinking overrides, and per-execution `max_steps`. Foreground waiting, handoff/resume/cancel/stop/accept/close, dependency and capacity queues, Teams claiming and return, restart reconciliation, Watchdog/retention, the sidebar/settings UI, and compatibility gating are delivered by later tickets; the corresponding actions currently fail with a clear "not available in this build" message and change nothing. No settings page is available yet. The host's skill catalog still lists all host skills; role limits are enforced when the `skill` tool is called and for preloads.
