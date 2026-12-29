import { access, readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute, parse as parsePath, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline'
import { fileURLToPath, URL } from 'node:url'

const standalone =
  createRequire(import.meta.url)('../package.json').name === '@teskra/server-release'
const buildDirectory = new URL(standalone ? '../' : '../apps/server/out/', import.meta.url)
const usage =
  'npm run web -- [--workspace <项目>] [--root <允许浏览的绝对目录>] [--trust] [--agent-path <id>=<absolute-path> ...] [--origin https://host:port --bind address --cert cert.pem --key key.pem]'
class SetupError extends Error {}

function validAgentId(id) {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) &&
    !Object.hasOwn(Object.prototype, id) &&
    id !== 'prototype'
  )
}

function validAgentPath(path) {
  return (
    !/[\p{Cc}\u2028\u2029]/u.test(path) &&
    isAbsolute(path) &&
    // A single leading slash on Windows depends on the current drive.
    (sep !== '\\' || parsePath(path).root.length > 1)
  )
}

function parseAgentPaths(entries) {
  if (!entries) return undefined
  const paths = Object.create(null)
  for (const entry of entries) {
    const split = entry.indexOf('=')
    const id = entry.slice(0, split)
    const path = entry.slice(split + 1)
    if (split < 1 || !validAgentId(id) || !validAgentPath(path)) {
      throw new SetupError(
        '请用 --agent-path 工具ID=可执行文件绝对路径 指定 CLI，含空格时用引号包住整个参数值。',
      )
    }
    if (Object.hasOwn(paths, id)) throw new SetupError('每个工具只能指定一次 --agent-path。')
    paths[id] = path
  }
  return paths
}

const pathUsage = 'path <工具ID> <可执行文件绝对路径> | path <工具ID> --clear'

