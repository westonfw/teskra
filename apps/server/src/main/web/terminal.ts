import { randomUUID } from 'node:crypto'
import type { WebApi, NativeSession } from '@teskra/contracts'
import type { createNativeController } from '../native/controller'
import type { RuntimeServices } from '@teskra/runtime/runtime/compose'
import { failure, requireWeb, unwrap } from './common'

type Input = WebApi['terminal']['request']
const HISTORY = 128 * 1024
const LEASE = 15000
interface Terminal {
  sessionId: string
  processId: string
  writer: { device: string; tab: string; until: number } | null
  stopping: boolean
  closed: boolean
  buffer: string
  cursor: number
}
export function createWebTerminals(
  services: Pick<RuntimeServices, 'events' | 'runtimeFor'> & {
    processManager: Pick<RuntimeServices['processManager'], 'start' | 'write' | 'stop'>
  },
  controller: Pick<
    ReturnType<typeof createNativeController>,
    'get' | 'lockTerminal' | 'releaseTerminal'
  > & {
    workspace(id: string): Pick<import('@teskra/contracts').Workspace, 'runtime'>
    tree(session: NativeSession): { path: string }
  },
) {
  const sessions = new Map<string, Terminal>()
  const running = new Map<string, Terminal>()
  const releases = new Map<string, Promise<void>>()
  const pending = new Map<string, { device: string; cancelled: boolean }>()
  const offData = services.events.subscribe('process.output', ({ processId, data }) => {
    const state = running.get(processId)
    if (!state) return
    state.cursor += data.length
    state.buffer = (state.buffer + data).slice(-HISTORY)
  })
  const offExit = services.events.subscribe('process.exited', ({ processId }) => {
    const state = running.get(processId)
    if (!state) return
    running.delete(processId)
    state.closed = true
    state.writer = null
    const release = controller.releaseTerminal(state.sessionId).finally(() => {
      releases.delete(state.sessionId)
    })
    releases.set(state.sessionId, release)
    const closed = [...sessions.values()].filter((t) => t.closed)
    for (const t of closed.slice(0, -32)) sessions.delete(t.sessionId)
  })
  async function stop(state: Terminal) {
    if (state.closed || state.stopping) return
    state.stopping = true
    state.writer = null
    const result = await services.processManager.stop(state.processId)
    await releases.get(state.sessionId)
    if (!result.ok && !state.closed) {
      state.stopping = false
      failure(result.error)
    }
  }
  const timer = setInterval(() => {
    for (const t of running.values()) if (!t.writer || t.writer.until <= Date.now()) void stop(t)
  }, 1000)
  timer.unref()
  async function start(s: NativeSession, device: string) {
    const { id } = s
    requireWeb(running.size + pending.size < 8 && !pending.has(id), '终端已被占用。')
    const lease = { device, cancelled: false }
    pending.set(id, lease)
    try {
      const releasing = releases.get(id)
      if (releasing) await releasing
      const save = await controller.lockTerminal(s)
      const processId = 'web-terminal-' + randomUUID()
      try {
        requireWeb(!lease.cancelled)
        const runtime = unwrap(services.runtimeFor(controller.workspace(s.workspaceId).runtime))
        const shell = unwrap(
          runtime.resolveTerminal(runtime.ref.kind === 'windows' ? 'powershell' : 'bash'),
        )
        const started = unwrap(
          services.processManager.start({
            id: processId,
            runtime,
            ...shell,
            workspaceId: s.workspaceId,
            cwd: controller.tree(s).path,
          }),
        )
        const state: Terminal = {
          sessionId: id,
          processId,
          writer: null,
          stopping: false,
          closed: false,
          buffer: '',
          cursor: sessions.has(id) ? sessions.get(id)!.cursor + 1 : 0,
        }
        sessions.set(id, state)
        running.set(processId, state)
        save(started.pid)
        return state
      } catch (error) {
        const active = running.get(processId)
        if (active) await stop(active)
        else await controller.releaseTerminal(id)
        throw error
      }
    } finally {
      pending.delete(id)
    }
  }
  return {
    async handle(input: Input, device: string) {
      const { sessionId, action, clientId, after = 0 } = input
      const s = controller.get(sessionId)
      let t = sessions.get(sessionId)
      if (action === 'claim' && (!t || t.closed)) t = await start(s, device)
      if (!t) {
        requireWeb(action === 'read' || action === 'release')
        return { cursor: 0, data: '', owner: false, reset: after !== 0, closed: true }
      }
      const writer = t.writer
      let owner =
        !!writer && writer.device === device && writer.tab === clientId && writer.until > Date.now()
      if (action === 'claim') {
        requireWeb(!t.stopping && (!writer || owner), '另一个设备或页面正在写入终端。')
        t.writer = { device, tab: clientId, until: Date.now() + LEASE }
        owner = true
      }
      if (action === 'write') {
        requireWeb(owner && input.text !== undefined)
        unwrap(services.processManager.write(t.processId, input.text))
      }
      if (action === 'release' && owner) {
        await stop(t)
        owner = false
      }
      if (owner && t.writer) t.writer.until = Date.now() + LEASE
      const floor = t.cursor - t.buffer.length
      const reset = after < floor || after > t.cursor
      return {
        cursor: t.cursor,
        data: reset ? t.buffer : t.buffer.slice(after - floor),
        owner,
        reset,
        closed: t.closed,
      }
    },
    revoke(device: string) {
      for (const p of pending.values()) if (p.device === device) p.cancelled = true
      for (const t of running.values()) if (t.writer?.device === device) void stop(t)
    },
    async dispose() {
      clearInterval(timer)
      for (const p of pending.values()) p.cancelled = true
      await Promise.allSettled([...running.values()].map(stop))
      await Promise.allSettled([...releases.values()])
      offExit()
      offData()
    },
  }
}
