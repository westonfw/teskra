# 个人 Web 宿主

## 从本机开始

在运行 Git、Agent 和终端的主机上执行以下命令。要求 Node 22、npm、Git、至少一个已提交且位于命名分支的仓库。先确认主机上的 CLI 可以使用目标模型。仓库内路径可用空格，shell 中要加引号。

```bash
npm ci
npm run build:web
npm run web -- --workspace "/path/to/repo" --trust
```

访问 `http://127.0.0.1:7331`，输入主机打印的控制配对码。通过多个 `--workspace` 授权多个仓库，`--trust` 会把这次指定的仓库持久化为受信任。信任后仓库本地配置、提示和工作流可被加载。已经信任时省略此参数。不要将不可信仓库或包含密码的目录交给宿主。宿主只接受 Git 根目录。

默认使用桌面端的数据根。启动时会升级数据库并恢复中断记录，同一数据根只能有一个宿主。试用时可先将 `TESKRA_HOME` 指向独立绝对目录，此时桌面已有的工作区、任务和账号档案不会自动复制。切换前先退出原宿主。Web 和桌面均须使用支持当前数据库版本的构建。Web 需要 Node 22 能加载的 better-sqlite3 和 node-pty。出现原生模块加载故障时，在 Node 22 的独立检出中运行 `npm ci` 并通过 `npm run test:web` 验证。

## AI 工具检测

真实会话从 `npm run web` 启动。独立文件 `dist/session-lab.html` 只模拟对话，`npm run dev` 打开 Electron 桌面版。

使用 nvm 时，首次在项目目录运行 `nvm install 22`，之后每个新终端先运行 `nvm use`。完成构建后可运行 `node scripts/check-web-provider.mjs codex --list` 在临时仓库检测所有工具，不会向模型发送消息。该检查使用独立数据目录。实际主机中配置的可执行文件覆盖路径以网页检测结果为准。

通过侧栏「AI 工具设置」或新会话中的「管理 AI 工具」查看执行主机的工具。主机根据 AgentRegistry 逐项检测。控制设备可进行以下操作。

- 「重新检测」刷新所有注册工具的安装状态和版本。新会话的工具下拉列表保留不可用项和原因。
- 「检查连接」在临时空目录中与所选工具握手，读取登录信号和候选模型。不会发送消息、授权工具或创建会话。自动检测可复用一分钟内的结果，手动检查会刷新。CLI 已连接时可以发送，模型服务能否接受请求由实际对话确认。
- 「设为默认」写入执行主机的全局工具设置。已有会话和正在编写的消息保留原来的工具选择。
- 「真实对话测试」确认后新建隔离会话，要求工具只回复 OK。会消耗所选账号的模型额度。请在会话中核对结果。

在正在运行 Web 宿主的控制台中输入 `tools` 查看工具 ID 和状态。输入 `path codex /绝对路径/codex` 可持久化该主机的可执行文件路径，`path codex --clear` 可恢复自动查找。路径含空格时可加引号。只能在主机控制台设置，网页将自动刷新。启动参数 `--agent-path` 优先，需去掉对应参数并重启服务后才能修改。

列表中的 Codex CLI 和 Claude Code CLI 分别来自执行主机的 `codex` 和 `claude` 命令。Claude Desktop 和 ChatGPT Desktop 暂未接入。查找顺序为本次启动的 `--agent-path`、桌面配置的可执行文件覆盖路径、服务进程的 PATH、主机用户的 `~/.local/bin`。最后一项只在本机运行时生效。显式覆盖路径失效时请先修正配置，避免误用另一个工具。

例如只显示 Claude 时，先在启动服务的同一终端运行 `codex --version`。在 Windows 上运行 `where.exe codex`，在 macOS 或 Linux 上运行 `command -v codex`。如果有多份安装或宿主看不到该命令，可指定可信的 CLI 可执行文件。Windows 下使用 `.exe` 或标准 npm 的 `.cmd`，跳过 `.ps1` 和无扩展名的 shell 脚本。以下路径需替换成主机上的实际值。

