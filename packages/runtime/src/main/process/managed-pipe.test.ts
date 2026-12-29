import { describe, expect, it, vi } from 'vitest'
import { createEventBus } from '../events/event-bus'
import { createWorkspaceRuntime } from '../workspace/runtime'
import { MAX_PIPE_FRAME } from './managed-pipe'
import { createProcessManager } from './process-manager'

// In network-isolated Linux sandboxes Node may classify a stdio socketpair
// as an unknown handle. Use the actual file descriptors for the test CLI.
const transport = `
const fs=require('node:fs')
const source=process.platform==='win32'?process.stdin:fs.createReadStream(null,{fd:0})
const destination=process.platform==='win32'?process.stdout:fs.createWriteStream(null,{fd:1})
`
function setup(script: string) {
  const runtime = createWorkspaceRuntime(
    process.platform === 'win32' ? { kind: 'windows' } : { kind: 'wsl', distro: 'Ubuntu' },
  )
  if (!runtime.ok) throw new Error('No runtime')
  const events = createEventBus()
  const raw = vi.fn()
  events.subscribe('process.output', raw)
  const manager = createProcessManager({ events })
  const request = {
    id: 'pipe',
    command: process.execPath,
    runtime: runtime.data,
    args: ['-e', transport + script],
    env: { SAMPLE: 'ok' },
  }
  const opened = manager.startPipe(request)
  if (!opened.ok) throw new Error('No child')
  return { manager, request, raw, pipe: opened.data }
}

describe('ProcessManager duplex transport', () => {
  it('resolves workspace commands and keeps stderr, protocol frames and inherited credentials out of public events', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'forbidden')
    try {
      const { manager, request, raw, pipe } = setup(`
        require('node:fs').writeSync(2,'diagnostics')
        destination.write(process.env.SAMPLE + ':' + (process.env.ANTHROPIC_API_KEY ?? 'clean')+'\\n')
        source.pipe(destination)
      `)
      expect(manager.startPipe(request).ok).toBe(false)
      expect(manager.start(request).ok).toBe(false)
      expect(manager.list()).toEqual([pipe.info])
      const text: string[] = []
      pipe.stdout.setEncoding('utf8').on('data', (line: string) => text.push(line))
      const exit = manager.waitForExit('pipe')
      pipe.stdin.end('hello 世界\n')
      expect(await exit).toMatchObject({ ok: true, data: { exitCode: 0 } })
      expect(text.join('')).toBe('ok:clean\nhello 世界\n')
      expect(raw).not.toHaveBeenCalled()
      expect(manager.list()).toEqual([])
    } finally {
      vi.unstubAllEnvs()
    }
  })
  it('limits incoming frame size even when split across writes', async () => {
    const { pipe } = setup(
      `destination.write('x'.repeat(${MAX_PIPE_FRAME}+1));setInterval(()=>{},1000)`,
    )
    pipe.stdout.resume()
    expect((await pipe.exited).exitCode).not.toBe(0)
  })
  it('bounds outgoing data before sending a frame and escalates shutdown', async () => {
    const { pipe, manager } = setup('source.resume();setInterval(()=>{},1000)')
    pipe.stdin.write('x'.repeat(MAX_PIPE_FRAME + 1))
    expect((await pipe.exited).exitCode).not.toBe(0)
    expect(manager.list()).toEqual([])
    const live = setup('source.resume();setInterval(()=>{},1000)')
    expect(
      await live.manager.disposeAll({
        interruptTimeoutMs: 10,
        terminateTimeoutMs: 300,
        forceKillTimeoutMs: 1000,
      }),
    ).toMatchObject({ ok: true, data: { stopped: [{ exit: { processId: 'pipe' } }], failed: [] } })
    expect(live.manager.list()).toEqual([])
  })
})
