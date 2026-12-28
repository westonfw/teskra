import { randomUUID } from 'node:crypto'
import type { ManagedPipe } from '../../process/managed-pipe'
import { redactSecrets } from '../../redact'
import type { NativeProviderInput } from './index'

export const MAX_PENDING = 16
const CONTROL_TIMEOUT_MS = 20_000
const APPROVAL_TIMEOUT_MS = 120_000

export function openPipe(
  input: NativeProviderInput,
  args: readonly string[],
  env = input.env,
): ManagedPipe {
  const result = input.processes.startPipe({
    id: 'native:' + randomUUID(),
    runtime: input.runtime,
    cwd: input.cwd,
    command: input.command,
    args: [...input.args, ...args],
    env,
  })
  if (!result.ok) throw new Error(result.error.message)
  if (result.data.info.pid > 0) input.onPid?.(result.data.info.pid)
  return result.data
}

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

export function bounded<T>(
  work: Promise<T>,
  timeoutMs = CONTROL_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('Provider request cancelled'))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      reject(new Error('Provider request timed out'))
    }, timeoutMs)
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
    void work.then(resolve, reject).finally(() => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    })
  })
}

/** Decisions can outlive a transport. Fail closed on timeout, oversized prompts or stale requests. */
export async function approve(
  input: NativeProviderInput,
  id: string,
  text: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted || !id || id.length > 128 || !text || text.length > 4096) return false
  try {
    const allowed = await bounded(
      input.onApproval({ id, text: String(redactSecrets(text)) }),
      APPROVAL_TIMEOUT_MS,
      signal,
    )
    return allowed === true && !signal.aborted
  } catch {
    return false
  }
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid provider frame')
  return value as Record<string, unknown>
}
