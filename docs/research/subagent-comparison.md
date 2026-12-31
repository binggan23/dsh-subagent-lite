# 子智能体插件外部对照（首轮 · 事实笔记）

> 2026-12-30。对照项目公开文档与本机 DSH 0.4.0-rc.2 的接口。仅记录事实与局限，不代表产品决策。

## 1. 参考项目：pi-subagents-lite（pi 生态，不是 DSH）

来源：[pi-subagents-lite 项目文档](https://github.com/AlexParamonov/pi-subagents-lite)。它运行在 pi 中，不能直接当作 DSH 插件安装。

| 轴 | 事实（README 原意） |
| --- | --- |
| 角色 | 自定义 agent 类型 = Markdown 文件（`.pi/agents/`、`.agents/agents/`、`~/.pi/agent/agents/`，优先级 project > shared > global > built-in），frontmatter 可配 `tools`/`exclude_tools`、`extensions`、`skills`、`model`、`thinking`、`max_turns`、`hidden`、`output_transcript` 等；内置 `general-purpose` 与 `Explore`；子代理不能再派子代理。 |
| 调度 | 四个工具 `Agent` / `StopAgent` / `MessageAgent` / `AgentStatus`；前台/后台（`run_in_background`），后台完成时通知父代理；并发按 default / per-provider / per-model 上限排队；运行中可 steer，已 settled 可 continue；`worktree_path` 支持跨仓工作目录；watchdog（`toolTimeoutMinutes` / `idleTimeoutMinutes`，默认各 45 分钟）。 |
| 回收 | 在支持的平台上，运行结束或会话销毁时，尝试按 `PI_SESSION_ID` 清理子代理 `bash` 留下的后台进程；已结束代理在条件满足时可继续对话。清理进程不能等同于删除 DSH 子会话。 |

## 2. DSH 侧：本机已核实的边界

通过 Cordis Inspect 核对 `Runtime.getVersion`、`subagents`、`agentTeams`、`subagent/end`。下列行号相对于本机对应版本的 `@deepseek-ai` 包，便于升级后复核：

- [dsh-subagent](https://www.npmjs.com/package/@deepseek-ai/dsh-subagent/v/0.4.0-rc.2)：`src/child-agent.ts:160–183`、`src/index.ts:630–637`。子会话可沿用父预设；Spawn 可另选预设，Fork 不能另选。`README.md:149–155`：冷恢复使用已保存的预设标识和当时注册的定义，不保证冻结旧版本。
- 同包 `src/activation.ts:14–39`、`src/manager.ts:1301–1342`、`README.md:51–63`：整棵树共享并发上限；满载拒绝，不自动排队。清理执行句柄后释放名额，再发结束事件。事件同时有 `runId` 和子会话 `id`；一次执行结束不等于会话消失。
- [dsh-tool-subagent](https://www.npmjs.com/package/@deepseek-ai/dsh-tool-subagent/v/0.4.0-rc.2) `README.md:58–81`：原生委派工具可配置预设白名单、深度与模型选择。调用底层服务时不能假定工具层的所有限制已自动沿用。
- [dsh-agent-team](https://www.npmjs.com/package/@deepseek-ai/dsh-agent-team/v/0.4.0-rc.2) `src/task-board.ts:124–162,192–206`、`README.md:71–83,201`：任务有负责人、版本与依赖，没有角色字段。任务就绪不会唤醒成员；执行失败或中断不会归还任务。写入范围只用于提示。
- [dsh-tools](https://www.npmjs.com/package/@deepseek-ai/dsh-tools/v/0.4.0-rc.2) `README.md:91–95`：`restrict` 限制继承的工具，不覆盖本作用域直接注册的工具；`guard` 可在执行时拒绝。工具过滤本身不提供文件系统隔离。

## 3. DSH 社区同类插件

候选来自第三方索引 [2BingLing/dsh-market](https://github.com/2BingLing/dsh-market)。仅索引的信息不能视为已验证的项目能力；表中的「无」代表本次未核实到该项，不代表一定不支持。

| 插件（来源） | 角色 | 调度 | 回收 |
| --- | --- | --- | --- |
| [dsh-subagents](https://github.com/ZoriaSoft/dsh-subagents)（README 已读） | 每个 Markdown 角色注册一个工具（`agent_reviewer` 等），支持模型路由、外部 CLI、技能预加载和模型角色的工具白名单 | 模型角色默认后台；CLI 角色前台且共享 `maxConcurrentCli`（默认 3） | 未涉及 |
| [dsh-plugin-yet-another-subagent](https://github.com/HuanLinOTO/dsh-plugin-yet-another-subagent)（仅索引，main 分支 README 404） | 可配置 profile 系统，单 `subagent` 工具 + `profile` 参数，带 Web 设置与子代理树 | 索引称有实时进度；细节未核 | 未核 |
| [dsh-subagent-team](https://github.com/xuqingsakura/dsh-subagent-team)（README 已读） | 角色工具（`team_read` / `team_write` / `team_code_write` / `team_code_review` …）+ 事件驱动团队运行时（建队、成员、任务依赖、邮箱、自动调度） | `continuable`、每角色 `maxTokens`、预算与外部并发槽、后台并行 | 未涉及 |
| [dsh-subagent-concurrency-limit](https://github.com/blauerberg/dsh-subagent-concurrency-limit)（README 已读） | 无 | 进程级共享池：根派发 FIFO 等待，嵌套派发拿不到许可立即失败，`queueTimeoutMs`（默认 300000）；许可在 idle / 完成 / Agent 销毁 / 失败时释放 | 只做许可释放，不做会话回收 |
| [dsh-subagent-governor](https://github.com/zhengjy273/dsh-subagent-governor)（README 已读） | 无 | 总量闸：存活+已结束默认 `maxTotal=12`，超限 `ask`/`deny`，可联动下调内置活跃上限；不改原生 `subagent` 工具 | 复用闸：按相似度要求复用旧子代理（`reuse_subagent`）；总量闸本质是累计配额 |
| [dsh-subagent-reaper](https://github.com/belldandy114/dsh-subagent-reaper)（README 已读） | 无 | 无 | 页头按钮列出当前会话直接子代理并删除（含后代、会话产物目录），明确不可恢复；需处理 live 摘除、flush 顺序与"已回收"名单 |
| [dsh-plugin-subagent-clean](https://github.com/huajiao1998/dsh-plugin-subagent-clean)（仅索引） | 无 | 无 | 删子代理会话，并把父会话日志里残留的目录行"原位退休"，附网页一键清理面板 |
| [dsh-pi-subagent](https://github.com/A1311981684/dsh-pi-subagent)（README 已读） | 无 | 把本地 Pi 作为 out-of-process 子代理（自有 `pi` 工具）；带 `--session-id` 可续；同一 session 并发调用会报 `already running`；Pi 自己的 session 文件不清理 | 无 |
| [dsh-subagent-bridge](https://github.com/Dogtiti/dsh-subagent-bridge)（仅索引） | Codex ↔ DSH 通过 loopback MCP 互派，不是角色/调度/回收插件 | — | — |
| [dsh-team](https://github.com/huxint/dsh-team)（README 已读） | 原生 Agent Teams 的三维可视化外壳，明确"不重复维护自定义 team 工具"，只注册只读投影 | — | — |

## 4. 对比结论与局限

Markdown 角色、限流排队和会话清理各有现成方案，不能单独作为独有卖点。比较时要区分独立团队运行时与原生 Agent Teams，也要区分清理进程、释放并发名额、归还看板任务与删除会话。以上为文档与本机接口、源码核查，未安装或运行社区插件，未验证它们与本机版本兼容，不据此断言市场没有其他同类实现。
