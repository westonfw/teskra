import { existsSync, readFileSync } from 'node:fs'
import type { IpcResult } from '@teskra/contracts'
import { toPublicError } from '../errors'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { Transform, Writable } from 'node:stream'

import { resolveSpawnEnv } from '../workspace/runtime'
import type { ManagedProcess, ProcessExit, ProcessStartRequest } from './process-manager'
import {
  isWindowsCmdShim,
  resolveCmdShimDirectLaunch,
  resolveWindowsCommandPath,
  type CmdShimIO,
} from './windows-shim'

/** A private ProcessManager transport, deliberately not a renderer event source. */
export type PipeRequest = Pick<
  ProcessStartRequest,
  'id' | 'command' | 'args' | 'cwd' | 'runtime' | 'env' | 'workspaceId'
>
export const MAX_PIPE_FRAME = 2 * 1024 * 1024

function spawnEnvironment(request: PipeRequest, windows: boolean) {
  const overlay = resolveSpawnEnv(request.runtime, request.env ?? {})
  const env: NodeJS.ProcessEnv = { ...overlay }
  // Do not inherit provider tokens, CLI homes, preload hooks or WSLENV from the host.
  for (const name of [
    'PATH',
    'PATHEXT',
    'SystemRoot',
    'ComSpec',
    'HOME',
    'USER',
    'USERPROFILE',
    'LOCALAPPDATA',
    'APPDATA',
    'TMPDIR',
    'TMP',
    'TEMP',
    'LANG',
    'LC_ALL',
  ]) {
    const value = process.env[name]
    if (
      value !== undefined &&
      !(windows
        ? Object.keys(overlay).some((key) => key.toUpperCase() === name.toUpperCase())
        : name in overlay)
    )
      env[name] = value
  }
  return env
}

function sizeGuard() {
  let size = 0
  return (chunk: Buffer) => {
    let offset = 0
    while (offset < chunk.length) {
      const end = chunk.indexOf(10, offset)
      size += (end < 0 ? chunk.length : end) - offset
      if (size > MAX_PIPE_FRAME) return false
      if (end < 0) break
      size = 0
      offset = end + 1
    }
    return true
  }
}

/** Host-owned stdio endpoint, also implements the SDK's SpawnedProcess contract. */
export class ManagedPipe extends EventEmitter {
  readonly stdin: Writable
  readonly stdout: Transform
  readonly info: ManagedProcess
  readonly exited: Promise<ProcessExit>
  private readonly child
  private readonly windows: boolean
  private closed = false

  constructor(request: PipeRequest, windows: boolean, io: CmdShimIO, now: () => string) {
    super()
    this.windows = windows
    const env = spawnEnvironment(request, windows)
    const context = request.runtime.resolveCommand(request.command, request.args ?? [], request.cwd)
    const executable =
      (windows
        ? resolveWindowsCommandPath(context.executable, io, env['PATH'], env['PATHEXT'])
        : undefined) ?? context.executable
    const shim = windows && isWindowsCmdShim(executable)
    const direct = shim ? resolveCmdShimDirectLaunch(executable, io, env['PATH']) : undefined
    if (shim && !direct) throw new Error('Unsupported command shim')
    const child = (this.child = spawn(
      direct?.command ?? executable,
      [...(direct?.argsPrefix ?? []), ...context.args],
      {
        env,
        cwd: context.cwd,
        shell: false,
        windowsHide: true,
        detached: !windows,
        stdio: 'pipe',
      },
    ))
    this.info = {
      id: request.id,
      pid: child.pid ?? -1,
      startedAt: now(),
      workspaceId: request.workspaceId,
    }
    const inputFits = sizeGuard()
    const outputFits = sizeGuard()
    this.stdin = new Writable({
      write(chunk: Buffer, _encoding, done) {
        if (!inputFits(chunk) || this.writableLength > MAX_PIPE_FRAME * 2)
          return done(new Error('Input limit exceeded'))
        child.stdin.write(chunk, done)
      },
      final(done) {
        child.stdin.end(done)
      },
    })
    this.stdout = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        if (!outputFits(chunk)) return done(new Error('Output limit exceeded'))
        done(null, chunk)
      },
    })
    const fail = () => {
      if (!this.closed) this.kill('SIGKILL')
    }
    for (const stream of [this.stdin, this.stdout, child.stdin, child.stdout, child.stderr])
      stream.on('error', fail)
    // Drain diagnostics separately. Never forward or log provider stderr containing private data.
    child.stderr.resume()
    child.stdout.pipe(this.stdout)
    child.on('error', fail)
    this.exited = new Promise((resolve) => {
      child.once('close', (code, signal) => {
        this.closed = true
        this.stdin.destroy()
        resolve({ processId: request.id, exitCode: code ?? -1 })
        this.emit('exit', code, signal)
      })
    })
  }

  get killed() {
    return this.child.killed
  }
  get exitCode() {
    return this.child.exitCode
  }
  get signalCode() {
    return this.child.signalCode
  }
  kill(signal: NodeJS.Signals): boolean {
    if (this.closed || !this.child.pid) return false
    // A separate POSIX group includes any tool descendants still holding the pipes open.
    try {
      if (!this.windows) return process.kill(-this.child.pid, signal)
      return this.child.kill(signal)
    } catch {
      return false
    }
  }
}

/** node:fs binding for the CmdShimIO seam (read failures degrade to fallback). */
export function createNodeShimIO(): CmdShimIO {
  return {
    read(path) {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return undefined
      }
    },
    exists: (path) => existsSync(path),
  }
}

// The pipe-only part of ProcessManager can be bundled into the client shell
// without loading the Web host's PTY native module in Electron.
export function createPipeProcessManager(
  reserved: (id: string) => boolean = () => false,
  hostPlatform: NodeJS.Platform = process.platform,
  shimIO: CmdShimIO = createNodeShimIO(),
  now: () => string = () => new Date().toISOString(),
) {
  const pipes = new Map<string, ManagedPipe>()
  function startPipe(request: PipeRequest): IpcResult<ManagedPipe> {
    if (
      !request.id.trim() ||
      !request.command.trim() ||
      pipes.has(request.id) ||
      reserved(request.id)
    ) {
      return {
        ok: false,
        error: toPublicError({
          code: 'VALIDATION_FAILED',
          message: 'Missing command or invalid process ID.',
          retryable: false,
        }),
      }
    }
    const status = request.runtime.validate()
    if (!status.ok) return status
    try {
      const pipe = new ManagedPipe(request, hostPlatform === 'win32', shimIO, now)
      pipes.set(request.id, pipe)
      void pipe.exited.then(() => {
        if (pipes.get(request.id) === pipe) pipes.delete(request.id)
      })
      return { ok: true, data: pipe }
    } catch (cause) {
      return {
        ok: false,
        error: toPublicError({
          code: 'UNKNOWN',
          message: 'Failed to launch native session.',
          retryable: false,
          cause,
        }),
      }
    }
  }
  return { startPipe, pipes }
}
