# 兼容性与发布检查表

适用：DSH 0.4 **全系列**（含 `0.4.0` 的 alpha/rc 预发布版）。`package.json` 声明 `engines.dsh = ">=0.4.0-0 <0.5.0-0"`。
`0.4.0-rc.2` 属于该范围，已实测装载；其余 0.4.x 版本仍需按清单补测后才能宣称全系列通过。

填表方式：结果列写 ✅ / ❌ + 日期。任何「应出现现象」没出现，该项失败。
「需要的条件」为空 = 现在就能跑。

## AI进行

| 编号 | 内容 | 目的 | 步骤 | 应出现现象 | 需要的条件（含授权） | 结果 |
|---|---|---|---|---|---|---|
| A1 | 版本范围矩阵 | 证明 manifest 的 `engines.dsh` 判定正确 | `npm run verify:compat -- --dsh <DSH 安装目录>` | 0.4 全系列接受（含 0.4.0-alpha.1、0.4.0-rc.2、0.4.1-alpha.2、0.4.9、0.4.10）；0.3.9、0.5.0-rc.1、0.5.0 拒绝 | 无 | 已跑：10/10 ✅ |
| A2 | 行为回归 | 证明全部测试通过 | `npm test` | 全部通过，0 失败 | 无 | 已跑：465/465 ✅ |
| A3 | 端到端验收 | 证明 30 个场景通过且证据可复现 | `npm run acceptance`（连跑两次） | 30 通过 0 失败；未验证项带原因；两次证据字节一致 | 无 | 已跑 ✅ |
| A4 | 客户端入口语法 | 证明 `client.js` 可解析 | `node --check client.js` | 退出码 0 | 无 | 已跑 ✅ |
| A5 | 真机启动与工具替换 | 证明插件能装起来并接管创建入口 | 建临时 profile（如 `/tmp/lite-verify`）→ 装 bundle → 启动 Web | 插件出现在列表；`Agent`/`AgentControl` 可见；原生 `subagent`/`subagent_fork` 对 Lead 不可见 | 授权：装临时 profile | ✅ 2027-01-02（临时 profile，0.4.0-rc.2；见「临时实测记录」） |
| A6 | 停用/重启用/卸载 | 证明停用流程安全且原生入口恢复 | 在临时 profile 依次禁用、启用、卸载 | 停止接单、冻结排队、可控执行停止并保留归属；卸载后原生入口恢复；重复启停无重复注册 | 授权：装临时 profile | ✅ 2027-01-02（补测）：禁用后 state 404（停止接单）；排队的 d-2 冻结为 `plugin-stopped`，运行中的 d-1 `running→stopping→failed`（aborted）且 task-1 仍 `in_progress`、owner=agent-1（保留归属）；重新启用后仍保持 frozen 待 Lead 确认；卸载后原生入口恢复；两轮启停无重复注册 |
| A7 | Spawn 冷恢复失败关闭 | 证明卸载后 Spawn 子会话不会以更宽权限恢复 | 卸载后从原生消息续聊一个 Spawn 子会话 | 恢复被拒绝（`NOT_RESUMABLE`），没有以更宽权限启动 | 授权：装临时 profile | ✅ 2027-01-02：原生 `send_message` 拒绝（`subagent "…" is unavailable`，`SubagentError NOT_RESUMABLE`）；无新执行、无更宽启动 |
| A8 | 存储损坏保护 | 证明旧数据不被覆盖、不自动启动 | 写坏存储域版本/记录后启用 | 打开失败；旧数据不变；不自动启动；原生入口不变 | 授权：装临时 profile | ✅ 2027-01-02：`invalid-record`、`read_only:true`/`degraded`、记录字节未变、无自动启动、原生 `subagent`/`subagent_fork` 完整保留 |
| A9 | 其他 0.4.x 版本补测 | 证明清单在各 0.4.x 版本都成立 | 用可获得的另一个 0.4.x（如 `0.4.1-alpha.2` 或将来正式版）安装，重跑 A1–A8 | 与 A1–A8 的应出现现象一致 | 人类提供：另一 0.4.x 的安装路径 + 授权临时 profile | ❌ 待补：2027-01-02 可获得的 0.4.x 版本在本机只有 `0.4.0-rc.2`（npm `latest`/`next` 同为 rc.2，`alpha` 为 0.4.1-alpha.2 未安装）；已实测的那一版见 A5–A8、A11–A13 |
| A10 | 真实浏览器界面 | 证明面板与设置页可用、无越权、可访问 | 在真实客户端打开侧栏面板和设置页；切主题、窄屏、键盘、触屏、读屏、200% 缩放、中英文 | 两个入口独立；不出现无权项目的计数/动作；焦点可回；对比度达标；不影响宿主全局样式 | 人类提供：可用的浏览器控制（截图/键盘/触屏） + 授权临时 profile | ✅ 2027-01-02（补测）：侧栏面板与设置页独立可用；深色主题、窄屏、200% 缩放、焦点回退、对比度（最低 8.06:1）通过；粗指针（`pointer:coarse`）下 Lite 控件 min-height 44px；控件均有可访问名称（aria-label/文本）；中英文切换后显示 `Subagent delegations` / `Subagent Lite` 且设置项为英文；未带 cookie 时 state/action 均 401（无越权数据）；Lite 样式全部 `.dsl-root` 作用域、无 pageerror |
| A11 | 真实模型走查 | 证明 Lead 真按新指引派单、角色限制真生效 | 让 Lead 用 `Agent` 派一份只读角色任务 | Lead 调 `Agent` 而不是隐藏工具；只读角色写不了文件；结果只通知一次 | 人类提供：模型凭据 + 授权临时 profile | ✅ 2027-01-02（修复后临时 profile 复测）：显式 `tools: [read, glob, grep]` 只读角色可用，`captured.tools=["glob","grep","read"]`；子代理读到 `guard.txt`，无写工具、未创建 `denied.txt`；结果 `notification: received` 一次 |
| A12 | Teams 认领/中断时序 | 证明真实 Teams 时序下人机不串 | 建带依赖的任务让 Lead 派单；中途请求停止 | 先认领后开工；停止中仍占名额；结束证据到达前不归还 | 人类提供：Teams 可用的临时 profile + 模型凭据 | ✅ 2027-01-02（修复后临时 profile 复测）：task-2 因依赖未就绪 `ready=false`；`task_id=task-1` 派单后先认领（rev2 `in_progress`，owner=agent-1）再开工；stop 后 `running→stopping→failed→closed→in-retention`，归属保留、未提前归还 |
| A13 | Fork 缺口复现 ⛔ | 确认 B1 剩余的 Fork 缺口 | 卸载插件后从原生历史续聊一个 **Fork** 子会话 | 以父级 preset 恢复（比角色更宽）——已知缺口；记录并交人类判定 | 授权：装临时 profile | ✅ 2027-01-02（按预期复现）：卸载后 `send_message` 成功续聊，子会话头 `agentPreset: "standard"`（父级 preset，比角色更宽）；记录 `preset.state: "fork-gap"` |

