# Teskra

**Orchestrate your coding agents.**

Teskra 是一个 **Windows-first、Task-first、Agent-first** 的多 Agent 编码工作台，提供 Electron 桌面端和个人 Web 宿主，在同一个 GUI 内统一调度 Codex CLI、Claude Code 等 Coding Agent，并提供 Workspace、PTY Terminal、Git Worktree 隔离、Review、Crash Recovery 与 Workflow 编排能力。

![Home Dashboard](docs/screenshots/home.png)

## 启动 Web 工作台

在执行主机上用 Node 22 安装依赖（nvm 用户首次运行 `nvm install 22`，以后进入项目运行 `nvm use`）。在同一终端确认打算使用的 CLI 可以对话。桌面应用和 Web 宿主使用同一数据目录时需先关闭桌面应用。

```bash
npm ci
npm run web
```

打开 [本机工作台](http://127.0.0.1:7331)，输入主机终端给出的单次配对码。首次使用，在这个终端输入 `allow D:\Projects`（替换为主机上的项目父目录），再从网页「项目管理」添加、创建、克隆或批量导入项目。也可用 `npm run web -- --root "D:\Projects"` 一步启动并授权。授权只对本次进程有效，已添加项目自动保存。更新源码后先执行 `npm run build:web`。

Git 项目可以用独立工作树并行开发。普通文件夹可以直接开会话，修改会写入原目录。仍支持 `npm run web -- --workspace /path/to/trusted-repo --trust` 指定项目。控制设备能输入终端命令，请仅授权可信目录和设备。详见 [项目管理](docs/web-host.md#项目管理)。

在「新建会话」选择 CLI，保留「跟随 CLI 配置」即可使用工具已配置的默认模型。使用自定义模型无需另行登录官方账号。侧栏的「AI 工具设置」支持重新检测、检查连接、指定默认工具和真实对话测试。原生对话支持 Codex 和 Claude Code，已实测 Codex CLI 0.180.0 和 Claude Code 2.1.358。Kimi Code 可执行收件箱任务。详见 [工具检测、账号环境及验证记录](docs/web-host.md#ai-工具检测)。

已提交且在命名分支上的 Git 项目可以在「会话」「任务」「团队」之间切换。选择「任务」后输入目标即可开始，验收标准可留空，默认由 AI 根据改动选择或编写测试。需要固定命令或跳过测试时展开「高级设置」。选择「团队」可让负责人先拆分目标，确认分工后在独立工作树并行开发。目标下方的「当前进度」显示谁在执行、正在做什么、最近活动时间和等待原因。默认在多个子任务通过后进行集成检查，最后由你核对结果并逐项确认合并。详见 [任务与团队示例](docs/web-host.md#任务与团队)。

**升级提醒**　首次启动会迁移至数据库版本 025。与桌面端共用数据目录时请同步更新两端，旧版客户端无法打开升级后的数据库。

## V3 调研与原型

[Orca 架构对照](docs/orca-architecture-review.md) · [V3 实施方案](docs/teskra-v3-implementation.md) · [Milestone 27 任务](docs/teskra-tasks.md#milestone-27--原生会话与-web-工作台)

使用 Node 22 完成下方依赖安装后，运行 `npm run build:session-lab`，双击生成的
`dist/session-lab.html` 即可离线打开会话实验室。页面仅在内存中模拟协议，不启动真实
Agent，刷新后重置。普通桌面构建不包含该页面。

1. 在初始轮输入一条消息按 Enter 排队，再输入另一条按 Ctrl + Enter 插话。
2. 勾选「模拟下一条消息的回执丢失」，发送后点击「核对回执」，验证事件流没有重复写入。
3. 点击「断开」后「发起审批」，再「重连」查看补收的事件。
4. 答复审批后点击「完成本轮」，观察下一轮启动。也可中断当前轮，再手动继续队列。

浏览器自动验证命令为 `npm run test:session-lab`，使用 Playwright Chromium。
已安装 Chrome 时可设置 `TESKRA_LAB_BROWSER=chrome`。真实 CLI 的离线验证分别见
[Codex](docs/v3-codex-probe.md) 和 [Claude](docs/v3-claude-probe.md)。

## 功能特性

- **多 Agent 调度**：Agent Registry + 可插拔 Adapter（Codex / Claude Code 内置），统一启动、输入、取消、恢复；并发限制与 FIFO 队列
- **Git Worktree 隔离**：每个 Run 独立 worktree（`agent/<taskId>/<agentId>/<runId>` 分支命名），Merge Preflight 八项检查，冲突现场完整保留，Reviewer 三档隔离（shared-readonly / worktree-readonly / disposable-snapshot）
- **Task → Workflow 编排**：验收标准（Acceptance Criteria）多版本管理；默认全流程 Implement → Test → Review → Criteria Gate，Iterate 双安全帽（每版本 3 轮 / 总计 8 轮）防止无限循环
- **Review 体系**：多 Reviewer 并行编排（互相不可见对方结果）、按严重级聚合（1 个 critical 即阻断，非多数投票）、逐条 Criterion 三态评审（pass / fail / unknown）
- **权限与审计**：ADR-0002 三层机制——策略下发（翻译成各 Agent CLI 自己的审批机制）+ 环境隔离 + 事后审计（命令风险五级分类，不伪造"执行前拦截"）
- **Crash Recovery**：状态对账（Reconciliation）、中断 Run 恢复（原生会话恢复 / 上下文注入新会话）、Retention GC（dry-run / 可取消 / 可审计）、Recovery Center 统一入口
- **安全**：`contextIsolation` / `sandbox` / `nodeIntegration: false` 安全基线（CI 断言）；Credential Store（safeStorage）保存敏感 env，不明文落盘

![Agent Run 详情](docs/screenshots/run-detail.png)
![Doctor 诊断](docs/screenshots/doctor.png)

## 快速开始

要求：

- **Node 22 LTS**（`engine-strict` 强制；用 `.nvmrc` 切换：`nvm use`）
- **Windows 11 + WSL2**（Windows-first，允许在 WSL2/Linux 上开发）
- **Windows 上还需要 C++ 桌面开发工具链**（Visual Studio Build Tools）：`npm ci` 会从源码编译
  `node-pty` native module。注意 `node-pty` 的 gyp 配置强制开启 Spectre 缓解，因此除了
  "使用 C++ 的桌面开发"工作负荷外，还必须在 VS Installer →「单个组件」中勾选
  **"MSVC … C++ x64/x86 Spectre 缓解库（最新）"**，否则编译报 `MSB8040` 失败。

### Windows（cmd）

```cmd
:: 先清除两个已知致命的环境变量（仅当前窗口生效；若为全局残留建议直接从系统环境变量中删除）
set "ELECTRON_RUN_AS_NODE="
set "NoDefaultCurrentDirectoryInExePath="

npm ci
npm run dev
```

### Windows（PowerShell）

```powershell
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Remove-Item Env:NoDefaultCurrentDirectoryInExePath -ErrorAction SilentlyContinue

npm ci
npm run dev
```

### Windows（Git Bash）

```bash
unset ELECTRON_RUN_AS_NODE NoDefaultCurrentDirectoryInExePath
npm ci
npm run dev
```

### WSL2 / Linux

```bash
npm ci                # 不要用 npm install；postinstall 会下载 Electron 并编译 native modules
npm run dev
```

> 提示：在 VS Code 内嵌终端（含 Remote/WSL）里运行时，VS Code Server 会注入
> `ELECTRON_RUN_AS_NODE=1`，仍需先 `unset` 它再启动。

两个环境变量为什么会致命：

- **`ELECTRON_RUN_AS_NODE=1`**：强制 electron.exe 以纯 Node 模式运行，主进程报
  `Cannot read properties of undefined (reading 'setPath')` 后退出。
- **`NoDefaultCurrentDirectoryInExePath=1`**：安全加固项，会让 cmd 不在当前目录查找批处理文件，
  导致 node-pty 编译时 winpty 的 `GetCommitHash.bat` 报 "is not recognized"。

```bash
npm run typecheck     # TypeScript
npm run lint          # ESLint
npm run test:unit     # Vitest 单元测试
npm run test:e2e      # Playwright Electron E2E
npm run test:security # Electron 安全基线断言
npm run release       # 打包发布（版本注入 + checksum + release notes）
```

## 架构

```text
Renderer (React + antd + Zustand)
  → Preload (contextBridge, window.teskra)
    → Electron Main
      → Teskra Runtime（AgentManager / ProcessManager / WorktreeManager /
         WorkflowEngine / PermissionManager / MemoryManager / EventBus / SQLite）
```

- npm workspaces monorepo：`apps/desktop` + `packages/contracts`（跨进程类型 + Zod Schema）+ `packages/shared`（纯函数）
- 统一错误模型：IPC 永不抛异常，一律返回 `IpcResult<T>`
- 所有进程调用经 ProcessManager / CommandRunner；所有路径经 paths 模块（数据根 `~/.teskra/`）
- Agent 协作走 **Handoff 文件契约**（`TESKRA_HANDOFF_PATH`，Zod 校验），不解析 stdout

## 文档

- [docs/teskra-implementation-plan-v2.md](docs/teskra-implementation-plan-v2.md) — 总体实现方案
- [docs/teskra-tasks.md](docs/teskra-tasks.md) — TASK 编号与验收标准（TASK-001~093）
- [docs/decisions/](docs/decisions/) — ADR 架构决策记录
- [docs/release.md](docs/release.md) — 签名与发布流程
- [AGENTS.md](AGENTS.md) — 面向 AI 编码 Agent 的开发约定

## License

[Apache-2.0](LICENSE)
