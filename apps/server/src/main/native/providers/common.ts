import { randomUUID } from 'node:crypto'
import type { ManagedPipe } from '@teskra/runtime/process/managed-pipe'
import { redactSecrets } from '@teskra/runtime/redact'
import type { NativeProviderInput } from './index'

export const MAX_PENDING = 16
export const PROBE_TIMEOUT_MS = 8_000
const CONTROL_TIMEOUT_MS = 20_000
const APPROVAL_TIMEOUT_MS = 120_000

export class ProviderModelError extends Error {
  constructor() {
    super('工具无法确认所选模型。请重新检测可用模型，或新建会话使用默认模型。')
    this.name = 'ProviderModelError'
  }
}

const turnFailureMessages = {
  authentication: '本轮失败，AI 工具认证未通过。请检查自定义接口的凭据或官方账号登录状态。',
  limit: '本轮失败，已达到用量、预算或请求频率限制。请检查额度或稍后重试。',
  other: 'AI 工具已确认本轮失败。请检查执行记录和工作树中的改动。',
}

/** Only for a terminal error bound to this turn. Never attach provider text. */
export class ProviderTurnError extends Error {
  constructor(readonly reason: keyof typeof turnFailureMessages = 'other') {
    super(turnFailureMessages[reason])
    this.name = 'ProviderTurnError'
  }

  static fromHttpStatus(status: unknown) {
    if (status === 401) return new ProviderTurnError('authentication')
    if (status === 429) return new ProviderTurnError('limit')
    return new ProviderTurnError()
  }
}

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