## 人类进行（只有这些）

| 编号 | 内容 | 目的 | 步骤 | 应出现现象 | 结果 |
|---|---|---|---|---|---|
| H1 | 提供环境 | 让 AI 能跑 A9–A12 | 给另一 0.4.x 版本的安装路径；给浏览器控制；给模型凭据；授权临时 profile | AI 能开始跑 A9–A12 | ✅ 2027-01-02（浏览器控制、模型凭据、临时 profile 均已跑通；另一个 0.4.x 版本尚未提供，见 A9） |
| H2 | 发布判定 | 决定能否放行 | 看结果表：未验证项、Fork 缺口（A13）、任何 ❌ | 全部 ✅ 才放行；有未验证项或 Fork 缺口 = 阻断 | |
| H3 | 复核签字 | 对结论负责 | 签名 + 日期 + 宿主版本 | 记录在下方 | |

签字：____________　日期：____________　宿主版本：____________

## 2027-01-02 临时实测记录（研究环境，非验收）

只在 `/tmp` 下做，正式 profile（`~/.dsh`）与 3080 端口的 Web 未改动。

- 宿主：`DSH 0.4.0-rc.2`（在 0.4 全系列范围内）。`DSH_HOME=/tmp/lite-verify` 建临时 profile `lite-verify`，用 `dsh plugin --profile lite-verify add /home/cookie/dsh-subagent-lite` 安装；当时 manifest 仍是旧的 `>=0.4.0 <0.5.0-0`，所以只在**临时 profile** 内加了精确版本豁免（未申请全局豁免、未改 manifest）。现行区间 `>=0.4.0-0 <0.5.0-0` 已接纳 rc.2，**不再需要该豁免**。Web 起在 `--port 3099`。
- 模型走查：临时 profile 复制了本机 `wk` 路由与凭据（只在 `/tmp` 的临时副本内），Lead 用 `deepseek-v4.1-flash`。
- 证据落点（均在 `/tmp`，属临时物）：宿主日志 `/tmp/lite-verify-web.log`、会话/委派存储 `/tmp/lite-verify/storages/subagent_lite/`、截图 `/tmp/a10-*.png` 与 `/tmp/shot-*.png`、验证用补丁副本 `/tmp/lite-plugin-test`。临时凭据副本已删除，正式 profile 未被触碰。

