import { WEB_PROTOCOL_VERSION } from '@teskra/contracts/web-protocol'
import type { IpcResult, WebApi } from '@teskra/contracts'

type Method = keyof WebApi
export type ResponseOf<M extends Method> = WebApi[M]['response']
export type RequestOf<M extends Method> = WebApi[M]['request']

export class AccessExpired extends Error {}
class TransportError extends Error {}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : '请求未完成，请检查连接。'
}

// The cookie is HttpOnly. The page never persists or reuses a pairing code.
// Expiring the connection also invalidates outstanding reads from the previous host session.
let connection = new AbortController()
export function expireConnection() {
  connection.abort()
  connection = new AbortController()
}

export async function call<M extends Method>(
  method: M,
  request: RequestOf<M>,
  options: { signal?: AbortSignal; keepalive?: boolean } = {},
): Promise<ResponseOf<M>> {
  const active = connection
  let result: IpcResult<ResponseOf<M>>
  try {
    const response = await fetch('/api/' + method, {
      method: 'POST',
      credentials: 'same-origin',
      mode: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        'X-Teskra-Version': String(WEB_PROTOCOL_VERSION),
      },
      body: JSON.stringify(request),
      signal: AbortSignal.any([
        active.signal,
        AbortSignal.timeout(
          [
            'projectCreate',
            'projectGitPreview',
            'projectGitApply',
            'projectPickDirectory',
            'projectScan',
            'projectAdd',
            'sessionMerge',
            'sessionPreview',
            'jobDetail',
            'jobMerge',
          ].includes(method)
            ? 150000
            : 30000,
        ),
        ...(options.signal ? [options.signal] : []),
      ]),
      keepalive: options.keepalive ?? false,
    })
    if (response.status === 401 || response.status === 426) {
      const mismatch = response.status === 426
      if (active === connection && method !== 'pair')
        window.dispatchEvent(new Event(mismatch ? 'teskra:incompatible' : 'teskra:expired'))
      throw new AccessExpired(
        mismatch
          ? '工作台与主机版本不兼容，请更新。'
          : method === 'pair'
            ? '配对码无效或已过期。'
            : '设备授权已失效，请重新配对。',
      )
    }
    result = (await response.json()) as IpcResult<ResponseOf<M>>
    if (active !== connection || typeof result?.ok !== 'boolean' || (!response.ok && result.ok))
      throw new Error()
  } catch (error) {
    if (error instanceof AccessExpired) throw error
    throw new TransportError('主机未返回有效响应，请检查连接。')
  }
  if (!result.ok) throw new Error(result.error.message)
  return result.data
}

// Only explicit retries reuse a key. An interrupted POST might already have reached the host.
export function operation() {
  let ambiguous: { body: string; operationId: string } | null = null
  return async <
    M extends 'create' | 'command' | 'feedback' | 'mailCreate' | 'mailDispatch' | 'jobCreate',
  >(
    method: M,
    request: Omit<RequestOf<M>, 'operationId'>,
  ) => {
    const body = JSON.stringify([method, request])
    const operationId = ambiguous?.body === body ? ambiguous.operationId : crypto.randomUUID()
    try {
      const result = await call(method, { ...request, operationId } as RequestOf<M>)
      ambiguous = null
      return result
    } catch (error) {
      if (error instanceof TransportError) {
        ambiguous = { body, operationId }
        throw new Error('投递结果未知。请先核对会话，再决定是否重试。', { cause: error })
      }
      throw error
    }
  }
}
