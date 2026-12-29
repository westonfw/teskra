# Teskra Web 与客户端发行（TASK-181）

按 [ADR-0020](decisions/0020-shared-server-and-client.md)，服务端与客户端使用根目录 `package.json` 中的同一版本。浏览器和客户端加载执行主机提供的页面。客户端还可以启动自带的同版本服务。单独部署服务端无需安装 Electron。

旧版 `apps/desktop` 继续冻结。旧版的[发行脚本](../scripts/release.mjs)、`scripts/make-checksums.mjs` 和 Electron 构建入口仅留作历史参考。验收升级与回退前保留旧源码。

## 生成候选包

用官方 Node 22 发行版，在目标操作系统与架构上打包。构建前同步根包、工作区及 npm 锁文件中的版本，保留原生依赖安装脚本。Linux 构建机需要 Python 3、make 和 C++ 编译器。构建工具、原生模块及 Electron 分发包可能需要网络。

```sh
npm ci
npm run release:web
npm run release:checksums -- --verify
```

只部署服务端到此即可。需要客户端时，在原生 Windows 或 Linux 上运行以下命令，它会重新构建服务端。

```sh
npm run release
npm run release:checksums -- --verify
```

| 命令 | 结果 |
| --- | --- |
| `npm run release:web` | 暂存 `dist/service/`，生成独立 Web 包、版本索引和校验和 |
| `npm run release:client` 或 `npm run dist` | 先执行 `release:web`，再生成当前平台客户端。单独使用后需运行 `npm run release:checksums` 更新索引 |
| `npm run release` | 同时生成服务、客户端并核对解包资源，写入完整索引 |
| `npm run release:checksums -- --verify` | 读取同版本产物并复算校验和，不运行下载的程序 |

每次重新暂存时，上次带生成标识的 `dist/service/` 与 `dist/release/` 会一并转存到 `dist/previous-*/`。遇到没有标识的非空目录时停止，先核对并另存内容。请在验收完成后按需清理旧副本。请勿将用户数据、签名证书、密钥或人工维护的文件放在构建目录内。

## 分发文件

只分发 `dist/release/` 下索引列出的包和两份清单。不要上传解包目录、调试配置或整个 `dist/`。

- `Teskra-Server-<版本>.tar.gz` 含构建好的页面、Node 服务、命令行入口、许可和运行依赖锁文件。依赖按根锁文件的生产依赖关系提取，保留嵌套版本、peer 依赖和可选平台包。已打包的工作区源码无需另行安装。
- `Teskra-Client-<版本>-win-x64.exe` 为当前用户安装的 NSIS 安装包。Linux x64 对应 `Teskra-Client-<版本>-linux-x86_64.AppImage`。运行 Linux 包前给文件执行权限。架构不同，文件名相应变化。
- `release.json` 包含版本、Node 要求、文件名、字节数及 SHA-256。`SHA256SUMS.txt` 同时覆盖包与索引。在对应目录运行 `sha256sum -c SHA256SUMS.txt`，或在 PowerShell 用 `Get-FileHash -Algorithm SHA256 <文件>` 对照可信渠道取得的校验和。不同系统的构建分别保留各自的清单。安装包签名与时间戳可能使多次构建的字节不同。

客户端使用 `apps/client/electron-builder.yml`。`out/main.mjs` 和连接选择器放在应用归档内。`resources/service/` 单独携带服务、网页、Node 22 可执行文件、对应许可和由 `npm ci --prefix dist/service --omit=dev` 安装的运行依赖。若 Node 发行版将许可放在其他目录，用 `TESKRA_NODE_LICENSE` 指向该版本的 `LICENSE` 文件。原生依赖由 Node 加载，保持 `npmRebuild: false`。AI 工具沿用执行主机上的 CLI 及其配置。

## 独立部署

解压到新的版本目录，切勿覆盖正在运行的旧版。以下示例在已校验的压缩包旁执行，替换实际版本号。

```sh
tar -xzf Teskra-Server-0.1.0.tar.gz
cd teskra-server
npm ci --omit=dev --no-audit --no-fund
npm start
```

目标主机需要 Node 22、Git 和相应 CLI。没有适用预编译包时还需原生编译工具。默认地址为 `http://127.0.0.1:7331`。从启动控制台取得一次性配对码。需要打开项目时可执行 `npm start -- --workspace "<项目绝对路径>"`。远程部署须配置 HTTPS 与可信证书，具体参数和设备撤销见[宿主说明](web-host.md)。在客户端选择连接已运行的主机，即可和浏览器共享同一份会话。

## 手动工作流与签名

[Release 工作流](../.github/workflows/release.yml) 仅接受手动触发，Windows 和 Linux 分开构建。工作流只上传 Actions 候选产物。默认产生未签名包。仅在可信提交上勾选 `sign_windows`，并配置 GitHub Secrets `TESKRA_CSC_LINK`（Base64 编码的 PFX）和 `TESKRA_CSC_KEY_PASSWORD`。证书仅交给 Windows 打包步骤。请求签名后，如缺少凭据或安装程序 Authenticode 验证失败，工作流停止。

本地签名可在打包进程中提供 `CSC_LINK` 与 `CSC_KEY_PASSWORD`。分发前在 Windows 用 `signtool verify /pa <安装包>` 核对签名与发布者，并复核第三方依赖的分发条件。

## 升级与回退

1. 记录旧版本、启动参数、项目位置、任务状态与原清单，保存可用的旧版部署目录或安装包。先完成或安全停止执行中的任务。关闭托盘窗口可能只会隐藏客户端，请从托盘退出托管服务，独立服务在主机控制台输入 `quit`。确认没有进程继续写入。
2. 在停机状态备份整个 `TESKRA_HOME`（默认 `~/.teskra/`），包括数据库及其旁文件、配置、账号、工作树与运行记录。另行保护项目仓库和未提交修改。限制备份访问权限。先用隔离副本演练迁移，注意工作树、Git 引用和配置中的绝对路径，防止副本写入原仓库。
3. 一次只启动一个服务写入该数据目录。检查版本、历史会话、待审批、任务队列、工作树归属与终端。再用浏览器和客户端连接同一主机，确认断线重连和访问权限。
4. 如需回退，先停新服务并保留升级后的数据副本，核对新产生的提交和未提交修改。将升级前整份备份恢复到原位置，切回同版旧程序与配置。不得让旧程序直接打开新版本已迁移的数据库。重新核对项目、设备授权和中断任务，避免重复投递。

**尚待实机验收**　Windows 11 与 WSL2 的安装、真实签名、首次升级、原生模块、双端协作、任务保活和完整回退仍须单独验证。Linux AppImage、HTTPS 与真实设备也需逐项记录。签名与校验和不能代替这些验收。
