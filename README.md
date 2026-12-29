# Teskra

**Orchestrate your coding agents.**

Teskra 是一个自托管的多 Agent 编程工作台。通过浏览器连接执行主机，使用 Codex CLI、Claude Code 等工具进行对话、开发任务和团队协作。

**当前以 Web 为唯一前端开发主线。** 旧 Electron 界面已冻结，源码保留。新客户端与浏览器加载同一套页面，可连接本机或远程服务。新入口已完成静态构建，尚待实机验证。详见 [Web 与客户端统一计划](docs/web-first.md)。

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

## 使用新客户端

从源码试用时，先按上文安装依赖，再运行 `npm run setup:client` 下载客户端运行环境。执行 `npm run client` 构建并打开主机选择器。

- **打开本机工作台** 优先连接本机 7331 端口上的 Teskra。已运行的主机从原终端获取配对码。由客户端启动服务时，使用「主机」菜单获取配对码、授权项目目录和撤销设备。
- **连接已有服务** 输入可信 HTTPS 主机地址，使用该主机签发的配对码。项目、CLI 和文件都在执行主机上。不同设备连接同一台主机即可共同查看进度。
- 关闭窗口会隐藏到托盘。退出客户端时，如有托管服务会提示是否停止。需要持续运行的任务建议使用独立服务。

用「待办与诊断」查看跨项目审批和执行状态。「AI 工具设置」可管理账号档案。隔离会话完成后，从变更页面预览合并，核对提交后再确认。详见 [具体操作](docs/web-host.md#待办与交付)。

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

| 命令                                                             | 用途                                                                   |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `npm ci`                                                         | 根据锁文件安装依赖，保留 Node 原生模块的安装脚本                       |
| `npm run dev`                                                    | 重新构建 Web 前端与宿主并启动，支持 `-- --root "D:\Projects"` 等参数   |
| `npm run web`                                                    | 使用已有构建启动，缺少产物时先构建                                     |
| `npm run build`                                                  | 构建 Web 页面和 Node 服务，不启动进程                                  |
| `npm run typecheck`                                              | 检查 Web、服务端和共享包的类型                                         |
| `npm run typecheck:client`、`npm run build:client`               | 检查和构建可选外壳，不启动应用                                         |
| `npm run release:web`、`npm run release`                         | 构建独立 Web 包或当前平台的全套候选包，详见[发行说明](docs/release.md) |
| `npm run lint`、`npm run format:check`                           | 静态分析和格式检查                                                     |
| `npm run test:unit`、`npm run test:e2e`、`npm run test:security` | Web 与共享模块、浏览器、HTTPS 和设备授权验证                           |

更新代码后重启开发服务使更改生效。已经从旧桌面环境安装过依赖且遇到原生模块加载错误时，在独立检出中重新执行 `npm ci`。旧客户端仍保留在 `apps/desktop`，不参与上述构建。

Windows 从源码编译 node-pty 时需要 Visual Studio C++ 桌面开发工具链。遇到 `MSB8040` 可检查 MSVC 对应版本的 x64/x86 Spectre 缓解库。

## 架构

```text
Web UI（React + Ant Design + Zustand）
  → HTTP / SSE（同源、设备配对、角色校验）
    → Node.js Server
      → Teskra Runtime（Agent、Git、终端、工作流、权限、SQLite）
```

- 前端、服务端、可选客户端和执行引擎分别位于 `apps/web`、`apps/server`、`apps/client` 和 `packages/runtime`。公共协议与纯函数位于 `packages/contracts` 和 `packages/shared`。
- 所有进程调用经 ProcessManager 或 CommandRunner。数据根默认为 `~/.teskra/`，支持 `TESKRA_HOME`。
- Agent 交付使用 Handoff 文件契约，经 Zod 校验。状态和操作结果保存在执行主机。

## 文档

- [docs/teskra-implementation-plan-v2.md](docs/teskra-implementation-plan-v2.md) — 总体实现方案
- [docs/teskra-tasks.md](docs/teskra-tasks.md) — TASK 编号与验收标准（TASK-001~181）
- [docs/decisions/](docs/decisions/) — ADR 架构决策记录
- [docs/release.md](docs/release.md) — 签名与发布流程
- [AGENTS.md](AGENTS.md) — 面向 AI 编码 Agent 的开发约定

## License

[Apache-2.0](LICENSE)