### 阻断缺陷（A11/A12 暴露）：真实宿主上角色工具授权为空

现象：`AgentControl roles` 把任何显式 `tools: [...]` 的角色判为 `invalid`（「Tool "bash" is not a known host tool」）；`tools: all`/继承型角色虽可用，但子代理被拒绝**所有**业务工具（`Tool 'read' is not allowed by role 'readonly-check'`），委派记录里 `role.captured.tools = []`。

根因：`src/host/plugin.js` 的 `roleFacts()` 调用 `ctx.tools.getAll()` 时没有传 Agent 作用域；`src/host/enforcement.js` 的 `toolNamesNow()` 也一样。真实宿主里业务工具挂在 **agent preset** 的作用域上，无参 `getAll()` 只读 unscoped root，返回空。fake host 的 `getAll()` 忽略作用域并返回整个注册表，所以 T10 测试看不出。

验证：在临时副本 `/tmp/lite-plugin-test` 把两处改为 `tools.getAll(caller.agent)` / `tools.getAll(agent)` 后，`roles` 全部恢复可用（除管理工具 `Agent` 外），子代理 `captured.tools` 充实为 26 个业务工具，只读角色可正常读文件。

**已修复并在临时 profile 复测通过（2027-01-02）**：仓库已按此修复 —— `roleFacts()` 与 `enforcement` 的 `toolNamesNow()` 改为传入 Agent 作用域；面板/信任/roles 等无调用者路径从同项目 live agent 取作用域，取不到时显式报「host tool scope is unavailable」而不是静默返回空；fake host 的 `tools.getAll(scope)` 也改为按作用域过滤（无 scope 视为空），并加了 `tests/t12-tool-scope.test.js` 回归（未修复时 3 项失败、修复后通过）。提交 `5eade4d`、`7fa2348`、`2754262`。复测（临时 profile，0.4.0-rc.2）：显式 `tools` 角色恢复可用，`captured.tools` 非空（只读角色 = `["glob","grep","read"]`），只读子代理能读不能写，A11/A12 已改为 ✅。

### A9 待补的原因

2027-01-02 本机只装了 `0.4.0-rc.2`；npm 上并行可得的另一个版本是 `0.4.1-alpha.2`（`alpha` 标签），未安装。要宣称「0.4 全系列通过」而不是「某个 0.4.x 通过」，需再装至少一个其他 0.4.x 复跑 A1–A8。
