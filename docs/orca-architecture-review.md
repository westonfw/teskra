# Orca 架构调研与 Teskra 对照

**首要差距在 Agent 的双向通信。** 假设 Agent 正在修改代码，用户补充「测试时也跑一下登录用例」。Teskra 的普通线程在上一轮仍运行时会返回 `CONFLICT`。Orca 的结构化会话可以把这条消息排到下一轮，也可以在提供方支持时立即发给正在执行的 Agent（Steer）。把 IPC 换成 WebSocket 可以让浏览器访问原有功能，但用户仍然会遇到同一个冲突。应当分别验证会话协议、运行时托管和浏览器接入。

调研日期为 2026-12-28。Teskra 基线为 `67a9813`（TASK-140）。Orca 依据 [stablyai/orca 的 main 分支][repo]，[包清单][pkg] 在调研时显示 `1.4.214`。各文件由网页分别读取，缓存时间有差异，未取得统一提交号。以下外链均随上游变化，版本号仅供定位。选型落地前应固定提交与实际 CLI 版本再复查。

文中的**源码**表示读取了所链接的实现或契约，**文档**表示官方说明的行为，**建议**和最后的验证表属于 Teskra 设计输入。本次为静态调研，未运行 Orca、接入真实账号或测量性能。未复制上游代码或资产。项目根目录采用 [MIT 许可证][mit]，如以后分发源码片段或依赖，应单独检查许可与署名要求。本文不分配 TASK 编号，也不修改既有 ADR 的效力。

## 1. 从一条消息看三种交互

| Orca 入口 | 输入去了哪里 | 界面怎样获得结果 | 切到另一种界面时发生什么 |
| --- | --- | --- | --- |
| 结构化 Chat | Runtime 按会话把请求交给提供方适配器 | 订阅会话记录、当前轮状态和待答请求 | 支持时可在新终端打开对话副本。原会话可继续工作 |
| 终端支持的 Chat | 已运行的终端 Agent | 读取并监听提供方保存的对话记录 | 可切回同一个终端，原进程保留 |
| CLI / Terminal | PTY 接收按键和指令 | 显示终端输出和屏幕状态 | 支持时可将历史引入新的结构化会话，需处理现有写入者 |

**源码。** [结构化会话 RPC][session-rpc] 单独注册创建、发送、取消、关闭和删除等操作。[另一组命名为 `nativeChat` 的 RPC][transcript] 中，`readSession` 和 `subscribe` 读取 transcript 尾部并监听追加内容。仅凭 `nativeChat` 这个名字，容易把历史记录的展示与双向会话控制混为一谈。

**文档。** [Chat UI][chat] 区分新建会话和既有终端会话。改变默认启动选项不会转换已有会话。能否续用取决于 Agent、保存的对话和执行主机。直连 SSH 或 WSL 且没有受管服务器时，部分场景仍走终端。不能假定所有 CLI 都能维持相同的双向语义。

### Teskra 现有路径

