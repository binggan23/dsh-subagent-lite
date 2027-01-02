# dsh-subagent-lite

[![贡献者][contributors-shield]][contributors-url]
[![分支][forks-shield]][forks-url]
[![星标][stars-shield]][stars-url]
[![议题][issues-shield]][issues-url]
[![检查][check-shield]][check-url]
[![许可][license-shield]][license-url]
[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

[![Logo](assets/readme/hero.svg)](https://github.com/binggan23/dsh-subagent-lite)

### 为 DeepSeek Harness 子智能体提供可靠的委派层

每项工作都有角色、队列位置，以及可核对的结果。
[**DSH 开发者文档 »**](https://deepseek-harness.github.io/deepseek-harness/guide/quickstart)

[English](README.md) · [报告问题][issues-url] · [提出新特性][issues-url]

本 README 面向安装与使用。

## 目录

- [上手指南](#上手指南)
  - [开发前的配置要求](#开发前的配置要求)
  - [安装步骤](#安装步骤)
- [第一次委派](#第一次委派)
- [文件目录说明](#文件目录说明)
- [开发的架构](#开发的架构)
- [部署](#部署)
- [使用到的框架](#使用到的框架)
- [贡献者](#贡献者)
- [版本控制](#版本控制)
- [版权说明](#版权说明)
- [鸣谢](#鸣谢)

## 上手指南

DSH 负责智能体树、子会话、执行名额、消息和 Teams 看板。这个组合包在其上增加受管层：`Agent` 创建一份委派，`AgentControl` 查询和管理它。

### 开发前的配置要求

- DSH `0.4.x`（`engines.dsh`：`>=0.4.0-0 <0.5.0-0`）
- Node.js 24
- 无运行时依赖，无构建步骤

### 安装步骤

```sh
dsh plugin --profile web add https://github.com/binggan23/dsh-subagent-lite.git
```

patch 会插入一条 `subagent-lite` 行。先只读验证组合结果，不启动：

```sh
dsh --profile web --dump-config
```

也可以走界面：**插件 → 添加插件 → 粘贴仓库地址 → 安装**。

本包是纯 ESM，没有 `prepare` 脚本，因此安装时不需要 `allowBuilds` 授权。

## 第一次委派

受管模式下，`Agent` 是唯一的创建入口。

```js
Agent({
  role: 'general-purpose',
  lifetime: 'temporary',
  task: '检查登录流程，只报告可以具体复现的回归问题。',
})
```

回执会给出树内稳定的委派编号 `delegation_id`（`d-1`、`d-2`……）。先查真实状态，再判断是否已有子会话：

```js
AgentControl({ action: 'status', delegation_id: 'd-1' })
```

委派编号不是成员名、执行编号、子会话编号，也不是 Teams 的 `task_id`。排队中的请求在宿主创建前不会显示这些身份。

### 等待状态

| 状态 | 含义 | 子会话 |
| --- | --- | --- |
| `waiting-dependency` | 绑定的任务尚未就绪；不占名额。 | 未创建 |
| `waiting-capacity` | 已就绪但树内名额已满；进入每棵树的 FIFO。 | 未创建 |
| `running` | 正在以本次捕获的角色权限执行。 | 已存在 |
| `stopping` | 已请求停止但无结束证据；名额与归属保留。 | 已存在 |
| `waiting-lead` | 子智能体交还控制权并提出问题。 | 已存在 |
| `needs-review` | 结果已返回；需要验收或结案。 | 若已创建则存在 |

## 文件目录说明

```text
.
├── index.js              宿主入口：导出 apply/inject
├── client.js             浏览器半边：面板 + 设置页（模块加载器格式）
├── cordis.patch.yml      组合包 patch：插入 subagent-lite 行
├── icon.svg              插件图标
├── package.json          dsh.bundle 与 dsh.client 清单
├── locale/               中英文展示元数据
├── src/
│   ├── core/             委派、队列、角色、保留期、Watchdog
│   ├── host/             DSH 适配：工具、强制约束、存储、UI 路由
│   └── shared/           摘要与文本工具
├── scripts/              兼容性、验收与测量闸门
├── tests/                node:test 套件 + fake host
├── docs/
│   ├── spec.md           行为契约（唯一权威）
│   ├── DETAIL.md         插件详情页
│   ├── acceptance/       场景证据与测量结果
│   ├── design/           架构、生命周期、调度、界面、兼容性
│   └── adr/              决策 0001–0010
├── assets/readme/        README 首图
├── DESIGN.md             界面方向
├── GLOSSARY.md           领域词汇
└── AGENTS.md             仓库约定
```

## 开发的架构

两个模型工具，一个状态所有者：

- **`Agent`** 先校验角色、信任、模型、任务和能力，持久化委派，再请求宿主创建子智能体。
- **`AgentControl`** 覆盖 `roles`、`status`、`result`、`cancel`、`stop`、`resume`、`handoff`、`accept`、`close`。
- 原生 `send_message`、`list_agents`、`wait_agent` 与 `team_task_*` 继续负责实时通信和看板。

每棵根树有自己的持久化就绪 FIFO，新委派与冷恢复共享。委派、会话、执行、子会话和 Teams 任务是彼此分离的身份。每个外部动作都先持久化意图、再写结果，因此结果不明的写入会被报告为未知，而不是盲目重试。

完整契约保存在仓库的 `dev` 分支上。

## 部署

角色是 Markdown 文件。在项目中创建 `.dsh/agents_lite/reviewer.md`：

```markdown
---
name: reviewer
description: Review a change and point out regressions with verification steps.
tools: [read, grep]
skills: [code-review]
max_steps: 12
---

先确认任务范围，再检查受影响的调用方。
```

项目角色需要用户信任后才生效；受信任的项目角色会整份替代同名用户角色。内置 `general-purpose` 不能被覆盖。角色正文追加到宿主指令之后，不会替换宿主指令。

安装后重启 profile 使 patch 生效。卸载：

```sh
dsh plugin --profile web remove dsh-subagent-lite
```

## 使用到的框架

- [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/) —— 宿主运行时、智能体树、存储、Teams 看板
- [Cordis](https://github.com/cordisjs/cordis) —— 插件与生命周期框架
- [Node.js](https://nodejs.org) —— 内置 `node:test` 运行器，无第三方运行时依赖

## 贡献者

欢迎贡献。

1. Fork 本项目
2. 从 `main` 创建分支（`git checkout -b feature/AmazingFeature origin/main`）
3. 提交改动（`git commit -m 'feat: add some feature'`）
4. 推送分支（`git push origin feature/AmazingFeature`）
5. 向 `main` 分支发起 Pull Request

提 PR 前先跑仓库闸门：

```sh
npm run check       # 测试、客户端语法、兼容性清单
npm run acceptance  # 场景闸门与已提交证据
```

## 版本控制

项目使用 Git 进行版本管理，标签标记已发布版本。组合包通过 `engines.dsh` 声明兼容范围，安装时会拒绝范围外的宿主。

## 版权说明

本项目采用 [MIT 非商业许可](LICENSE)：可自由使用、修改与分发，包括不以商业利益或付费再分发为主要目的的商业场景；商业使用需另行取得书面授权。

## 鸣谢

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) —— 本插件所扩展的宿主运行时，其[开发者文档](https://deepseek-harness.github.io/deepseek-harness/guide/quickstart)为插件 API 的权威依据
- [Cordis](https://github.com/cordisjs/cordis) —— 承载本组合包的插件生命周期与组合框架
- [Node.js](https://nodejs.org) —— 内置 `node:test` 运行器；插件无运行时依赖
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
