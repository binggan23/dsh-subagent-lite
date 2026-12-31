## Agent skills

### Issue tracker

Issues and specs live in this repo's GitHub Issues (via `gh`). See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical roles mapped 1:1 to `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Grill log

Grilling questions and answers persist under `docs/grilllog/`. See `docs/grilllog/README.md`.

### Commits

Use Conventional Commits. Commit skill changes separately as `chore(skills): <summary>`.

### dsh-subagent-lite design context

Before changing this plugin's design, specification, implementation, or tests, read [the final design consensus](docs/design/final-consensus.md) and [the architecture index](docs/design/architecture.md). Then read the design document for the branch being changed (role format, tool contracts, lifecycle, scheduling, Teams integration, persistence, frontend, compatibility, or acceptance) and the relevant ADRs under `docs/adr/`.

Before designing, implementing, reviewing, or testing UI, read [the frontend contract](docs/design/frontend.md) for permissions and behavior, then [the DSH design guide](DESIGN.md) and its desktop, narrow-screen, and settings mockups for layout, styling, and interaction. Check UI changes against [the acceptance matrix](docs/design/acceptance.md), especially A18. The mockups illustrate the proposal; they do not override the contract.

When a decision, term, or requirement is unclear, consult [the complete Grill log](docs/grilllog/2026-12-30-dsh-subagent-lite.md) before asking the user again. For claims about DSH behavior or compatibility, consult [the native-runtime research](docs/research/global-delegation.md) and verify against the installed runtime; do not treat the design documents as proof that an implementation has been tested.

The design phase is complete and the repository currently contains design documents only. Do not start plugin implementation, install or enable a DSH bundle, or change the DSH profile unless the user explicitly authorizes the implementation phase. Before implementation, collapse the design documents into one executable spec and dependency-ordered tickets; preserve the ADRs as the rationale for hard-to-reverse decisions.
