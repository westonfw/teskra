import { once } from 'node:events'
import { request, type IncomingMessage } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WebRole } from '@teskra/contracts'
import { createWebHttp } from './http'

const origin = 'http://127.0.0.1:8152'
const defaults = {
  origin,
  assets: join(dirname(fileURLToPath(import.meta.url)), '../../renderer'),
  handle: async () => ({}),
  onRevoke: () => {},
}
const closing = new Set<ReturnType<typeof createWebHttp>>()
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(Array.from(closing, (host) => host.close()))
  closing.clear()
})

async function fixture() {
  const handle = vi.fn<Parameters<typeof createWebHttp>[0]['handle']>(
    async (method, _, device) => ({ method, role: device.role }),
  )
  const onRevoke = vi.fn()
  const host = createWebHttp({ ...defaults, handle, onRevoke })
  closing.add(host)
  host.server.listen(0, '127.0.0.1')
  await once(host.server, 'listening')
  const address = host.server.address()
  if (!address || typeof address === 'string') throw new Error('No test listener')
  const port = address.port
  // An explicit Host header exercises the configured origin independently
  // of the ephemeral port assigned to this test worker.
  function open(path: string, headers: Record<string, string> = {}, body?: string) {
    return new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port,
          path,
          method: body === undefined ? 'GET' : 'POST',
          agent: false,
          headers: {
            host: new URL(origin).host,
            origin,
            'x-teskra-version': '1',
            'content-type': 'application/json',
            ...headers,
          },
        },
        resolve,
      )
      req.on('error', reject)
      req.end(body)
    })
  }

  async function send(path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await open(path, headers, typeof body === 'string' ? body : JSON.stringify(body))
    let data = ''
    res.setEncoding('utf8')
    res.on('data', (chunk: string) => {
      data += chunk
    })
    await once(res, 'end')
    return { data, status: res.statusCode, headers: res.headers }
  }

  async function auth(role: WebRole = 'control') {
    const code = host.pair(role)
    const reply = await send('/api/pair', { code })
    expect(reply.status).toBe(200)
    const set = reply.headers['set-cookie']?.[0]
    expect(set).toContain('HttpOnly')
    expect(set).toContain('SameSite=Strict')
    expect(reply.data).not.toContain(code)
    const cookie = set?.split(';')[0]
    if (!cookie) throw new Error('No pairing cookie')
    return { cookie, code }
  }
  return { host, handle, onRevoke, open, send, auth }
}

