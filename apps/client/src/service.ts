import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app } from 'electron'
import {
  companionFrame,
  companionPrefix,
  type CompanionFrame,
  type CompanionRequest,
} from '@teskra/contracts/companion'
import { createPipeProcessManager } from '@teskra/runtime/process/managed-pipe'
import { createWorkspaceRuntime, hostWorkspaceRef } from '@teskra/runtime/workspace/runtime'

const manager = createPipeProcessManager()
type Response = Extract<CompanionFrame, { type: 'response' }>

export function launch(onPending: (count: number) => void) {
  const runtime = createWorkspaceRuntime(hostWorkspaceRef())
  if (!runtime.ok) throw Error('本机运行环境不可用。')
  const base = app.isPackaged
    ? join(process.resourcesPath, 'service')
    : fileURLToPath(new URL('../../server/out/', import.meta.url))
  const node = app.isPackaged
    ? join(base, 'bin', runtime.data.ref.kind === 'windows' ? 'node.exe' : 'node')
    : process.env['npm_node_execpath']
  if (!node) throw Error('请通过 npm run client 启动开发版。')
  const entry = join(base, 'server', 'companion.mjs')
  const env: Record<string, string> = {}
  for (const key of [
    'TESKRA_HOME',
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    'KIMI_CODE_HOME',
    'XDG_CONFIG_HOME',
    'WSL_DISTRO_NAME',
    // Local host only. Its fixed directory dialog needs the desktop session.
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XAUTHORITY',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
  ]) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  const started = manager.startPipe({
    id: 'web-host',
    runtime: runtime.data,
    command: node,
    args: [entry],
    cwd: dirname(entry),
    env,
  })
  if (!started.ok) throw Error('无法启动本机服务。')
  const pipe = started.data
  const responses = new Map<string, (result: Response | undefined) => void>()
  const ready = Promise.withResolvers<void>()
  const deadline = setTimeout(() => ready.reject(Error('等待本机服务超时。')), 60000)
  const lines = createInterface({ input: pipe.stdout, crlfDelay: Infinity })
  lines.on('line', (line) => {
    if (!line.startsWith(companionPrefix)) return
    let frame: CompanionFrame
    try {
      frame = companionFrame.parse(JSON.parse(line.slice(companionPrefix.length)))
    } catch {
      return
    }
    if (frame.type === 'ready') {
      clearTimeout(deadline)
      ready.resolve()
    } else if (frame.type === 'pending') onPending(frame.count)
    else responses.get(frame.id)?.(frame)
  })
  let closing = false
  const exited = pipe.exited.then(() => {
    clearTimeout(deadline)
    ready.reject(Error('服务未就绪，请检查端口、数据目录占用和 Node 22 依赖。'))
    lines.close()
    for (const settle of responses.values()) settle(undefined)
  })
  function request(request: Exclude<CompanionRequest, { action: 'quit' }>): Promise<Response> {
    if (closing || pipe.stdin.destroyed || responses.size >= 8)
      return Promise.reject(Error('本机服务暂不可用。'))
    return new Promise((resolve, reject) => {
      const id = randomUUID()
      const timer = setTimeout(() => responses.get(id)?.(undefined), 15000)
      responses.set(id, (response) => {
        clearTimeout(timer)
        responses.delete(id)
        if (response?.ok) resolve(response)
        else reject(Error('本机操作失败，请检查服务状态、目录权限或配对数量。'))
      })
      pipe.stdin.write(JSON.stringify({ id, request }) + '\n')
    })
  }
  function stop() {
    if (!closing && !pipe.stdin.destroyed) {
      closing = true
      pipe.stdin.end(JSON.stringify({ id: randomUUID(), request: { action: 'quit' } }) + '\n')
    }
    return exited
  }
  return { ready: ready.promise, exited, stop, request }
}
export type LocalService = ReturnType<typeof launch>
