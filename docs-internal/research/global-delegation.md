# 全局委派与子会话回收：原生能力边界

核查基线：2026-12-30，DSH Web `0.4.0-rc.2`，Cordis Inspect 的 `subagents`、`agentTeams`、`workspaceRegistry` 及本机同版 `@deepseek-ai` 包。以下为审阅结果，不是产品决策；没有执行删除或修改运行时。

## 1. 能否在启动前排队？

| 路径 | 能确认的行为 | 证据（包内路径） |
| --- | --- | --- |
| 原生 `subagent`、`subagent_fork` 工具 | 工具调用经过派发前检查，执行时才调用 `startActivation`。工具级检查可放行、拒绝、取消或询问；它本身不提供可恢复的排队单。 | `dsh-tools/src/pipeline.ts:305–342`；`dsh-tool-subagent/src/index.ts:332–350` |
| 其他插件直接调用 `ctx.subagents.startActivation` | 不需要经过上述工具管道。在本版公开的子智能体服务与事件中未找到覆盖全部调用的创建前准入钩子。 | `dsh-subagent/src/index.ts:118–144,234–252`；`src/manager.ts:924–934` |
| 向已有成员发送消息 | 经工具的消息可在工具层检查；直接调用服务不一定经过工具层。向驻留成员发消息和唤醒已释放的成员不同，后者会重新竞争名额。 | `dsh-subagent/README.md:51–63,89–91`；`src/manager.ts:1412,1492–1507` |
| 原生 Teams | 任务操作由 `agentTeams` 管理，任务负责人是成员身份，不是某次执行。任务就绪本身不创建或唤醒成员。 | `dsh-agent-team/README.md:65–83`；`src/task-board.ts:124–162,192–206` |

原生按根智能体树共享容量。预留名额失败时直接抛出 `ACTIVATION_LIMIT_REACHED`，不会先生成一个可观察的执行。消息的队列不是等待创建子智能体的队列。见 `dsh-subagent/src/activation.ts:14–39`、`src/manager.ts:924–934`、`README.md:51–63`。

## 2. 能否通过事件接管全部执行？

- `subagent/start` 是发布通知，不是准入请求。启动先预留名额、建立执行并登记驻留成员，再发送事件；此时不能用事件返回值让本次创建改为排队。对于本地新建执行，初始任务消息的接收还在后面。见 `dsh-subagent/src/index.ts:126–143`、`src/manager.ts:436–462,924–934,1101–1142`。
- `subagent/end` 在清理、释放名额之后发布，带有执行标识 `runId`、子会话标识 `id` 和结束原因。它不表示 Lead 已审查成果，也不代表团队任务已完成。见 `dsh-subagent/src/types.ts:99–126`、`src/manager.ts:1327–1341`。
- **为继续工作而冷恢复**会占用名额并发布执行事件；只有**为记录模型选择而进行的维护恢复**不占名额、也不发送这对事件。见 `dsh-subagent/src/manager.ts:698–701,733,928–930,1142,1333–1335,1412,1506`。
- 作用域内能观察到一次执行，不等于已有权限干预它。原生中断要求相应权限，接收中断请求不等于执行已停止；已收但尚未领取的输入可能保留。见 `dsh-tool-subagent-control/README.md:43–51` 和 `subagents.interrupt` 的实时接口说明。

## 3. 能否单独永久删除临时子会话？

