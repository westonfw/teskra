# Teskra

**Orchestrate your coding agents.**

Teskra 是一个自托管的多 Agent 编程工作台。通过浏览器连接执行主机，使用 Codex CLI、Claude Code 等工具进行对话、开发任务和团队协作。

**当前以 Web 为唯一前端开发主线。** 旧 Electron 界面已冻结，源码保留。Web 核心流程完善后，客户端将复用同一套页面并支持连接本机或远程服务。详见 [Web 与客户端统一计划](docs/web-first.md)。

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

想先排队、稍后开发时，在「会话 → 收件箱」创建任务、确认验收标准，按需选择评审工具并手动开始执行。详见 [收件箱](docs/web-host.md#收件箱)。

**升级提醒**　首次启动会迁移至数据库版本 025。升级前请备份数据，旧版客户端可能无法打开升级后的数据库。试用时可将 `TESKRA_HOME` 指向独立目录。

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

## 开发与构建

在仓库根目录使用 Node 22 和 npm。原生模块需要可用的预编译包或本机编译工具链。Windows 可使用 PowerShell 或 cmd，WSL2 内启动时使用 Linux 路径。

| 命令 | 用途 |
| --- | --- |
| `npm ci` | 根据锁文件安装依赖，保留 Node 原生模块的安装脚本 |
| `npm run dev` | 重新构建 Web 前端与宿主并启动，支持 `-- --root "D:\Projects"` 等参数 |
| `npm run web` | 使用已有构建启动，缺少产物时先构建 |
| `npm run build` | 构建 Web 页面和 Node 服务，不启动进程 |
| `npm run typecheck` | 检查 Web、服务端和共享包的类型 |
| `npm run lint`、`npm run format:check` | 静态分析和格式检查 |
| `npm run test:unit`、`npm run test:e2e`、`npm run test:security` | Web 与共享模块、浏览器、HTTPS 和设备授权验证 |

更新代码后重启开发服务使更改生效。已经从旧桌面环境安装过依赖且遇到原生模块加载错误时，在独立检出中重新执行 `npm ci`。旧客户端维护工具见 [历史发布说明](docs/release.md)。

Windows 从源码编译 node-pty 时需要 Visual Studio C++ 桌面开发工具链。遇到 `MSB8040` 可检查 MSVC 对应版本的 x64/x86 Spectre 缓解库。

## 架构

```text
Web UI（React + Ant Design + Zustand）
  → HTTP / SSE（同源、设备配对、角色校验）
    → Node.js Server
      → Teskra Runtime（Agent、Git、终端、工作流、权限、SQLite）
```

- Web 和 Runtime 源码暂时位于 `apps/desktop`，公共协议与纯函数位于 `packages/contracts` 和 `packages/shared`。
- 所有进程调用经 ProcessManager 或 CommandRunner。数据根默认为 `~/.teskra/`，支持 `TESKRA_HOME`。
- Agent 交付使用 Handoff 文件契约，经 Zod 校验。状态和操作结果保存在执行主机。

## 文档

- [docs/teskra-implementation-plan-v2.md](docs/teskra-implementation-plan-v2.md) — 总体实现方案
- [docs/teskra-tasks.md](docs/teskra-tasks.md) — TASK 编号与验收标准（TASK-001~093）
- [docs/decisions/](docs/decisions/) — ADR 架构决策记录
- [docs/release.md](docs/release.md) — 签名与发布流程
- [AGENTS.md](AGENTS.md) — 面向 AI 编码 Agent 的开发约定

## License

[Apache-2.0](LICENSE)
