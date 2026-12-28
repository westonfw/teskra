# V3 · Claude Agent SDK 离线协议实验

2026-12-28 在 Linux x86_64、Node 22.24.0、Claude Code 2.1.358 和
`@anthropic-ai/claude-agent-sdk@0.3.357` 下复验。真实 SDK 与 CLI 支持在一个进程内
提交两条本地命令、观察排队，并在换进程后恢复同一会话。审批回包只验证到 SDK 层。
所有输入都是测试数据，模型调用次数为零。

## 证据及边界

| 场景 | 执行对象 | 实测观察 |
| --- | --- | --- |
| 控制通道 | 真实 SDK + CLI | `query()` 接收异步输入流，CLI 双向使用 `stream-json`。握手得到 CLI 版本与进程 ID，`mcpServerStatus()` 返回空列表，空闲时 `interrupt()` 返回 `{ still_queued: [] }`。 |
| 连续提交 | 真实 SDK + CLI | 同一 Query 连发两条各有 UUID 的 `/cost`，按 `command_uuid` 标记为 A、B。实测 `A queued → A started → B queued → A completed → B started → B completed`，同一 `session_id` 收到两个成功的 `result`。 |
| 关闭与恢复 | 真实 SDK + CLI | 关闭输入流并排空事件，`getSessionMessages()` 读到两条 user 记录。新建 Query 并传入 `resume`，CLI 进程 ID 变化，会话 ID 不变，再次提交两条命令成功。四个结果均为 `num_turns=0`、`duration_api_ms=0`。 |
| 提问与拒绝 | 真实 SDK + 内存模拟的 CLI | 注入 `can_use_tool`。SDK 的 `canUseTool` 收到 `requestId` 和 `toolUseID`，对测试问题 `AskUserQuestion` 回送 `updatedInput.answers.Pick=A`，对 `Read` 回送 `deny`。两条 `control_response` 都正确关联原请求。没有实际调用工具。 |

Teskra 可以按会话保存命令 ID 和投递状态。第二条命令进入队列并不能证明能修改第一轮正在执行的指令。
提问的回答要绑定原控制请求，交付结果应独立于 Inbox 的本地决议。上述回包即使
`subtype=success`，业务决定也可能是 `deny`。现有的单次 `--print` 输出观测不足以处理这条反向通道。

## 复验

从仓库根目录用 Bash 执行，要求外网与回环监听均被禁止的 Linux 沙箱，PATH 中有上述版本的 Node 和 CLI。
[测试脚本](../tools/probes/claude-session.mjs) 要求绑定回环地址返回 `EPERM`。
下面从本机 npm 缓存按内容摘要读取 SDK 包，亦可将 `SDK_TGZ` 设为已备好的相同压缩包的绝对路径。
实验不改仓库依赖，CLI 仅在一次性目录中运行，关闭项目设置、外部 MCP 和工具。
本环境中 SDK 直接使用默认进程通道未在超时前完成握手，复验用 Bash 匿名管道转发标准输入输出。
管道只转发数据，不生成协议响应。此办法限于离线实验，产品仍需通过 ProcessManager 管理进程。

```bash
(
  set -euo pipefail
  umask 077
  node_bin=$(command -v node)
  cli=$(command -v claude)
  digest=4e827bbcebda87dc7d66494750b17eb0055b88d5b2f69321ee4e5e01ab503762ffdd3c1b89cdc9ebf0904f40b82be105588d0738edf5dabd4ef6ef38f6e38760
  tgz=${SDK_TGZ:-"$HOME/.npm/_cacache/content-v2/sha512/${digest:0:2}/${digest:2:2}/${digest:4}"}
  printf '%s  %s\n' "$digest" "$tgz" | sha512sum -c -
  root=$(mktemp -d /tmp/teskra-claude-XXXXXXXX)
  echo "$root"
  cp tools/probes/claude-session.mjs "$root/"
  cd "$root"
  sdk=node_modules/@anthropic-ai/claude-agent-sdk
  mkdir -p home config work tmp "$sdk"
  tar -xzf "$tgz" --strip-components=1 -C "$sdk"
  cat > claude-pipe <<'SH'
#!/bin/bash
set -o pipefail
cat | "$CLAUDE_BIN" "$@" | cat
SH
  chmod 700 claude-pipe
  cd work
  env -i PATH="$(dirname "$node_bin"):/usr/bin:/bin" LANG=C.UTF-8 TERM=dumb \
    HOME="$root/home" TMPDIR="$root/tmp" CLAUDE_CONFIG_DIR="$root/config" \
    CLAUDE_BIN="$cli" ANTHROPIC_API_KEY=local-probe-key ANTHROPIC_BASE_URL=http://127.0.0.1:1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 \
    DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 \
    timeout 20 "$node_bin" ../claude-session.mjs
)
```

通过时末行输出 `PASS`。临时目录保留 CLI 本地会话记录，方便核对。

## 尚未验证

- `/cost` 是本地命令。尚未验证订阅认证、模型回复、文本增量、真实推理时排队、插话、中断及恢复上下文。
- 本地模拟 MCP 子进程在握手时断开，未得到真实 CLI 生成的审批请求。模拟回包不证明 CLI 消费了答复、超时会正确拒绝，或重连后能接管悬而未决的请求。
- 尚未验证 Windows + WSL2、目标部署环境的原生进程通信及与 Teskra 现有凭据、权限、审计、工作流的集成。
