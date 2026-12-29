import { once } from 'node:events'
import { createServer } from 'node:net'
import type { IpcResult, WebApi } from '@teskra/contracts'

export async function loopbackOrigin() {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const addr = socket.address()
  socket.close()
  await once(socket, 'close')
  if (!addr || typeof addr === 'string') throw new Error('Missing loopback address')
  return 'http://127.0.0.1:' + String(addr.port)
}

export function client(origin: string) {
  let cookie = ''
  return async <K extends keyof WebApi>(method: K, body: WebApi[K]['request']) => {
    const response = await fetch(origin + '/api/' + method, {
      method: 'POST',
      headers: {
        Origin: origin,
        Cookie: cookie,
        'Content-Type': 'application/json',
        'X-Teskra-Version': '1',
      },
      body: JSON.stringify(body),
    })
    if (method === 'pair') cookie = response.headers.get('set-cookie')?.split(';')[0] ?? ''
    const result = (await response.json()) as IpcResult<WebApi[K]['response']>
    if (!result.ok) throw new Error(String(response.status) + ' ' + result.error.message)
    return result.data
  }
}
