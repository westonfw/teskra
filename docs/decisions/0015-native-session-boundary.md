# ADR-0015：原生会话与执行记录分离

- 日期：2026-12-28
- 状态：Accepted（Milestone 27 的原型边界，生产接入另行验收）
- 关联：[ADR-0002](0002-permission-system-policy-and-audit.md)、[ADR-0004](0004-handoff-file-contract.md)、[ADR-0009](0009-account-profile-is-a-full-cli-home.md)、[ADR-0013](0013-structured-output-stream-is-observation-only.md)、[ADR-0014](0014-pending-decisions-are-one-persisted-inbox.md)

## 背景

TASK-139 在上轮 exec 结束后，才允许复用提供方会话启动新 Run。原生协议允许对活跃轮追加指令，工具也能反向请求应答。一个进程能承载多轮，进程退出、轮次结束和任务验收是三个时刻。把现有 CLI 换成长驻进程会让 Workflow 等不到退出事件，还可能沿用上一轮的 TESKRA_HANDOFF_PATH。

## 裁决

1. 保留 Workspace、Task、AgentRun、TerminalSession 和现有 Thread 投影。新增的逻辑会话绑定执行主机、Workspace、Agent、账号 Home 身份和提供方会话，可关联 Task。会话标识与提供方 ID 分开，恢复时重验绑定。每轮有独立 Turn，进程可以更换。空闲会话不占执行配额，写入前必须再取得 Worktree 独占权。
2. 只有经过版本和能力校验的双向协议适配器能改变原生轮次状态。exec 的 NDJSON 继续只作观测，PTY 保留终端语义。提供方的批准仅回答对应请求，无法保证拦截全部工具调用。保留策略下发、环境隔离与审计。
3. 客户端以会话、宿主代次、操作 ID 标记一次意图，相同请求返回原收据，同 ID 不同内容拒绝。插话绑定目标轮，反向请求额外绑定请求 ID。用户作出决定、响应发出、提供方确认分别记录。无法确定时暂停，严禁自动重发有副作用的命令。生产审批沿用统一 Inbox，不能把原生审批答复转成新 prompt。
4. 编排、评审仍走独立 Run 和文件契约。原生 turn/completed 不触发 agent.completed，不生成 Handoff 或验收通过。跨轮接入编排前必须解决按执行隔离的产物路径和交付时序。
5. 所有真实交互进程仍归 ProcessManager 所有。后续扩展独立的管道传输，禁止把 PTY 输出当 JSON-RPC 管道。SDK 必须能将子进程创建与关闭交还宿主管理，否则不开放生产能力。单数据根只允许一个 Runtime 写入。
6. 先做隔离协议实验。页面使用内存模拟器，测试中使用合成输入，真实 CLI 探针使用临时空目录。三者不读写生产数据库、现有账号或工程文件。所有新建表的正式定义须先写入 V2 §139.1，再引入迁移。

## 取舍与回滚

需要同时维护 exec、PTY 和原生会话三种能力，换取可独立验证和分批上线。原型不注册 IPC，不进入桌面入口。生产引入时用能力开关停止新建会话，旧会话只读，未确认操作保留待对账。禁用时不把待投递消息改投 exec，不改变用户已经打开的终端。
