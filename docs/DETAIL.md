# Subagent lite

Subagent lite gives a DSH Lead one managed way to hand work to subagents and get the result back reliably. It keeps DSH's native agent tree, child sessions, capacity, messaging, and storage, and adds delegation records, validation, and a single creation entry.

## What you can do

- **Delegate with `Agent`.** Name a role, choose whether the child is `temporary` or `persistent`, and give the work as `task` text and/or a `task_id` from this tree. The call returns a stable tree-local delegation id (`d-1`, `d-2`, ...) and who must act next. Omit `name` to let DSH choose a valid member name.
- **Query with `AgentControl`.** `roles` lists available role names, descriptions, sources, and availability without loading role text. `status` shows a delegation's real state, the next actor, and the identifiers that exist; omit `delegation_id` to list the newest delegations in this tree. `result` reports whether the outcome is unfinished, unknown, unavailable, or final, with a bounded summary or failure diagnostic.
- **Receive background results once.** After the host accepts the initial prompt, the call returns. When the subagent settles, the Lead receives one notice with the sanitized result (or the failure and a diagnostic), the delegation id, member, child session, and execution. The notice never includes reasoning blocks or credential-shaped text.
- **Keep native collaboration.** `send_message`, `list_agents`, `wait_agent`, and `team_task_*` continue to work. The native `subagent` and `subagent_fork` creation tools are hidden while managed mode is active so there is only one creation entry.

## What is enforced

- Validation happens before anything is created, queued, or claimed. Missing `role`, `lifetime`, or work goal, an unknown role, or an illegal member name returns an error that says how to fix it and changes nothing.
- The delegation is saved before the host starts a subagent. If saving definitely fails, nothing starts. If the save outcome is unknown, the delegation stays in `needs-verification` and nothing starts; verify before retrying.
- Only the tree root (the Lead) may create delegations or query/manage this tree. Subagents cannot delegate recursively or see another tree's delegations.
- A delegation waiting for creation shows no member name or child session; identifiers appear only after the host creates them.
- If the host lacks the subagent service, a continuable spawn provider, enforced tool boundaries, or reliable storage, Subagent lite takes no action and leaves the native entry as it was.

## Current limits

This build supports background Spawn delegations with the built-in `general-purpose` role. Role files and trust, foreground waiting, handoff/resume/cancel/stop/accept/close, dependency and capacity queues, Fork, Teams claiming and return, restart reconciliation, Watchdog/retention, and the sidebar/settings UI are delivered by later tickets; the corresponding actions currently fail with a clear "not available in this build" message and change nothing. No settings are available yet.
