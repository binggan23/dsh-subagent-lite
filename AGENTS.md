## Agent skills

### Branches and `/pr` — `main` → `dev`

1. Keep this file on `dev`. For a feature or fix targeting `main`, fetch `origin`, read `git show origin/dev:AGENTS.md`, and branch from `origin/main`. If work started on `dev`, cherry-pick only the feature commits onto a clean topic branch.
2. Before `/pr` or any merge into `main`, verify `git ls-tree --name-only HEAD -- AGENTS.md` prints nothing. Target `main` from the topic branch, never from `dev`. A request to open a PR is not permission to merge it.
3. After a merge or push to `main`, [GitHub Actions](.github/workflows/sync-dev.yml) merges the landed commit into `dev`. Fetch `origin` and verify `git merge-base --is-ancestor <landed-sha> origin/dev` succeeds and `AGENTS.md` exists only on `origin/dev` of the two branches. For an open PR, report sync as pending.
4. If sync fails, report the run and any conflicts. Resolve on a branch from `origin/dev` by merging `origin/main` into it, preserving `AGENTS.md`, then open a PR to `dev`. Never force-push or reset `dev` to `main`.

Use Conventional Commits. Commit skill changes separately as `chore(skills): <summary>`.

### Issue tracker

Before reading or publishing issues, specs, or dependencies, follow the [GitHub Issues guide](docs-internal/agents/issue-tracker.md) using `gh`.

### Triage labels

Before triaging issues, use the [five canonical label mappings](docs-internal/agents/triage-labels.md).

### Domain docs

Before exploring a domain, read the [glossary](GLOSSARY.md) and relevant [ADRs](docs-internal/adr/). For terminology or decision changes, follow the [domain guide](docs-internal/agents/domain.md).

### Grill log

Before a grilling session, review prior answers and follow the [append-only log conventions](docs-internal/grilllog/README.md).

### dsh-subagent-lite design context

Before changing the design, specification, implementation, or tests, read the [final consensus](docs-internal/design/final-consensus.md) and [architecture index](docs-internal/design/architecture.md). Follow its reading table to each affected contract and check the corresponding [acceptance criteria](docs-internal/design/acceptance.md).

The implementation source of truth is [the executable specification](docs-internal/spec.md). After reading the final consensus and architecture index, read the relevant sections of the spec before changing implementation or tests. If the spec conflicts with an older design note, preserve the ADR rationale but follow the spec's explicit contract and record any required correction before coding.

Before designing, implementing, reviewing, or testing UI, read the [frontend contract](docs-internal/design/frontend.md) for permissions and behavior, then the [DSH design guide](DESIGN.md) and [desktop](docs-internal/design/visual/delegations.png), [narrow-screen](docs-internal/design/visual/compact.png), and [settings](docs-internal/design/visual/settings.png) mockups. Check A18 in the acceptance matrix. The contract takes precedence over mockups.

When a decision, term, or requirement is unclear, consult [the complete Grill log](docs-internal/grilllog/2026-12-30-dsh-subagent-lite.md) before asking the user again. For DSH behavior or compatibility claims, read the [native-runtime research](docs-internal/research/global-delegation.md) and [compatibility contract](docs-internal/design/compatibility.md), then verify against the installed runtime. Use the [community comparison](docs-internal/research/subagent-comparison.md) for alternatives, not as test evidence.

### Where things are

| Need | Read |
| --- | --- |
| Behaviour contract | [docs-internal/spec.md](docs-internal/spec.md) — the source of truth |
| Cross-cutting technical conventions (fake-host fidelity, ports, storage, tool contracts) | [docs-internal/agents/implementation-conventions.md](docs-internal/agents/implementation-conventions.md) |
| How it is built, seam by seam | [docs-internal/IMPLEMENTATION.md](docs-internal/IMPLEMENTATION.md) |
| What a change must keep true, and what is still unverified | [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) |
| Acceptance evidence and blockers | [docs-internal/acceptance/REPORT.md](docs-internal/acceptance/REPORT.md) |
| Host API facts of the installed DSH | [docs-internal/research/global-delegation.md](docs-internal/research/global-delegation.md) |

### Frontend

Show only what helps the user finish the task, read the data, or pick the next step. Carry every business rule in the control itself: constraints, field validation, a pre-submit confirmation, failure feedback. Keep explanation out of pages, panels, forms and modals, and drop duplicate titles, redundant buttons, implementation details, API constraints and filler copy.

Run the `modern-web-guidance` skill first for any HTML/CSS/client-JavaScript task and for UI work in layout, performance and accessibility, modern browser APIs, security and data, or i18n.

### Plugin docs

Follow the DSH developer docs at <https://deepseek-harness.github.io/deepseek-harness/guide/quickstart>.

Run `npm run check` (tests, client syntax, compatibility manifest) before reporting done; `npm run acceptance` for the scenario gate.

The plugin is implemented. Do not install or enable the bundle, or change the DSH profile, without an explicit request.
