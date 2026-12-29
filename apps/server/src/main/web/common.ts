import type { IpcResult } from '@teskra/contracts'
import { toPublicError } from '@teskra/runtime/errors'

export class WebFault extends Error {}
export function requireWeb(
  condition: unknown,
  message = '资源不可用或未授权。',
): asserts condition {
  if (!condition) throw new WebFault(message)
}
export function unwrap<T>(result: IpcResult<T>): T {
  if (!result.ok) throw new WebFault('宿主无法完成操作，请检查工作区、账号与本机日志。')
  return result.data
}
export function failure(error: unknown): IpcResult<never> {
  const known = error instanceof WebFault
  return {
    ok: false,
    error: toPublicError({
      code: known ? 'CAPABILITY_NOT_AVAILABLE' : 'UNKNOWN',
      retryable: false,
      message: known ? error.message : '请求失败，请刷新状态后核对操作记录。',
      detail: known ? 'Web host validation failed' : 'Web host operation failed',
      // Never serialize external exceptions, URLs, headers or client input to logs.
      cause: error instanceof Error ? error.name : 'Unknown error',
    }),
  }
}