```powershell
npm run web -- --workspace "D:\repo" --trust --agent-path "codex=C:\Users\me\AppData\Roaming\npm\codex.cmd"
```

```bash
npm run web -- --workspace "/path/to/repo" --trust --agent-path "codex=/absolute/path/to/codex"
```

可重复传入该参数为多个已注册工具指定路径。路径只对本次服务生效，浏览器无法指定或读取路径。指定路径仍需通过版本检测和协议握手。

| 现象 | 处理方式 |
| --- | --- |
| 没找到命令或版本检测失败 | 在启动服务的终端运行对应的 `codex --version`、`claude --version` 或 `kimi --version`。检查主机 PATH 和桌面设置中的可执行文件覆盖路径。修改 PATH 后请重启服务。 |
| 版本不兼容或握手失败 | Codex CLI 从 0.180.0 到 1.0.0 之前、Claude Code 从 2.1.358 到 3.0.0 之前的稳定版可尝试握手。新版本还需确认协议与权限策略。下表列出真实验证过的版本。 |
| 未接入原生对话 | 工具可以具有不同能力。例如 Kimi Code 安装后可在收件箱中执行任务，暂未接入 Web 多轮对话。 |
| 终端能用，网页中的模型不同 | 选择「跟随 CLI 配置」，核对所选档案或默认档案。无档案时使用主机上的 `CODEX_HOME` 或 `CLAUDE_CONFIG_DIR` 绝对路径，未设置时使用 CLI 的常规用户目录。切换目录后需新建会话。 |
| 无法创建工作树 | 检查仓库是否有提交、是否位于命名分支，以及工作树目录的写权限。 |
| Git 2.28.0 新建会话时提示「工作树或分支已变化」 | 旧版宿主使用了 [Git 2.31 才引入的路径选项](https://raw.githubusercontent.com/git/git/v2.31.0/Documentation/RelNotes/2.31.0.txt)。更新 Teskra 后执行 `npm run build:web`，按原参数重启服务并重新配对，打开原会话。确认排队消息和工作树无误后点击「恢复」，无需重新发送。 |
| 工作树分支或所属仓库不匹配 | 在主机的项目目录运行 `git worktree list`。核对会话对应的 `agent/web-…` 分支和工作树目录。确认并处理实际变动后再恢复。不要为了消除提示而删除工作树或重置改动。 |

### 使用已配置的自定义模型

保留默认选项「跟随 CLI 配置（含自定义模型）」。即使 CLI 没有返回模型列表，或列表里没有你的模型，也可以直接发送。Teskra 不要求另行登录官方账号。若模型服务要求凭据，仍由对应 CLI 的配置提供。

- Codex CLI 自行读取当前配置目录的 `config.toml`。默认选项不覆盖其中的模型和提供方。
- Claude Code 读取所选配置目录的 `settings.json`。支持顶层 `model` 和 `env` 里的 `ANTHROPIC_MODEL`、`ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL`、`ANTHROPIC_SMALL_FAST_MODEL`、`ANTHROPIC_BASE_URL`、`ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`。凭据只交给对应进程。不会加载仓库中的 Claude 配置、用户钩子或权限规则。
- 只在交互式终端临时导出的密钥、别名和自定义凭据脚本不会自动转交给原生会话。遇到认证错误时先核对宿主使用的配置目录和接口凭据。不要把密钥贴到网页中。

## 使用方式

- 选择仓库，点击「新建会话」，选择工具、执行账号和模型。默认使用主机上与此工具兼容的默认账号档案，没有默认档案时使用主机 CLI 配置。切换账号会更新可选模型。首条消息会创建独立工作树，无需先创建任务或工作流。
- 会话标题下显示绑定的工具、账号和模型。指定模型后无法在同一会话中替换。旧会话和未指定模型的新会话沿用工具默认行为。数据库首次升级至 024 后，使用同一数据目录的桌面端也需要更新。
- Enter 排队，Shift + Enter 换行，支持插话时按 Ctrl + Enter 或 ⌘ + Enter。Codex 只向当前轮次插话。Claude 支持排队。主动中断将暂停队列。侧栏「高级功能」可打开收件箱、文件、变更和终端。自定义工作流及记忆设置仍在桌面端。
- 审批按会话、轮次、请求和宿主代次绑定，60 秒无人回答时拒绝。只允许本次。提供方未返回独立送达证据时，界面会注明未确认。工具审批无法拦截所有操作。
- 关闭标签页后 Agent 可继续运行。页面刷新或换设备后按序号补读。每个会话最多保留最近 1,024 个事件，超出部分显示截断提示。排队上限 64 条且总计不超过 512 KiB。崩溃后未确认的执行不会重发。请先核对文件和记录，再恢复尚未发送的队列。
- 每轮结束释放执行额度，保留提供方会话和工作树。继续前核对主机、账号 Home、进程、工作树归属、分支、HEAD 及脏文件。进程尚存时保留额度，无法确认退出时不会冒险向复用的 PID 发信号。工作树在休眠期间变化时先暂停。超大工作树可能超过检查上限，未跟踪文件最多 4,096 个、合计 32 MiB。
- 终端允许多端查看，只有一个设备的一个标签页可以写入。回放保留最近 128 Ki 个 UTF-16 代码单元。释放、撤销或写入租约过期会结束 shell，切换面板前保存工作。文件预览只开放授权工作树中的常规文本文件，跳过隐藏路径、链接和敏感扩展名。行反馈发送前复核版本。变更页提供 Git 差异与合并预检，未跟踪文件单独列名。
- 收件箱对已有任务派发。先在桌面准备已确认的验收标准及评审人。每次执行创建独立 Run 和工作树。Review 及 Criteria Gate 通过后才能交付。单个工作区同时最多 4 次派发，每项最多尝试 3 次，深度上限 3，同一根派发最多 16 次尝试。原生对话结束不会自动交付。工作树隔离无法限制 OS 用户权限。

## 任务与团队

配对控制设备后，在侧栏选仓库，在顶部切换模式。可以直接开始任务，无需先开会话。

- **任务**　输入目标，选择执行者和评审者。验收标准可按行填写，也可留空。留空时执行者先分析项目并提出验收标准，生成有效标准后自动开始开发。无法生成时会暂停，供你补填。
- **团队**　选择负责人、开发者和评审者，点击「生成分工」。负责人建议最多四个子任务及各自的验收标准。检查范围、接口约定和依赖，修改分工后再确认。每项单独建立分支、工作树和验收记录。负责人未交付有效草案时可手动填写。

例如，输入「给订单页面增加 CSV 导出，失败时显示原因」，让负责人安排导出接口和页面下载按钮。检查前后端是否使用相同的路径、参数和错误格式，然后确认。各开发者分别决定怎样测试自己的改动。

### 高级设置

| 测试策略 | 怎样执行 |
| --- | --- |
| AI 自主测试（默认） | 执行者根据实际改动选择或编写测试，在当前工作树里运行。每轮报告命令、退出码、结果摘要和未覆盖范围，评审者独立核对。 |
| 指定测试命令 | 需要固定检查时填写一条命令及参数，例如 `npm test`。每个子任务的每轮开发后都运行这条命令，不支持管道、重定向或 `&&`。 |
| 跳过自动测试 | 适合纯文档等改动，保留代码评审和验收，结果明确显示为已跳过。 |

- 默认最多两轮，含一次返工，最多可选三轮。任务沿用工作流、账号与 CLI 配置，不继承会话历史或临时模型选择。已有指定命令的任务继续使用该命令。
- 自主测试报告来自 AI 的交付文件，由独立评审检查。宿主不会把报告中的命令再交给 shell 执行。CLI 的权限和审批机制仍然生效，工作树不提供系统级沙箱。新工作树可能缺少依赖或凭据。请勿在目标、命令或报告中写入密钥。
- 明确测试失败会触发返工，耗尽轮数后禁止交付。代码和验收通过但证据不足、核验不完整或有未覆盖范围时，需要人工确认。在「查看变更与预检」中核对差异与报告，必要时在主机补测，再确认测试结果。该操作不能覆盖测试失败，也不会合并代码。
- 多个子任务通过后，宿主在临时工作树按列表顺序检查合并冲突。自主测试模式还会让负责人针对合并后的项目运行集成测试。缺少集成证据时单独确认。按顺序查看每一步的差异并确认合并，目标分支或子任务发生意外变动会阻止交付。预览过滤隐藏文件并脱敏，合并包含完整提交。临时集成工作树会清理，按原有规则保留未合并的分支。
- 关闭网页后宿主继续执行，重新打开可查看最近的任务。切换模式会清空未提交的表单。宿主中断后不会自动重跑。生成验收标准、规划、开发、评审和集成测试均可能消耗模型额度。

## 远程与移动设备

以下命令只应在自己管理的可信网络内使用。证书须受浏览器信任且覆盖指定主机名。域名、端口和页面地址必须与 `--origin` 一致。示例中的主机、地址、仓库和证书路径需替换为实际值。

```bash
npm run web -- --workspace /srv/repo --origin https://work.example.org:7443 --bind 192.168.1.20 --cert /secure/fullchain.pem --key /secure/key.pem
```

在宿主终端输入 `pair read` 或 `pair control` 生成单次配对码，有效期 5 分钟。设备打开同源地址配对。控制设备能以主机用户身份操作终端和启动工具。只读设备也能看会话、文件和终端输出。设备授权覆盖本次启动选定的全部仓库，有效期最多 24 小时，重启失效。用 `devices` 列出授权，用 `revoke <id>` 撤销，`quit` 关闭服务。

浏览器通过同源 JSON 请求提交操作，SSE 只通知刷新。设备使用 HttpOnly、SameSite=Strict Cookie，HTTPS 额外使用 Secure 和 __Host- 前缀。主机校验 Host、Origin、方法、协议版本、请求大小和资源归属。版本不兼容返回 HTTP 426。Node 宿主不提供桌面凭据库。原生管道只传递受限环境和当前档案的 CLI Home。请参阅[安全模型](security-model.md)。

## 验证记录

### 2026-12-29 自主测试

- 在 Linux 临时仓库中运行真实 CLI。只给目标时，Codex 生成验收标准，完成开发并报告一条测试，评审和验收通过后可预览交付。可用 `node scripts/check-web-provider.mjs codex --live-auto` 复验，会使用模型额度。
- 给定验收标准时，Codex 报告两条测试，评审核验后可预览交付。Claude Code 报告两条测试和一项未覆盖范围，验收通过后仍需人工核实，无法直接合并。
- Git 2.28.0 下验证三种策略、验收标准补充、缺少证据、返工、取消、分支冲突、集成检查和依次交付。多分支场景使用临时仓库与模拟 CLI。尚未在 Windows、WSL2 和实体手机上验证。

### 2026-12-29 任务与团队

- Linux、Node 22、Git 2.28.0 下，11 项 Web 任务和完整工作流集成测试通过。临时仓库配合测试 CLI 验证分工、并行分支、失败拦截、返工、取消、只读限制、预览过期拒绝与确认合并。浏览器测试覆盖模式切换、手动补充分工和取消。
- 在临时仓库中使用已有 Codex CLI 和 Claude Code，分别完成一次文件开发、测试、评分和交付预览。Claude Code 另通过团队规划验证，收到有效分工后取消。未让真实模型执行多分支合并。Windows 11、WSL2、实体手机和 Kimi 尚未实机验证。
- Claude Code 的开发步骤需要允许自动编辑，受限评审只需写入自己的交付目录。曾遇到评审文件为空或缺少可归属评分，修正了 [Claude Code 的绝对路径权限规则](https://code.claude.com/docs/en/permissions) 和交付提示。模型可能遗漏必填字段，缺少有效评分仍会阻止交付。
- 执行 `npm run build:web` 后，`node scripts/check-web-provider.mjs codex --live-job` 可验证单项任务直至交付预览，`node scripts/check-web-provider.mjs claude --live-plan` 可验证团队分工。两条命令均调用真实模型并可能使用额度，请按需执行。
- 全量 Vitest 通过 2,874 项，跳过 3 项。Electron 首次测试有一项因临时工作区未信任而回退到真实工具，已改为启动前检查测试配置。软件渲染下重跑全部 27 项通过。

### 2026-12-29 会话与工具设置

Linux、Node 22.24.0 和 Chrome 下，在临时 Git 仓库中完成以下验证。

- 使用 Git 2.28.0、包含中文和空格的路径复现旧版宿主在首次发送前暂停。更新后从原队列恢复，测试工具只收到一次原消息，新会话也能发送。Git 2.28.0 和 2.53.0 均通过 Web 回归。Windows 实机待验证。
- 自定义模型回归使用真实 CLI、隔离的配置目录和本机模拟模型服务。Codex 未登录官方账号，候选列表不含自定义模型，两轮请求均使用配置的模型。Claude Code 分别验证 `model`、`ANTHROPIC_MODEL`、模拟令牌、模拟 API 密钥和显式选模，均收到预期回复。
- Codex CLI 与 Claude Code CLI 使用已登录账号进行无提示检查，分别返回 9 和 14 个模型。数量取决于账号和 CLI。另用空配置目录验证未登录状态。
- 两个工具均通过指定模型的两轮对话、恢复、跨账号目录拒绝及浏览器选模测试。在设置面板确认真实测试后，隔离会话收到 OK，刷新仍保留所选模型。
- 使用隔离目录和精简 PATH 验证主机识别。控制台指定 Codex 路径后状态从未检测到变为可用，清除后恢复自动查找。使用模拟账号验证跨账号模型拒绝和重试的幂等性。
- Chrome 桌面与 375 像素宽的视口通过空列表恢复、默认工具保存、登录状态刷新、草稿保留、只读权限及会话恢复回归。HTTPS 使用本机回环地址。未验证 Windows 11、WSL2 或实体手机。
- 自定义模型修复后，Vitest 通过 238 个文件、2,846 项用例，另有 3 项默认跳过。两项真实账号登录探测独立运行通过。
- Web 和桌面构建、类型检查、Lint、格式与 Electron 安全基线通过。Wayland 下前两项桌面测试在点击工作区菜单时超时，切换至 X11 软件渲染后全套 27 项通过。

### 2026-12-28 原生对话与工具检测

2026-12-28 在 Linux、Node 22.24.0 上使用临时仓库和获授权的主机 CLI 账号实测。模型只收到合成提示。两轮测试先发送随机短码，休眠后重新打开同一提供方会话，在第二轮不提供原码的情况下要求复述。两端均通过，换到另一 CLI Home 时均在入队前拒绝。限额检查只查询现有配额窗口，未主动耗尽账号或制造真实 429。

| 路径 | 真实验证 | 范围 |
| --- | --- | --- |
| Codex CLI 0.180.0 | 两轮、命令审批拒绝、插话、中断、额度查询、跨 Home 拒绝 | [App Server](https://developers.openai.com/codex/app-server/) 的 stdio 通道。只读沙箱，审批按需。收到 turn/started 后才能发控制命令 |
| Claude Code 2.1.358 + Agent SDK 0.3.357 | 两轮、Write 审批拒绝、中断、额度查询、跨 Home 拒绝 | 由 ProcessManager 接管子进程。只开放文件类工具，写入需审批。额度查询使用该版本 SDK 的实验接口 |
| Chrome 与 HTTPS | 配对、刷新、撤销、移动宽度、终端、代码反馈、宿主重启 | 浏览器使用测试 Agent、真实 SQLite/Git/PTY。HTTPS 在本机回环使用临时证书测试，未做外网或实体手机验证 |
| 两轮交付 | 工作流、自动提交时序、评审快照、评分、同名产物隔离 | 真实 Git、SQLite 及编排服务，使用测试 CLI |
| Windows 11 和 WSL2 | 待实机验证 | 路径、账号隔离、启动及进程树清理均未勾选。WSL 使用发行版内的独立 Node 宿主 |

原生入口不可用时保留桌面 exec 与终端。生产使用前还需核实账号适用的服务条款，参见 [Claude Code 使用说明](https://code.claude.com/docs/en/legal-and-compliance)。保留原有自动提交策略，临时评审快照清理时后台提交可能记录 Git 告警。发生告警请核对对应 Run 的评审与交付状态。

同一 Linux 环境的回归结果如下。

- 236 个 Vitest 文件通过，共 2,813 项通过，3 项跳过。另行开启的两个真实额度探针均通过。
- Linux 精简 PATH 和独立用户目录下，实测只显示 Claude Code CLI，补充 Codex 命令后，Chrome 移动视口可重新检测出 Codex，并保留先前的工具选择。启动时通过 `--agent-path` 为两个工具分别指定绝对路径也已验证。
- 工具检测更新后，用 Chrome 分别选择本机 Codex 和 Claude Code，两者均通过配对、重新检测和真实回复验证。使用测试工具模拟空列表，重新检测后保留草稿并可发送。本机未安装 Kimi，未做其真实执行验证。
- Chrome 桌面与移动宽度浏览器测试、HTTPS 配对和撤销、构建、类型检查、格式、Lint、任务文档一致性与 Electron 安全基线均通过。
- Electron 全套第一次运行通过 26 项。账号切换场景引用了已过期的固定重置时间，改用相对窗口后单独复跑和 Playwright `--last-failed` 均通过。桌面回归在 X11 软件渲染下执行。

### 可复验命令

```bash
npm run test:web
npm run test:web:tls
```

前者要求 Playwright Chromium，已安装 Chrome 时可设置 `TESKRA_WEB_BROWSER=chrome`。后者要求 OpenSSL 和已构建的 Web 产物。两者均不请求模型。

以下命令使用执行主机的真实 CLI。只有 `--inspect` 及登录、额度探针不发送模型消息。`--live-model` 选取 CLI 返回的首个模型并核对两轮回复，`--browser-model` 在浏览器中选模并核对回复与会话绑定。`--controls` 对临时仓库请求写入并拒绝，随后验证中断。真实对话消耗额度，只在获得授权时运行。

```bash
node scripts/check-web-provider.mjs codex --inspect
node scripts/check-web-provider.mjs claude --inspect
node scripts/check-web-provider.mjs codex --live-model
node scripts/check-web-provider.mjs claude --live-model
node scripts/check-web-provider.mjs codex --browser-model
node scripts/check-web-provider.mjs claude --browser-model
node scripts/check-web-provider.mjs codex --live
node scripts/check-web-provider.mjs claude --live
node scripts/check-web-provider.mjs codex --browser
node scripts/check-web-provider.mjs claude --browser
node scripts/check-web-provider.mjs codex --controls
node scripts/check-web-provider.mjs claude --controls
TESKRA_LIVE_PROVIDER_TEST=1 npm run test:unit -- apps/desktop/src/main/native/providers/providers.test.ts
TESKRA_LIVE_QUOTA_TEST=1 npm run test:unit -- apps/desktop/src/main/native/providers/providers.test.ts
```
