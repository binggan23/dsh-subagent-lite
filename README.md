# dsh-subagent-lite

[![Contributors][contributors-shield]][contributors-url]
[![Forks][forks-shield]][forks-url]
[![Stargazers][stars-shield]][stars-url]
[![Issues][issues-shield]][issues-url]
[![Check][check-shield]][check-url]
[![License][license-shield]][license-url]
[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

[![Logo](assets/readme/hero.svg)](https://github.com/binggan23/dsh-subagent-lite)

### Reliable delegation for DeepSeek Harness subagents

Give every task a role, a queue position, and an evidence-backed result.
[**DSH developer docs »**](https://deepseek-harness.github.io/deepseek-harness/guide/quickstart)

[简体中文](README.zh-CN.md) · [Report Bug][issues-url] · [Request Feature][issues-url]

This README covers installing and running the plugin.

## Table of Contents

- [Getting Started](#getting-started)
  - [Requirements](#requirements)
  - [Install](#install)
- [First Delegation](#first-delegation)
- [Project Structure](#project-structure)
- [Architecture](#architecture)
- [Deploy](#deploy)
- [Built With](#built-with)
- [Contributors](#contributors)
- [Versioning](#versioning)
- [Copyright](#copyright)
- [Acknowledgements](#acknowledgements)

## Getting Started

DSH owns the agent tree, child sessions, capacity, messaging, and the Teams board. This bundle adds the managed layer on top: `Agent` to create one delegation, `AgentControl` to inspect and manage it.

### Requirements

- DSH `0.4.x` (`engines.dsh`: `>=0.4.0-0 <0.5.0-0`)
- Node.js 24
- No runtime dependencies, no build step

### Install

```sh
dsh plugin --profile web add https://github.com/binggan23/dsh-subagent-lite.git
```

The patch inserts one `subagent-lite` row. Verify the composed profile without starting it:

```sh
dsh --profile web --dump-config
```

Or install from the UI: **Plugins → Add plugin → paste the repository URL → Install**.

Because the package ships plain ESM with no `prepare` script, the install needs no `allowBuilds` authorization.

## First Delegation

`Agent` is the only creation entry while managed mode is active.

```js
Agent({
  role: 'general-purpose',
  lifetime: 'temporary',
  task: 'Review the login flow and report only concrete regressions.',
})
```

The receipt carries a stable tree-local `delegation_id` (`d-1`, `d-2`, ...). Read the real state before assuming a child exists:

```js
AgentControl({ action: 'status', delegation_id: 'd-1' })
```

A delegation id is not a member name, execution id, child-session id, or Teams `task_id`. A queued request shows none of those until the host creates them.

### Waiting states

| State | Meaning | Child session |
| --- | --- | --- |
| `waiting-dependency` | A bound task is not ready; no slot consumed. | Not created |
| `waiting-capacity` | Ready, but the tree is full; queued in the per-tree FIFO. | Not created |
| `running` | Executing under the captured role grant. | Present |
| `stopping` | Stop requested, no end evidence yet; slot and ownership kept. | Present |
| `waiting-lead` | Child handed control back with a question. | Present |
| `needs-review` | Result returned; accept or close it. | Present if created |

## Project Structure

```text
.
├── index.js              Host entry: exports apply/inject
├── client.js             Browser half: panel + settings (module-loader format)
├── cordis.patch.yml      Bundle patch: inserts the subagent-lite row
├── icon.svg              Plugin icon
├── package.json          dsh.bundle + dsh.client manifests
├── locale/               zh/en display metadata
├── src/
│   ├── core/             Delegation, queue, roles, retention, watchdog
│   ├── host/             DSH adapters: tools, enforcement, storage, UI routes
│   └── shared/           Digest and text utilities
├── scripts/              Compatibility, acceptance, measurement gates
├── tests/                node:test suites + fake host
├── docs/
│   ├── spec.md           Behavior contract (source of truth)
│   ├── DETAIL.md         Plugin detail page
│   ├── acceptance/       Scenario evidence and measurements
│   ├── design/           Architecture, lifecycle, scheduling, UI, compat
│   └── adr/              Decisions 0001–0010
├── assets/readme/        README hero
├── DESIGN.md             UI direction
├── GLOSSARY.md           Domain terms
└── AGENTS.md             Repository conventions
```

## Architecture

Two model tools, one state owner:

- **`Agent`** validates the role, trust, model, task, and capabilities, persists the delegation, then asks the host to create the child.
- **`AgentControl`** covers `roles`, `status`, `result`, `cancel`, `stop`, `resume`, `handoff`, `accept`, and `close`.
- Native `send_message`, `list_agents`, `wait_agent`, and `team_task_*` keep handling live communication and the board.

Each root tree has its own persisted ready FIFO shared by new delegations and cold resumes. Deployments, sessions, executions, child sessions, and Teams tasks are tracked as separate identities. Every external action persists an intent first and an outcome second, so an unknown write is reported as unknown instead of being retried blindly.

The full contract lives in the repository on the `dev` branch.

## Deploy

Roles are Markdown files. Create `.dsh/agents_lite/reviewer.md` in the project:

```markdown
---
name: reviewer
description: Review a change and point out regressions with verification steps.
tools: [read, grep]
skills: [code-review]
max_steps: 12
---

Check the requested change first, then inspect affected callers.
```

A project role needs user trust before it takes effect, and a trusted project role replaces a same-name user role as a whole definition. The built-in `general-purpose` cannot be shadowed. Role bodies are appended to host instructions; they never replace them.

Restart the profile after installing so the patch applies. Uninstall with `dsh plugin --profile web remove dsh-subagent-lite`.

## Built With

- [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/) — host runtime, agent tree, storage, Teams board
- [Cordis](https://github.com/cordisjs/cordis) — plugin and lifecycle framework
- [Node.js](https://nodejs.org) — built-in `node:test` runner, no third-party runtime dependencies

## Contributors

Contributions are welcome.

1. Fork the project
2. Create your branch from `main` (`git checkout -b feature/AmazingFeature origin/main`)
3. Commit your changes (`git commit -m 'feat: add some feature'`)
4. Push to the branch (`git push origin feature/AmazingFeature`)
5. Open a pull request against `main`

Run the repository gate before opening a pull request:

```sh
npm run check       # tests, client syntax, compatibility manifest
npm run acceptance  # scenario gate with committed evidence
```

## Versioning

Git is used for version control; tags mark released versions. The bundle declares its DSH compatibility in `engines.dsh`, and installation refuses a host outside that range.

## Copyright

Released under the [MIT Non-Commercial License](LICENSE): use, modify and share freely, including in commercial work that is not primarily aimed at commercial advantage or paid redistribution. Commercial use needs a separate written license.

## Acknowledgements

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — the host runtime this plugin extends; its [developer docs](https://deepseek-harness.github.io/deepseek-harness/guide/quickstart) are the authority for the plugin API
- [Cordis](https://github.com/cordisjs/cordis) — plugin lifecycle and composition framework that hosts the bundle
- [Node.js](https://nodejs.org) — built-in `node:test` runner; the plugin ships with no runtime dependencies
- [Best README Template](https://github.com/shaojintian/Best_README_template)
- [Shields.io](https://shields.io)
- [Choose an Open Source License](https://choosealicense.com)

[contributors-shield]: https://img.shields.io/github/contributors/binggan23/dsh-subagent-lite.svg?style=flat-square
[contributors-url]: https://github.com/binggan23/dsh-subagent-lite/graphs/contributors
[forks-shield]: https://img.shields.io/github/forks/binggan23/dsh-subagent-lite.svg?style=flat-square
[forks-url]: https://github.com/binggan23/dsh-subagent-lite/network/members
[stars-shield]: https://img.shields.io/github/stars/binggan23/dsh-subagent-lite.svg?style=flat-square
[stars-url]: https://github.com/binggan23/dsh-subagent-lite/stargazers
[issues-shield]: https://img.shields.io/github/issues/binggan23/dsh-subagent-lite.svg?style=flat-square
[issues-url]: https://github.com/binggan23/dsh-subagent-lite/issues
[check-shield]: https://github.com/binggan23/dsh-subagent-lite/actions/workflows/check.yml/badge.svg?branch=dev
[check-url]: https://github.com/binggan23/dsh-subagent-lite/actions/workflows/check.yml
[license-shield]: https://img.shields.io/badge/license-MIT--NC-4D6BFE?style=flat-square
[license-url]: https://github.com/binggan23/dsh-subagent-lite/blob/dev/LICENSE
