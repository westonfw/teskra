import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline'
import { fileURLToPath, URL } from 'node:url'

async function main() {
  const { values } = parseArgs({
    options: {
      workspace: { type: 'string', multiple: true, default: [] },
      origin: { type: 'string', default: 'http://127.0.0.1:7331' },
      bind: { type: 'string' },
      cert: { type: 'string' },
      key: { type: 'string' },
      trust: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  })
  if (values.help || !values.workspace.length) {
    console.log(
      'npm run web -- --workspace <git-root> [--trust] [--origin https://host:port --bind address --cert cert.pem --key key.pem]',
    )
    if (!values.help) process.exitCode = 1
    return
  }
  if (!!values.key !== !!values.cert) throw new Error('TLS configuration incomplete')
  const { startWebHost, WebFault } = await import('../apps/desktop/out/server/host.mjs')
  const tls = values.cert
    ? { cert: await readFile(values.cert), key: await readFile(values.key) }
    : undefined
  let app
  try {
    app = await startWebHost({
      origin: values.origin,
      bind: values.bind,
      assets: fileURLToPath(new URL('../apps/desktop/out/web/', import.meta.url)),
      tls,
      workspaces: values.workspace,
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
  console.log('原生会话', app.agents.join(', ') || '不可用，请检查 CLI 版本。')
  console.log('凭据库不可用。控制设备可以访问终端，仅向可信设备提供配对码。')
  console.log('可用命令 pair read | pair control | devices | revoke <id> | quit')
  issue('control')
  let stopping = false
  async function stop() {
    if (stopping) return
    stopping = true
    input.close()
    await app.close()
  }
  input.on('line', (line) => {
    const [cmd, arg] = line.trim().split(/\s+/)
    try {
      if (cmd === 'pair' && (arg === 'read' || arg === 'control')) issue(arg)
      else if (cmd === 'devices') console.table(app.devices())
      else if (cmd === 'revoke' && arg) app.revoke(arg)
      else if (cmd === 'quit') void stop()
    } catch {
      console.error('主机命令失败。')
    }
  })
  process.once('SIGINT', () => void stop())
  process.once('SIGTERM', () => void stop())
}
main().catch(() => {
  console.error('无法启动 Web 宿主。请检查 Node 22 原生模块、构建、证书、监听端口及工作区参数。')
  process.exitCode = 1
})