1. [线程输入](../apps/desktop/src/renderer/src/tasks/quick-start-input.tsx) 通过 `task.sendMessage` 进入 [SendMessageService](../apps/desktop/src/main/tasks/send-message-service.ts)。普通消息走 `exec`，Review 和 Workflow 各有分支。
2. 普通消息检查该 Task 最近的 `exec` Run。上一轮活跃时拒绝并保留草稿。上一轮终止后，只有提供方会话存在、Worktree 可用且未被占用、身份与执行配置兼容时才走 `user-message` 续跑。成功续跑仍有新的 AgentRun。其它可启动情形下另起一轮。读取失败会返回错误。
3. [CLI 适配器](../apps/desktop/src/main/agents/adapters/cli-agent-adapter.ts) 通过 [ProcessManager](../apps/desktop/src/main/process/process-manager.ts) 启动或恢复进程。向活跃的交互式 CLI 写入 PTY 是另一条路径。它提供字节输入，缺少独立的消息收据、目标轮次及审批请求标识。
4. [ThreadProjection](../apps/desktop/src/main/tasks/thread-projection.ts) 将不同 Run 的 prompt、观测、进度、决策和系统项合成只读时间线。普通回复优先拼接 `assistant_text`，缺失时依次回退到 Handoff 摘要和终端日志尾部。交互式 Run 在线程中提供终端入口。[TASK-138～140](teskra-tasks.md#task-138--threadprojectiontask-线程只读投影) 定义了这些行为。

Teskra 已经支持跨 Run 延续上下文，也能显示结构化信息。缺口是**在同一活跃会话中持续接收命令、核实投递结果和处理提供方反向请求**。现有 Run 并发队列负责调度进程，消息队列则要把用户的后续意图交给指定会话，两者可以同时存在。

## 2. Orca 模块地图

下表依据 [官方架构说明][arch]、[Runtime 入口][runtime] 和 [Runtime 各部分的职责清单][parts]，选取会影响 Teskra 设计的边界。目录位置反映上游代码组织，表中的分层用于说明职责。

| 层次 | Orca 的职责与证据 | Teskra 可复用或需补齐的部分 |
| --- | --- | --- |
| 客户端与宿主 | Electron 管理窗口、菜单等系统集成。React UI 使用受限桥接。[Web 实现][web-api] 为桌面独有操作做降级。CLI 和移动端也是 Runtime 客户端 | 复用 React、Zustand、[TeskraBridge](../packages/contracts/src/ipc.ts)。将选目录、打开本机路径和凭据加密列为宿主能力 |
| 请求与订阅 | [客户端路由][ui-rpc] 选择本地 Runtime 或目标环境。[Dispatcher][dispatch] 对普通请求和流式调用执行准入与分发 | 复用 Zod、`IpcResult` 和 [Router](../apps/desktop/src/main/ipc/router.ts) 的业务校验。对网络调用增加身份、资源范围及协议兼容性 |
| 执行主机 | 桌面默认承载 Runtime。无窗口入口 [orcad][orcad] 提供另一种宿主。远程执行时由目标主机保存项目、终端和账号 | [composeTeskraRuntime](../apps/desktop/src/main/runtime/compose.ts) 已能注入宿主服务。独立宿主还需接管单实例锁、启动对账与关闭 |
| 会话与界面 | [结构化聊天宿主][chat-host] 解析执行位置、账号与能力。[会话记录][record] 将提供方、位置、账号和写入者租约与可见标签分开 | Task 组织目标，AgentRun 追踪执行。增加独立会话身份，标签只持有引用。切换页面不改变执行归属 |
| 终端 | 独立 daemon 保存会话、屏幕和回滚记录，PTY host 管理原生句柄和子进程。[Session][tty-session] 区分附加客户端和终止进程 | 保留 ProcessManager 为进程权威，TerminalManager 管理终端语义。将恢复所需状态放到宿主 |
| 项目与代码 | [工作区创建][creation] 区分受管 Worktree 与组合文件夹。Runtime 另有 Git、文件、Review 等命令与工作区布局 | 复用 GitManager、WorktreeManager 和合并预检。跨仓库操作需明确每个成员、分支、结果和失败处理 |
| 编排与自动化 | [编排模块][orch-part] 管理数据库及跨主机协作。[Worker 模块][worker] 管理启动证据、审批、轮次停止与退出。另有消息投递、恢复、Bot 和集成 | 保留 Workflow、Review、Criteria Gate、PendingDecision。多 Agent 之间的消息需要独立收件与确认规则 |

**文档。** [分屏与标签][panes] 允许在同一工作区排列终端、编辑器、浏览器、Diff 和 PR。对 Teskra 最实用的划分是让界面保存面板顺序和焦点，宿主单独维护会话、进程和工作区。拖动、复制视图或刷新网页都不应意外再启动一次 Agent。

## 3. 结构化会话怎样往返

### 3.1 两段协议

以下按职责画出调用路径。每一行都代表可单独测试的接口。

```text
用户界面
  ├─ 创建、发送、取消、答复 ────────────► Runtime RPC
  └─ 历史页、快照、订阅更新 ◄──────────── 会话宿主
                                        │
                               提供方身份与写入租约
                                        │
                      ┌─────────────────┴─────────────────┐
                      ▼                                   ▼
            Codex app-server                      Claude Agent SDK
           请求、通知、反向请求                   输入队列、异步消息、回调
                      │                                   │
                      └────────► 当前轮、工具与待答项 ◄────┘
```

**源码。** 客户端用 [`agentSession.create`、`ensure`、`send`][session-rpc] 寻址会话。[发送处理器][send] 依据请求中携带的会话标识调用宿主。[订阅方法][sub] 按会话安装订阅并投影适合该客户端的状态。[审批和问题回复][answer] 走专门的方法，分别为 `respondToApproval` 与 `respondToQuestion`。收到 RPC 响应、提供方接受输入、当前轮结束和任务验收通过是四个独立事实。

| 提供方 | 已核实的源码行为 | 对 Teskra 的含义 |
| --- | --- | --- |
| Codex | [持久连接][cx] 在直接连接时通过标准输入输出传递按行分隔的 JSON 请求，支持重新附加已有执行者。[分发器][cx-dispatch] 根据方法和 ID 区分服务端请求、通知及响应。[通知契约][cx-events] 包含轮次起止、文本增量、命令输出及补丁更新 | `codex exec --json` 的单向观测不能独自承担审批应答。需管理连接初始化、请求关联、反向应答、超时与重连 |
| Claude Code | [SDK 连接][claude] 以异步用户消息队列作为 `query` 的输入，迭代接收消息。通过 `canUseTool`、`onUserDialog` 等回调接收交互请求，并管理 CLI 子进程 | 选择接入方式时需验证相同交互能力及进程托管权。SDK 默认自行创建子进程的路径必须先解决与 ProcessManager 的归属问题 |
| 其它提供方 | [官方 Chat 说明][chat] 列出多种支持的 Agent，其中包括 Kimi。本文只核实了上述两个提供方的连接实现 | 按 Agent、宿主与实际版本探测可用能力。尚未验证的提供方继续允许既有 CLI 路径，明确提示不支持的操作 |

**建议。** 保留 [ADR-0013](decisions/0013-structured-output-stream-is-observation-only.md) 规定的观测通道，禁止用任意一行 stdout 驱动 Run 状态。独立的受控协议只有在来源、会话、轮次和请求均匹配后才可推进相应会话状态。协议审批只能处理提供方主动发出的请求，权限模型继续遵守 [ADR-0002](decisions/0002-permission-system-policy-and-audit.md)。Handoff、Review 结论和验收仍通过对应契约验证，见 [ADR-0004](decisions/0004-handoff-file-contract.md)。

### 3.2 身份、投递与恢复

**源码。** 以下几类标识分开解决不同问题，不能互相替代。

| 数据 | 可核实的契约 | 设计作用 |
| --- | --- | --- |
| 会话与写入权 | [会话记录][record] 和 [变更请求][mutation] 区分 `sessionId`、当前执行者及 `expectedRuntimeFence` | 同一会话允许多端观察，旧执行者或旧页面的写操作需要重新验证归属 |
| 用户操作 | [变更请求][mutation] 携带 `clientOperationId` 和 `payloadFingerprint` | 重试同一操作时能识别内容变化。字段存在本身不能证明端到端恰好投递一次 |
| 日志位置 | [游标][cursor] 由 `epoch` 和 `sequence` 组成。[订阅参数][sub-params] 接受游标，[历史参数][history] 接受方向与页长 | 客户端能指出读到了哪里，日志重建后能识别旧位置。游标不授予写权限 |
| 界面更新 | [线上数据契约][wire] 包括 `snapshot`、`batch`、`reset`、`end`。批次包含条目的当前状态、删除标识和提交记录 | 允许按标识合并同一条目的更新。重复接收一个批次不会要求将整段文本再追加一次 |
| 发送队列 | [队列 RPC][queue] 支持修改、移动、删除、发送和恢复。[历史页][wire] 同时描述队列、暂停原因和下一条可发送项 | 多端看到的是宿主维护的队列，客户端草稿可以与已入队消息分开 |

**文档。** [消息输入与恢复][chat] 说明，活跃轮次的后续消息默认排队，用户可以在支持时选择立即引导。失败后队列暂停。发送途中崩溃时会检查提供方对话记录。有证据证明未送达才允许重试，无法判定时标为未确认，降低重复执行的风险。

**建议。** 用一次断网测试区分三种结果。若请求从未被宿主接受，应保留草稿。若宿主已记录操作但客户端丢了回执，重连应查同一操作。若宿主已把命令交给提供方却无法查证结果，界面应报告不确定性并暂停自动重发。把这三种状态合成“失败后自动再发”会让文件写入、Git 操作等副作用重复发生。

### 3.3 两端同时处理审批

假设桌面和浏览器都展示同一个工具审批，桌面已拒绝，稍后浏览器才提交批准。Teskra 可以用 [PendingDecision 的唯一约束与条件更新](decisions/0014-pending-decisions-are-one-persisted-inbox.md) 选出唯一决议。提供方适配器仍需验证响应所属的会话、轮次、请求和执行者。请求已取消或宿主已换代时拒绝迟到的批准。数据库中写下决议、向提供方交付答复和提供方接受答复，应能分别核对。

## 4. 托管进程与断线

**源码。** [Daemon Session][tty-session] 支持附加、分离、生成屏幕快照并控制生产者暂停与恢复。[输出批处理][tty-batch] 负责将输出批量送给连接的消费者并处理背压。结合 [官方终端链路说明][arch]，本地桌面按键可从 PTY 桥直接进入 daemon 适配层，配对设备的同类请求经过 Runtime RPC。结构化聊天的提供方连接拥有另一套请求与通知处理逻辑。

| 故障 | 用户希望保留什么 | Teskra 的验证重点 |
| --- | --- | --- |
| 网页关闭、连接中断 | 已在执行的工作和消息记录 | 解除订阅，宿主仍持有 Agent 与 PTY。刷新时禁止把重新附加当成新建 |
| 消费者太慢、日志已截断 | 正确的当前画面，明确的历史边界 | 有界队列和背压。超过补发范围时下发快照或标明缺口。区分终端屏幕状态和聊天记录 |
| Runtime 重启 | 先确定旧进程是否仍活着，再决定附加或恢复 | 核对旧写入者、子进程、会话和工作区。状态不明时避免并发启动第二个写入者 |
| 主机重启或 CLI 已退出 | 已持久化历史、工作区和可用的提供方上下文 | 明确标记中断。能恢复的会话重新协商，不能恢复的向用户解释缺失内容和新一轮边界 |

**建议。** [Teskra 桌面入口](../apps/desktop/src/main/index.ts) 目前持有单实例锁并负责退出清理。[终端回滚记录](../apps/desktop/src/renderer/src/stores/terminal-store.ts) 保存在渲染器内存里，[终端输出事件](../packages/contracts/src/event.ts) 携带终端标识及数据。[启动对账](../apps/desktop/src/main/recovery/reconciliation-service.ts) 可以帮助识别中断。先验证“页面刷新，进程仍活着”，再独立评估“服务重启，原 PTY 仍存活”所需的独立进程托管。能按提供方会话 ID 续聊也不代表原进程仍然存在。

## 5. 跨端访问与授权

**源码与文档。** [客户端路由][ui-rpc] 对本机调用和远端目标分别处理，远端路径可携带预期配对版本与 Runtime 身份。[架构说明][arch] 描述 CLI 本地套接字或命名管道、远端 WebSocket、SSH 或 WSL 隧道，以及移动设备直连或中继路径。[远程服务器文档][remote] 建议使用受控私网，每台已配对设备可单独撤销。网络路径、调用者身份及可执行动作分别管理。

- [方法调用者规则][callers] 区分手机与协作者权限。[会话操作][session-rpc] 还区分允许按会话共享的发送和不可共享的操作。拿到会话 ID 不代表有完整工作区权限。
- [协议版本与能力][protocol] 分开描述兼容范围和新增功能。旧主机未声明队列或手动审批时，客户端需要明确降级。不得把“排队发送”悄悄改成“立刻发送”。
- [Web 桥][web-api] 对本机 Windows 文件夹选择、WSL 迁移等桌面专属功能分别处理。浏览器复用 UI 的事实，不能推导出所有桌面入口都能公开成网络服务。

**建议。** 首次验证可限定单用户和回环地址。即使在本机，也应验证会话身份和 WebSocket 的 Origin，按方法和具体工作区检查权限，对长期订阅做撤销与重新鉴权。登录输出、凭据写入、宿主任意路径、终端写入和删除 Worktree 等操作分别授权。服务端过滤事件和历史，日志脱敏。不得将全部 IPC 通道转发成接受任意方法名的浏览器接口。跨主机部署前另做威胁建模与传输保护验证，参见 [OWASP WebSocket 安全指南][owasp]。

## 6. 编排中的消息有独立语义

**文档。** [Orca 编排说明][orch] 中的 Run 为协作提供持久标识和协调者收件箱，Task 表示有依赖关系的工作，Dispatch 表示一次派发尝试。消息既能单独发送给终端或会话，也能进入指定 Run 或 Dispatch 的收件箱。工作者回报完成时需要与当前派发匹配，协调者决策可以阻塞任务。读取收件箱时，查看与消费还有不同的语义。

**源码。** [编排模块][orch-part] 接入数据库、跨主机协调和恢复后的执行权限。[工作者控制][worker] 单独处理启动未确认、轮次停止、审批和进程退出。这说明完成一次回复、进程退出、完成一次派发可以分别记录。只从聊天内容检索“已完成”无法建立同样的保证。

| 问题 | Orca 的参考行为 | Teskra 应保持的语义 |
| --- | --- | --- |
| 谁在做事 | Run、Task、Dispatch 和执行中的工作者分别有身份 | AgentRun、WorkflowRun 和步骤各有生命周期。避免直接把 Orca Run 对应为单个 AgentRun |
| 谁有权报告完成 | 活跃派发上下文，迟到的旧尝试不能替代当前工作者 | 确认来源、尝试和目标步骤。旧尝试的结果可保留审计，不能推进新步骤 |
| 后续消息发给谁 | 会话跟进、工作者收件箱、审批请求有不同目标 | 把普通消息、编排指令、决策答复分开路由和去重 |
| 如何确认通过 | 协调者、依赖和决策门参与完成判定 | 保留 [WorkflowEngine](../apps/desktop/src/main/workflows/workflow-engine.ts)、[Criteria Gate](../apps/desktop/src/main/workflows/criteria-gate-step-executor.ts) 及多 Reviewer 标准。消息送达不触发验收通过 |

**范围边界。** [Bots 文档][bots] 描述定时执行、外部连接器、记忆和授权范围。它们需要额外的调用者身份、任务来源、工作区信任和结果回传规则。基础的本机会话验证可独立完成，无需启用外部消息或常驻自动化。

## 7. Git、多仓库和账号

### 工作区和 Review

**源码与文档。** [工作区创建模块][creation] 把重复创建请求交给去重逻辑，成功的创建可复用结果，失败允许重试。不能据此假定所有去重记录都能跨服务重启。[Worktree 文档][tree] 说明分支起点、隔离目录及未合并分支保留。[多仓库项目][multi] 把选中仓库的不同 Worktree 组织到同一任务目录，保留各仓库的版本控制。关联其他主机上的文件夹不会自动同步文件。[Diff 批注][diff] 将一组行级反馈作为后续修改请求交给 Agent。

**建议。** 复用 [WorktreeManager](../apps/desktop/src/main/git/worktree-manager.ts) 和 [MergePreflight](../apps/desktop/src/main/git/merge-preflight-service.ts)。浏览器重试创建时应返回同一个有效工作区。若扩展至多仓库，每个成员单独记录仓库、基线、分支和创建结果。成员 B 创建失败时只清理本操作新建且可安全移除的资源，保留成员 A 的用户改动。跨仓库合并需显示部分成功，避免承诺原子提交。行级反馈要关联仓库、提交与文件版本，过期时提示重新定位。

### 提供方、账号和执行主机

**源码与文档。** [聊天宿主][chat-host] 在执行侧处理账号目录、恢复条件和 CLI 写入冲突。[限额模块][limits] 分别处理切换、冷却和终端状态。[账号切换文档][accounts] 说明手动切换时，新会话和已有聊天的下一轮可用新账号。正在进行的回复先完成，既有终端仍能沿用启动时的账号。自动切换另有配置与适用条件。

**建议。** Teskra 继续按 [ADR-0009](decisions/0009-account-profile-is-a-full-cli-home.md) 隔离完整 CLI Home，按 [ADR-0010](decisions/0010-rate-limit-is-a-failure-reason-not-a-run-status.md) 记录限额原因，按 [ADR-0011](decisions/0011-workflow-references-profile-aliases.md) 解析本机别名。浏览器只能选择宿主允许的配置。恢复时核对主机、工作区、Agent、账号和提供方会话的归属。账号已禁用或上下文无法转移时应中止自动恢复，避免误用系统默认身份。切换账号也要重新检查已排队消息的执行身份。

## 8. 建议的验证顺序与判据

下表为候选场景，未执行，也不代表已有功能。正式任务与验收标准以 [Teskra 任务清单](teskra-tasks.md) 为准。

| 顺序 | 可复现的操作 | 应可观察到的结果 |
| --- | --- | --- |
| 1. 同会话第二轮 | 使用受控测试提供方，连续发送两条消息。对一条重复使用操作 ID，再用同一 ID 改动内容 | 同一会话存在两个可区分的轮次。重复提交能取回原结果，载荷冲突被拒绝，提供方只收到两次有效输入 |
| 2. 活跃轮干预 | 第一轮运行时先排队，再选择引导当前轮。分别测试有、无引导能力的适配器 | 用户能看清即时与下一轮的区别。未支持时不会静默发送。第一轮失败时后续消息可暂停、编辑或取消 |
| 3. 反向请求 | 提供方发出工具审批或提问，两端先后作答。再对已取消请求发送迟到回复 | 一项请求最多产生一次有效响应。迟到回复不影响后续轮次，审计能区分用户决议和实际投递 |
| 4. 断线补发 | 收到半条回复后断开，期间产生工具输出和完整回复。模拟重复批次、游标过期及发送回执丢失 | 重连后可与宿主历史核对。正文无重复，缺口能重同步，未确认的写入不会自动执行第二次 |
| 5. 终端与进程归属 | 分别测试刷新网页、停止 Runtime、重启主机，再用慢速消费者接收大量输出 | 明确区分附加原进程、恢复上下文和报告中断。不会重复持有 PTY，可观察缓冲区的上限和历史缺口 |
| 6. 拒绝越权 | 用未获授权的工作区标识请求历史或写终端，撤销正在订阅的设备，重放过期写入者请求 | 无跨工作区数据泄漏、无新增进程、无审批副作用。撤销后停止推送，错误和日志不泄露秘密 |
| 7. 执行语义回归 | 复跑既有 exec、交互终端、Worktree、账号隔离和 Workflow 测试，注入过期派发回报 | 旧模式仍符合既有 ADR。无隔离的编排启动被拒绝，旧回报不能推进新尝试，Review 与 Gate 独立生效 |

最小证据应包含一次会话的命令与事件关联记录、提供方实际接收次数、断线前后历史对比和失败路径结果，全部脱敏。测试替身能验证协议与状态规则。真实 CLI 是否支持相同能力、Windows 11 与 WSL2 下的进程和账号隔离，仍需分别实测，不能用替身或 Linux 结果代替。

[repo]: https://github.com/stablyai/orca
[pkg]: https://github.com/stablyai/orca/blob/main/package.json
[mit]: https://github.com/stablyai/orca/blob/main/LICENSE
[arch]: https://github.com/stablyai/orca/blob/main/docs/ARCHITECTURE.md
[runtime]: https://github.com/stablyai/orca/blob/main/src/main/runtime/orca-runtime.ts
[parts]: https://github.com/stablyai/orca/blob/main/src/main/runtime/parts/runtime-part-list.ts
[orcad]: https://github.com/stablyai/orca/blob/main/src/main/orcad/main.ts
[ui-rpc]: https://github.com/stablyai/orca/blob/main/src/renderer/src/runtime/rpc/calls/runtime-rpc-call.ts
[web-api]: https://github.com/stablyai/orca/blob/main/src/renderer/src/web/web-preload-api.ts
[dispatch]: https://github.com/stablyai/orca/blob/main/src/main/runtime/rpc/dispatcher.ts
[callers]: https://github.com/stablyai/orca/blob/main/src/main/runtime/rpc/callers/rpc-method-callers.ts
[protocol]: https://github.com/stablyai/orca/blob/main/src/shared/remote-runtime/protocol/protocol-version.ts
[chat-host]: https://github.com/stablyai/orca/blob/main/src/main/runtime/session-tabs/chat/structured-chat-host-part.ts
[record]: https://github.com/stablyai/orca/blob/main/src/shared/agent-session/lifecycle/agent-session-record.ts
[session-rpc]: https://github.com/stablyai/orca/blob/main/src/main/runtime/rpc/methods/structured-sessions/structured-agent-session.ts
[transcript]: https://github.com/stablyai/orca/blob/main/src/main/runtime/rpc/methods/native-chat/native-chat.ts
[send]: https://github.com/stablyai/orca/blob/main/src/main/runtime/rpc/methods/structured-sessions/conversation/structured-agent-session-send-compatibility.ts
[sub]: https://github.com/stablyai/orca/blob/main/src/main/runtime/rpc/methods/structured-sessions/subscriptions/structured-agent-session-subscribe-method.ts
[answer]: https://github.com/stablyai/orca/blob/main/src/main/runtime/rpc/methods/structured-sessions/conversation/structured-agent-session-prompt-response.ts
[queue]: https://github.com/stablyai/orca/blob/main/src/main/runtime/rpc/methods/structured-sessions/conversation/structured-agent-session-queued-methods.ts
[mutation]: https://github.com/stablyai/orca/blob/main/src/shared/rpc-contract/structured-agent-session/structured-agent-session-mutation-envelope.ts
[cursor]: https://github.com/stablyai/orca/blob/main/src/shared/rpc-contract/structured-agent-session/structured-agent-session-identifiers.ts
[sub-params]: https://github.com/stablyai/orca/blob/main/src/shared/rpc-contract/structured-agent-session/structured-agent-session-subscribe-params.ts
[history]: https://github.com/stablyai/orca/blob/main/src/shared/rpc-contract/structured-agent-session/structured-agent-session-params.ts
[wire]: https://github.com/stablyai/orca/blob/main/src/shared/agent-session/agent-session-wire.ts
[cx]: https://github.com/stablyai/orca/blob/main/src/main/codex/app-server/codex-app-server-connection.ts
[cx-dispatch]: https://github.com/stablyai/orca/blob/main/src/main/codex/app-server/codex-app-server-record-dispatch.ts
[cx-events]: https://github.com/stablyai/orca/blob/main/src/main/codex/app-server/codex-app-server-notification-schema.ts
[claude]: https://github.com/stablyai/orca/blob/main/src/main/claude/claude-stream-json-connection.ts
[tty-session]: https://github.com/stablyai/orca/blob/main/src/main/daemon/sessions/session.ts
[tty-batch]: https://github.com/stablyai/orca/blob/main/src/main/daemon/transport/stream/daemon-stream-data-batcher.ts
[orch-part]: https://github.com/stablyai/orca/blob/main/src/main/runtime/orchestration/runtime-orchestration-part.ts
[worker]: https://github.com/stablyai/orca/blob/main/src/main/runtime/orchestration/workers/agent-workers-part.ts
[creation]: https://github.com/stablyai/orca/blob/main/src/main/runtime/workspaces/creation/workspace-creations-part.ts
[limits]: https://github.com/stablyai/orca/blob/main/src/main/runtime/agent-session/agent-usage-limits-part.ts
[chat]: https://orca.dev/docs/agents/native-chat
[panes]: https://orca.dev/docs/model/tabs-panes-splits
[remote]: https://orca.dev/docs/remote-servers
[orch]: https://orca.dev/docs/cli/orchestration
[bots]: https://orca.dev/docs/bots
[tree]: https://orca.dev/docs/model/worktrees
[multi]: https://orca.dev/docs/model/multi-repo-projects
[diff]: https://orca.dev/docs/review/annotate-ai-diff
[accounts]: https://orca.dev/docs/agents/codex-hot-swap
[owasp]: https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html