- `workspaceRegistry.deleteSession` 明确拒绝删除创建者会话仍存在的子会话，报 `WorkspaceSessionDeleteOriginError`。创建者是否正在运行不是判断条件。允许删除的根会话还会连同其子智能体与侧对话后代一同删除，不能用删除根会话代替清理单个成员。见 `dsh-workspace/src/index.ts:757–790`、`README.md:104,134`。
- 父会话的成员目录通过追加 `subagent/catalog` 记录形成；该投影没有相应的删除分支。团队任务中的负责人也独立存储。移除底层数据不等于同步修复这些引用。见 `dsh-subagent/src/catalog.ts:129–159`、`dsh-agent-team/src/task-board.ts:150–161,182–206`。
- `sessionPersistence.reserveDeletion` 的契约是取得存储删除所需的写锁，不是安全移除智能体树成员。清理工作区的会话头索引、关联、归档与置顶信息由另一个服务负责。见 `dsh-session-persistence/src/index.ts:373–388`、`dsh-workspace/src/index.ts:886–913`。
- [dsh-subagent-reaper 的项目说明](https://github.com/belldandy114/dsh-subagent-reaper)描述了直接清理存储并额外维护隐藏名单的做法。它不代表当前 DSH 提供了安全删除单个子会话的原生契约；本次未安装或执行该插件。

## 4. 失败、看板与 Lead 的步数

- 原生委派工具包含名称、描述、任务、可选预设和模型参数，没有声明临时或长期的专用字段。调用后返回的是已启动的成员名，不是排队凭据。见 `dsh-tool-subagent/src/index.ts:227–277,332–350`。
- 原生模型重试可以在同一步内继续，请求尝试失败不等于子执行结束。Lead 的 `step/end` 在一步退出时记录，包括异常退出；同一步的并行工具不应各自算成一步。见 `dsh-agent-loop/src/agent.ts:337–381,554–568`。
- 原生 `delivery: parent` 尝试向仍在线的直接父智能体发送结束通知，不保证投递给整个树的 Lead。已记录的本地错误可附带错误码和 HTTP 状态，不转发原始响应体，某些失败没有诊断。`subagent/end` 是另一条事件，不保证附带上述诊断。见 `dsh-subagent/src/manager.ts:1327–1367`、`src/activation.ts:183–214`、`src/continuation-messages.ts:141–174`。
- 原生 Teams 的 `release` 只适用于进行中的任务，由负责人或 Lead 授权，逐个任务进行版本校验，解除负责人并将状态改回 `pending`。释放多个任务不是一次原子操作。依赖就绪不自动启动成员。见 `dsh-agent-team/src/task-board.ts:124–162`、`README.md:71–83`。
- 原生 Fork 在实际请求创建时计算历史边界，排除当时尚在进行的整个步骤。若将调用延迟到队列出队时，父会话历史可能已经不同；原生启动参数没有供调用者传入旧截点的字段。见 `dsh-subagent/src/manager.ts:368–374,397–400`、`src/types.ts:150–195`。
- 本机挂载了 `include:llm-retry`。模型路由的 `normal` 策略默认最多追加 5 次符合条件的重试，`always` 策略没有固定次数上限。未确认每个路由的实际覆盖值；不能拿固定次数当执行终局。见 `dsh-llm/src/retry-policy.ts:15–59`、`dsh-llm-retry/src/index.ts:191–248`。

## 5. 借鉴 Skills 的范围

- 原生文件系统 Skills 从最近包含 `.git` 的祖先目录（找不到则用当前目录）定位项目。默认优先级为项目 `.dsh/skills`、项目 `.agents/skills`、自定义目录、用户 DSH 目录、用户 Agents 目录、随包目录。见 `dsh-skill-filesystem/README.zh.md:42–56`、`src/index.ts:353–379` 和 `dsh-skill/src/index.ts:842–846`。
- 原生目录与正文分开更新，加载时获取当前正文；项目目录发现阶段未见逐项目确认。这里的目录优先级和监听机制不等于为项目角色授予工具权限。见 `dsh-skill/README.zh.md:94–102`、`dsh-tool-skill/README.md:86`。角色路径与信任策略仍是设计问题，不是 DSH 已经规定的角色行为。

## 6. 创建、排队与原生任务板

- 原生 `send_message` 需要可寻址的成员，`list_agents` 显示可继续的成员，不列出尚未创建的委派。中断本地成员表示接受中断请求，不代表已经释放名额。见 `dsh-tool-subagent-control/README.md:43–62`。
- 本地创建先提交首条消息，再登记父级目录并确认接纳。Teams 的指定负责人必须是 Lead 或可发现的可继续成员。因此，排队委派不是原生负责人，`subagent/start` 事件也不保证此时能转派。创建成功本身不等于领到任务。见 `dsh-subagent/src/manager.ts:459–473,1532–1535`、`dsh-agent-team/src/task-board.ts:192–206,235–241`。
- 原生 Teams 的模型指引中有字面量 `subagent` 和 `subagent_fork`。只隐藏工具并不保证这段指引同步变化，后续须在真实工具清单和模型上下文中核验。见 `dsh-tool-agent-team/src/index.ts:27–34`。
- 原生的父级结果投递与调用方等待结果是两种路径。不能把前台等待和后台自动通知简单叠加。见 `dsh-subagent/README.md:61–63`。工具开销应比较同一配置下首次请求、角色发现和完整委派的实际成本；本轮未实现，未测 Token。

## 7. 前端接入边界

- 当前 Web Client 的 `Slots.listSubTree` 已确认 `plugins.bundle.config` 可用，按自己的包名挂载在插件页；`plugins.item` 用于官方入口，不要覆盖 `subagent`。原生 Subagent 设置已有深度、容量和模型选择。见 `dsh-client-ui-plugin-manager/README.md:98–106`、`dsh-client-ui-settings-subagent/README.md:26–32`。
- 原生子智能体视图读取会话目录，使用真实子会话身份。尚未启动的排队委派没有对应行；从 Lite 活动列表逻辑回收也不会删掉原生历史。见 `dsh-client-ui-subagent/README.md:28,44,66,128`。
- 原生会话面板文档区分静态分区与动态活动。文档给出 `sessionPanelActivities` 注册方式，但本次 Client Service 检查未列出该服务，不能仅凭源码认定第三方插件一定可用。已确认存在 `conversation.composer.dock` 与 `conversation.session.panel.section` 插槽。见 `dsh-client-ui-session-panel/README.md:50–64`。未安装插件或做浏览器界面测试。
- DSH 自带 `dsh-doc` 的 `references/practices.md:31–39`、`references/ui-plugin.md:9–13` 要求沿用宿主主题变量、语言、布局与交互规范，不能直接依赖内部客户端组件包或修改其他组件的 DOM。`references/user-actions.md:5–11` 将授权确认保留给用户。

## 8. 第四轮补充：全局面板、双工具与三类等待

- 本机 Web `0.4.0-rc.2` 的实时 `sidebar.panellist` 和 `settings.section` 插槽均可用。`panelList` 是侧栏导航容器的样式名；全局图标用 `sidebar.panellist`，同 ID 的 `main` 提供主视图。原生常规入口默认展示，但用户可以移到“更多”；只有 `plugins` 被特殊固定。见 `dsh-client-ui-sidebar/src/client/SidebarRoot.tsx:376–406`、`src/client/panel-pins.ts:5,31`、`README.md:42–46`，以及 `dsh-client-ui-layout/README.md:36`。
- `settings.section` 注册设置导航。符合归属匹配且没有单独表单时，插件管理页还能复用同一设置内容。见 `dsh-client-ui-plugin-manager/README.md:118`。这里不需要绑定构建产物的 CSS 类名或覆盖官方入口。
- 两个新增模型工具足以表达操作，并非仅靠两个工具就能实现调度。原生 `delivery: caller` 提供结果承诺，`parent` 提供后台通知；前台工具如何在等待依赖时避免阻塞 Lead 是产品决策。关联动作可用 `action` 合并，用户授权不能交给模型。见 `dsh-subagent/src/types.ts:35–73` 和 `dsh-doc/references/user-actions.md:5–11`。
- 原生消息投递在未驻留时先恢复目标，再接收消息；驻留时可直接接收。受控入口可将明确的恢复容量不足转为待投递，不应把已接收或结果不确定的消息当成未投递重发。用户界面或第三方直接调用原生服务的路径不因此自动经过 Lite。见 `dsh-subagent/src/manager.ts:1392–1426`。
- 看板 `ready` 是前置任务状态推导值。上游完成可以使本任务就绪而无需修改本任务版本；目标任务自身的改派、编辑、撤销仍须复核。见 `dsh-agent-team/src/task-view.ts:16–24,46–57`、`src/journal.ts:57–72`。
- 原生 Skills 区分模型可调用的目录和正文加载，二者都检查调用资格；角色预加载不能放宽原生限制。见 `dsh-tool-skill/src/index.ts:183–207,251–264`。

## 9. 第六轮核查：耐久性、监控和停用

基线仍为本机 Web `0.4.0-rc.2`。以下是只读核查，不是实际断电、误杀、重启或卸载测试。

- **存储。** 运行时 `Service.listService(storage)` 和 `Config.listConfigs(@deepseek-ai/dsh-storage-domain)` 确认宿主提供存储服务和存储域。域记录可版本化并按模式校验；域内写操作串行，后端确认后才发布。若持久化结果为 `unknown-state`，域会隔离读写，需要重新打开再核对。不能把一次域写入等同于和子智能体启动、看板更新共同提交。见 `dsh-storage-domain/README.md:28–36,71–94`、`src/domain.ts:282–306`、`src/index.ts:217–236`。官方 `dsh-doc/references/practices.md:17–28` 不建议普通插件自造会话事件类型。
- **时间信号。** 工具调用记录先于审批和派发，并行结果按模型顺序提交；记录间隔不等于工具实际耗时。`tools/execute` 可观察派发区间，`tools/result` 表示最终工具结果。通用暂停与恢复按 ID 配对，多个暂停可重叠，审批另有请求 ID；模型重试退避与下一次尝试是不同事件。见 `dsh-tools/src/batch.ts:133–159`、`src/events.ts:8–49`、`dsh-agent/src/runtime-types.ts:355–375`、`dsh-user-approval/src/index.ts:252–261`、`dsh-llm-retry/src/index.ts:185–188`。
- **停止。** 原生 `interrupt` 只发出信号，无目标也能返回；未领取的消息可保留，后续唤醒可能继续处理。整次执行的结束要根据对应 `runId` 的 `subagent/end` 或等效可核实的结束证据判断，不能仅凭空闲、超时或停止回执。见 `dsh-subagent/src/index.ts:366–383`、`src/manager.ts:1251–1264,1327–1342`。
- **切换团队模式。** 关闭 Teams 不删除任务或停止既有成员。已获准的任务修改可完成，新进入的操作会复查开关。见 `dsh-agent-team/README.md:28–32`。
- **卸载风险。** 热重载与重启生效不同；注销提供方不会自动终止已发布的执行。`guard` 和 `restrict` 是可释放的作用域注册，不等同于写入会话历史的永久权限。冷恢复使用保存的预设 ID 和当前定义，缺失时拒绝；没有预设 ID 的情况不能依靠这一行为阻止续聊。不能承诺已卸载的插件仍能拦截浏览器或其他插件发起的恢复。见 `dsh-plugin-manager/README.md:14,130`、`dsh-tools/src/index.ts:257–289,575–595`、`dsh-agent-preset-registry/README.md:56–60`、`dsh-subagent/README.md:149–161`。卸载后角色硬约束的实际保障仍需验证。