describe('Web host boundary', () => {
  it('requires a canonical loopback HTTP or TLS origin', () => {
    for (const bad of [
      'http://0.0.0.0:9800',
      'http://localhost:9800',
      'http://127.0.0.1:8152/secret',
      'https://example.com',
      'file://',
    ]) {
      expect(() => createWebHttp({ ...defaults, origin: bad })).toThrow()
    }
  })

  it('exposes only browser assets, refuses foreign origins, arbitrary methods and oversized input', async () => {
    const { send, handle } = await fixture()
    const index = await send('/')
    expect(index.status).toBe(200)
    expect(index.data).toContain('/src/web/main.tsx')
    expect(index.headers['content-security-policy']).toContain("frame-ancestors 'none'")
    expect(index.headers['content-security-policy']).toContain("script-src 'self'")
    for (const path of [
      '/session-lab.html',
      '/assets/../web.html',
      '/src/web/main.tsx',
      '/assets/readme.js?x',
      '/package.json',
    ]) {
      expect((await send(path)).status).toBe(404)
    }
    expect((await send('/api/pair', {}, { host: 'invalid.example' })).status).toBe(403)
    expect((await send('/api/pair', {}, { origin: 'null' })).status).toBe(403)
    expect((await send('/api/pair', {}, { origin: 'https://other.example' })).status).toBe(403)
    expect((await send('/api/pair', {}, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await send('/api/state', {}, { 'x-teskra-version': '2' })).status).toBe(426)
    expect((await send('/api/state', {})).status).toBe(401)
    expect((await send('/api/pair', {}, { 'content-type': 'text/plain' })).status).toBe(415)
    expect((await send('/api/pair', '{')).status).toBe(400)
    expect((await send('/api/pair', { code: 'a'.repeat(530000) })).status).toBe(413)
    for (const name of ['exec', 'constructor', 'toString', 'send', 'terminal/claim', 'state?user'])
      expect((await send('/api/' + name, {})).status).toBe(404)
    expect(handle).not.toHaveBeenCalled()
  })

  it('binds a single-use cookie to one device, filters methods and validates every input', async () => {
    const { send, handle, host, auth, onRevoke } = await fixture()
    const { code, cookie } = await auth('read')
    const identity = host.devices()[0]!
    expect(identity).toEqual({ id: expect.any(String), role: 'read' })
    expect((await send('/api/pair', { code })).status).toBe(401)
    expect((await send('/api/state', { secret: true }, { cookie })).status).toBe(400)
    expect((await send('/api/detectAgents', {}, { cookie })).status).toBe(403)
    expect((await send('/api/detectAgents', { path: 'command' }, { cookie })).status).toBe(400)
    expect((await send('/api/state', {}, { cookie: cookie + '; ' + cookie })).status).toBe(401)
    const scope = { sessionId: 'id', clientId: 'tab' }
    expect((await send('/api/terminal', { ...scope, action: 'read' }, { cookie })).status).toBe(200)
    expect((await send('/api/terminal', { ...scope, action: 'claim' }, { cookie })).status).toBe(
      403,
    )
    expect(
      (
        await send(
          '/api/command',
          {
            sessionId: 'id',
            epoch: 1,
            type: 'reply',
            operationId: 'op',
            turnId: 'turn',
            requestId: 'request',
            allow: true,
          },
          { cookie },
        )
      ).status,
    ).toBe(403)
    expect(handle.mock.calls.map((c) => c[0])).toEqual(['state', 'terminal'])
    const reply = await send('/api/logout', {}, { cookie })
    expect(reply.headers['set-cookie']?.[0]).toContain('Max-Age=0')
    expect(onRevoke).toHaveBeenCalledWith(identity.id)
    expect(host.devices()).toEqual([])
    expect((await send('/api/state', {}, { cookie })).status).toBe(401)
  })

  it('limits pairing attempts and expires unused offers', async () => {
    const { host, send } = await fixture()
    const code = host.pair('control')
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 10 * 60_000)
    for (let i = 0; i < 12; i++) expect((await send('/api/pair', { code })).status).toBe(401)
    expect((await send('/api/pair', { code })).status).toBe(429)
    expect(host.devices()).toEqual([])
  })

  it('streams only invalidations and closes subscriptions on revocation', async () => {
    const { host, open, send, auth } = await fixture()
    const { cookie } = await auth()
    expect((await send('/api/events')).status).toBe(401)
    expect(
      (await send('/api/events', undefined, { cookie, origin: 'https://not-local.example' }))
        .status,
    ).toBe(403)
    const stream = await open('/api/events', { cookie })
    expect(stream.headers['content-type']).toBe('text/event-stream')
    stream.setEncoding('utf8')
    let received = ''
    stream.on('data', (chunk: string) => {
      received += chunk
    })
    const ended = once(stream, 'end')
    host.wake()
    await vi.waitFor(() => expect(received).toContain('data: {}\n\n'))
    host.revoke(host.devices()[0]!.id)
    await ended
    expect(received).not.toContain(cookie)
    expect((await send('/api/read', { sessionId: 'id', after: 0 }, { cookie })).status).toBe(401)
    await host.close()
    expect(host.server.listening).toBe(false)
  })

  it('revalidates after an async handler and keeps exception details private', async () => {
    const { host, handle, auth, send } = await fixture()
    const { cookie } = await auth()
    handle.mockRejectedValueOnce(new Error('private stack details'))
    const response = await send('/api/state', {}, { cookie })
    expect(response.status).toBe(500)
    expect(response.data).not.toContain('private stack details')
    handle.mockImplementationOnce(async (_method, _body, device) => {
      host.revoke(device.id)
      return { secret: 'in-flight result' }
    })
    const revoked = await send('/api/state', {}, { cookie })
    expect(revoked.status).toBe(401)
    expect(revoked.data).not.toContain('in-flight result')
  })
})