// Local stdin only. Do not log the command, raw CLI output or host exceptions.
export async function runToolCommand(line, app, agentPaths, output = console) {
  if (!Array.isArray(app.agentChecks)) {
    return output.error('当前宿主尚不支持工具命令，请运行 npm run build:web 并重启服务。')
  }
  if (line === 'tools') {
    output.table(
      app.agentChecks.map(({ agentType, name, status, version, overridden }) => ({
        工具ID: agentType,
        名称: name,
        状态: status,
        版本: version ?? '—',
        路径: overridden ? '手动指定' : '自动检测',
      })),
    )
    return
  }
  const match = /^path +(\S+) +(.+)$/u.exec(line)
  if (!match || !validAgentId(match[1])) return output.error(pathUsage)
  const [, id, value] = match
  if (agentPaths && Object.hasOwn(agentPaths, id)) {
    return output.error('该工具由启动参数指定。请去掉对应的 --agent-path 并重启服务后再修改。')
  }
  if (!app.agentChecks.some((check) => check.agentType === id)) {
    return output.error('未注册该工具，请用 tools 查看工具 ID。')
  }
  const path = value === '--clear' ? null : value.replace(/^(["'])(.*)\1$/u, '$2')
  if (path !== null && !validAgentPath(path)) return output.error(pathUsage)
  try {
    await app.setAgentPath(id, path)
  } catch {
    return output.error('更新失败，请检查工具路径和执行权限，用 tools 查看检测结果。')
  }
  output.log(
    path === null ? '已恢复自动检测，网页会自动刷新。' : '已更新工具路径，网页会自动刷新。',
  )
}

export function parseWebArgs(args, version = process.versions.node) {
  const { values } = parseArgs({
    args,
    options: {
      root: { type: 'string', multiple: true, default: [] },
      workspace: { type: 'string', multiple: true, default: [] },
      'agent-path': { type: 'string', multiple: true },
      origin: { type: 'string', default: 'http://127.0.0.1:7331' },
      bind: { type: 'string' },
      cert: { type: 'string' },
      key: { type: 'string' },
      trust: { type: 'boolean' },
      help: { type: 'boolean' },
      rebuild: { type: 'boolean' },
    },
  })
  if (values.help) return values
  if (!version.startsWith('22.')) {
    throw new SetupError(
      `当前为 Node ${version}，Web 宿主需要 Node 22。请先切换版本（使用 nvm 时运行 nvm install 22 和 nvm use 22），再运行 npm ci 和 npm run build:web。\n${usage}`,
    )
  }
  if (values.workspace.some((path) => !path.trim())) {
    throw new SetupError(`--workspace 后请提供项目目录。\n${usage}`)
  }
  if (values.root.some((path) => !validAgentPath(path)))
    throw new SetupError('--root 后请提供绝对目录。')
  const origin = new URL(values.origin)
  if (origin.origin !== values.origin || !['http:', 'https:'].includes(origin.protocol)) {
    throw new SetupError('请将 --origin 设为协议和主机（可带端口），不要附加路径、末尾斜杠或凭据。')
  }
  if (origin.port === '0') throw new SetupError('请在 --origin 中指定 1 至 65535 之间的固定端口。')
  if (origin.protocol === 'https:') {
    if (!values.cert || !values.key) throw new SetupError('HTTPS 需要同时指定 --cert 和 --key。')
  } else if (
    origin.hostname !== '127.0.0.1' ||
    (values.bind ?? '127.0.0.1') !== '127.0.0.1' ||
    values.cert ||
    values.key
  ) {
    throw new SetupError(
      'HTTP 仅支持 127.0.0.1。远程访问请指定 HTTPS 的 --origin、--cert 和 --key。',
    )
  }
  values.agentPaths = parseAgentPaths(values['agent-path'])
  delete values['agent-path']
  return values
}

export async function loadWebHost(out = buildDirectory) {
  const entry = new URL('server/host.mjs', out)
  const assets = new URL('web/', out)
  try {
    await Promise.all([access(entry), access(new URL('web.html', assets))])
  } catch {
    throw new SetupError('找不到可读的 Web 服务或页面文件。请在项目根目录运行 npm run build:web。')
  }
  // better-sqlite3 loads its native binding lazily. Without this probe, a
  // broken installation is reported as a TESKRA_HOME lock conflict.
  try {
    const requireHost = createRequire(entry)
    requireHost('node-pty')
    const Database = requireHost('better-sqlite3')
    new Database(':memory:').close()
  } catch {
    throw new SetupError(
      '无法加载 node-pty 或 better-sqlite3。请在 Node 22 下运行 npm ci 和 npm run build:web。',
    )
  }
  return { ...(await import(entry.href)), assets: fileURLToPath(assets) }
}

async function main() {
  const values = parseWebArgs(process.argv.slice(2))
  if (values.help) return console.log(usage)
  // A fresh checkout can start with just npm run web. Keep repeat startup
  // fast, including machines that only deploy the prebuilt host and page.
  const out = buildDirectory
  const built = await Promise.all([
    access(new URL('server/host.mjs', out)),
    access(new URL('web/web.html', out)),
  ]).then(
    () => true,
    () => false,
  )
  if (standalone && (values.rebuild || !built))
    throw new SetupError('请重新解压完整的服务端发行包。')
  if (values.rebuild || !built) {
    console.log('正在构建 Web 工作台…')
    await import('./build-web.mjs')
    await import('./build-web-host.mjs')
  }
  const { startWebHost, WebFault, assets } = await loadWebHost(out)
  for (const path of values.workspace) {
    const directory = await stat(path).catch(() => null)
    if (!directory?.isDirectory())
      throw new SetupError('无法访问 --workspace 目录，请检查路径和读取权限。')
  }
  let tls
  if (values.cert) {
    try {
      tls = { cert: await readFile(values.cert), key: await readFile(values.key) }
    } catch {
      throw new SetupError('无法读取 --cert 或 --key，请检查证书和私钥的路径与权限。')
    }
  }
  let app
  try {
    app = await startWebHost({
      origin: values.origin,
      bind: values.bind,
      assets,
      tls,
      workspaces: values.workspace,
      projectRoots: values.root,
      agentPaths: values.agentPaths,
      trust: !!values.trust,
    })
  } catch (error) {
    if (error instanceof WebFault) {
      console.error(error.message)
      process.exitCode = 1
      return
    }
    throw error
  }
  const input = createInterface({ input: process.stdin })
  const issue = (role) => console.log(role, '单次配对码（5 分钟有效）', app.pair(role))
  console.log('Teskra Web', values.origin)
  console.log('原生会话', app.agents.join(', ') || '未发现可用工具，请在网页查看检测结果。')
  console.log(
    'Web 凭据库不可用，AI 工具使用主机上的 CLI 配置。控制设备可以访问终端，仅向可信设备提供配对码。',
  )
  console.log('可用命令 pair read | pair control | devices | revoke <id> | quit')
  console.log('AI 工具命令 tools | ' + pathUsage)
  console.log(
    tls
      ? '为远程控制设备临时开放项目目录，请在此窗口输入 allow <绝对目录>。'
      : '在网页「项目管理 → 添加项目」选择并授权目录。也可在此窗口输入 allow <绝对目录> 临时授权。',
  )
  issue('control')
  let stopping = false
  async function stop() {
    if (stopping) return
    stopping = true
    input.close()
    await app.close()
  }
  process.once('SIGINT', () => void stop())
  process.once('SIGTERM', () => void stop())
  // A tools or quit command must not overtake an in-progress path update.
  for await (const line of input) {
    if (stopping) break
    const [cmd, arg] = line.trim().split(/\s+/)
    try {
      if (cmd === 'pair' && (arg === 'read' || arg === 'control')) issue(arg)
      else if (cmd === 'allow') {
        const path = line
          .trim()
          .slice(cmd.length)
          .trim()
          .replace(/^"(.+)"$/u, '$1')
        if (!validAgentPath(path)) console.error('请在 allow 后输入项目父目录的绝对路径。')
        else {
          await app.allowRoot(path)
          console.log('已授权目录，请在网页项目管理中刷新。')
        }
      } else if (cmd === 'devices') console.table(app.devices())
      else if (cmd === 'revoke' && arg) app.revoke(arg)
      else if (cmd === 'tools' || cmd === 'path')
        await runToolCommand(line.replace(/^ +| +$/gu, ''), app, values.agentPaths)
      else if (cmd === 'quit') await stop()
    } catch (error) {
      console.error(error instanceof WebFault ? error.message : '主机命令失败。')
    }
  }
}

// Do not print arbitrary argv, URLs, certificate paths, or dependency errors.
export function startupMessage(error) {
  if (error instanceof SetupError) return error.message
  const code = typeof error?.code === 'string' ? error.code : ''
  if (code.startsWith('ERR_PARSE_ARGS_')) return `启动参数无效。\n${usage}`
  if (code === 'ERR_INVALID_URL') return '无效的 --origin，例如 http://127.0.0.1:7331。'
  if (code === 'EADDRINUSE')
    return '监听端口已被占用，请关闭冲突的服务，或使用其他端口（如 --origin http://127.0.0.1:7332）。'
  if (code === 'EADDRNOTAVAIL' || code === 'ENOTFOUND')
    return '无法监听 --bind 指定的地址，请检查主机网络配置。'
  if (code === 'EACCES' || code === 'EPERM')
    return '权限不足，请检查监听端口及 TESKRA_HOME 的读写权限。'
  if (code.startsWith('ERR_OSSL_') || code.startsWith('ERR_SSL_'))
    return '无法配置 HTTPS，请检查证书和私钥是否匹配、格式是否正确。'
  if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND')
    return 'Web 宿主缺少依赖。请在 Node 22 下运行 npm ci 和 npm run build:web。'
  return '无法启动 Web 宿主。请查阅 docs/web-host.md 并检查主机日志。'
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(startupMessage(error))
    process.exitCode = 1
  })
}
