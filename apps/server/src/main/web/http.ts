import { WEB_PROTOCOL_VERSION } from '@teskra/contracts/web-protocol'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { join } from 'node:path'

import { webRequests, type WebApi, type WebRole } from '@teskra/contracts'
import { failure, WebFault } from './common'

type Method = keyof WebApi
interface Device {
  id: string
  role: WebRole
}
interface DeviceGrant {
  device: Device
  until: number
  streams: Set<ServerResponse>
}
interface WebOptions {
  origin: string
  assets: string
  tls?: { cert: Buffer; key: Buffer } | undefined
  handle(method: Method, body: unknown, device: Device): Promise<unknown>
  onRevoke(id: string): void
}

const MINUTE = 60_000
const BODY_LIMIT = 512 * 1024
const readMethods = new Set([
  'state',
  'operations',
  'projectList',
  'projectTrees',
  'logout',
  'read',
  'files',
  'diff',
  'jobList',
  'jobActivity',
  'jobDetail',
  'mailList',
  'mailTasks',
])
const token = () => randomBytes(32).toString('base64url')
const policy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')

class Rejection extends WebFault {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}
function check(value: unknown, status = 403, message = '无法访问该资源。'): asserts value {
  if (!value) throw new Rejection(status, message)
}

function methodFor(path: string): Method {
  const method = path.match(/^\/api\/([A-Za-z]+)$/)?.[1]
  check(method && Object.hasOwn(webRequests, method), 404)
  return method as Method
}

async function readBody(req: IncomingMessage, method: Method) {
  check(
    !req.headers['content-encoding'] &&
      /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? ''),
    415,
  )
  check(Number(req.headers['content-length'] ?? 0) <= BODY_LIMIT, 413)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    check(Buffer.isBuffer(chunk), 400)
    size += chunk.length
    check(size <= BODY_LIMIT, 413)
    chunks.push(chunk)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    throw new Rejection(400, '请求正文必须为 UTF-8 JSON。')
  }
  const body = webRequests[method].safeParse(parsed)
  check(body.success, 400, '请求参数不符合协议。')
  return body.data
}

// Only files produced by build-web.mjs can be addressed. Reject redirects,
// URL decoding aliases and symlinks, including an assets/ directory symlink.
async function staticFile(res: ServerResponse, path: string, assets: string) {
  const html = path === '/' || path === '/web.html'
  check(html || /^\/assets\/[\w-]+\.(js|css)$/.test(path), 404)
  const root = await realpath(assets)
  const location = join(root, html ? 'web.html' : path.slice(1))
  check((await realpath(location).catch(() => null)) === location, 404)
  const file = await readFile(location)
  const mime = html ? 'text/html' : path.endsWith('.css') ? 'text/css' : 'text/javascript'
  res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' })
  res.end(file)
}

function json(res: ServerResponse, status: number, result: unknown) {
  const data = JSON.stringify(result)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(data)
}

export function createWebHttp(options: WebOptions) {
  const target = new URL(options.origin)
  const secure = target.protocol === 'https:'
  if (
    target.origin !== options.origin ||
    (secure
      ? !options.tls
      : target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || options.tls)
  ) {
    throw new Error('Web host requires HTTPS with TLS credentials or http://127.0.0.1.')
  }
  const cookie = secure ? '__Host-teskra' : 'teskra_' + (target.port || '80')
  const flags = secure
    ? 'Path=/; HttpOnly; Secure; SameSite=Strict'
    : 'Path=/api; HttpOnly; SameSite=Strict'
  const codes = new Map<string, { role: WebRole; until: number }>()
  const grants = new Map<string, DeviceGrant>()
  const counters = new Map<string, { until: number; requests: number; pairs: number }>()
  let closing = false
  function revoke(id: string) {
    for (const [secret, grant] of grants) {
      if (grant.device.id !== id) continue
      grants.delete(secret)
      for (const stream of grant.streams) stream.end()
      options.onRevoke(id)
    }
  }
  function sweep() {
    const now = Date.now()
    for (const [code, entry] of codes) if (entry.until <= now) codes.delete(code)
    for (const grant of grants.values()) if (grant.until <= now) revoke(grant.device.id)
    for (const [peer, count] of counters) if (count.until <= now) counters.delete(peer)
  }
  function pair(role: WebRole) {
    sweep()
    check(!closing && codes.size < 32 && grants.size < 32, 429, '配对数量已达上限。')
    const code = token()
    codes.set(code, { role, until: Date.now() + 5 * MINUTE })
    return code
  }
  function admit(peer: string, pairing: boolean) {
    const now = Date.now()
    let counter = counters.get(peer)
    if (!counter || counter.until <= now) {
      check(counter || counters.size < 2048, 429)
      counter = { until: now + MINUTE, requests: 0, pairs: 0 }
      counters.set(peer, counter)
    }
    check(
      ++counter.requests <= 3600 && (!pairing || ++counter.pairs <= 12),
      429,
      '请求过于频繁，请稍后重试。',
    )
  }
  function current(req: IncomingMessage) {
    const matches = req.headers.cookie
      ?.split(';')
      .map((p) => p.trim())
      .filter((p) => p.startsWith(cookie + '='))
    if (matches?.length !== 1) return
    const grant = grants.get(matches[0]!.slice(cookie.length + 1))
    if (grant && grant.until > Date.now()) return grant
  }

  // Notifications contain no data. Drop a slow stream rather than allowing an
  // unbounded response buffer. The next read resumes from the client's cursor.
  function publish(frame: string) {
    for (const grant of grants.values())
      for (const stream of grant.streams) {
        if (stream.destroyed || stream.writableEnded || !stream.write(frame)) {
          grant.streams.delete(stream)
          stream.destroy()
        }
      }
  }
  const heartbeat = setInterval(() => {
    sweep()
    publish(': keepalive\n\n')
  }, 15_000)
  heartbeat.unref()
  let wakeTimer: NodeJS.Timeout | undefined
  function wake() {
    if (closing || wakeTimer) return
    wakeTimer = setTimeout(() => {
      wakeTimer = undefined
      publish('data: {}\n\n')
    }, 45)
    wakeTimer.unref()
  }

  // Activity bursts must not trigger chat replay. Send the first hint at once
  // and retain a trailing hint if more changes arrive during the cooldown.
  let jobTimer: NodeJS.Timeout | undefined
  let jobsDirty = false
  function wakeJobs() {
    if (closing) return
    if (jobTimer) {
      jobsDirty = true
      return
    }
    jobsDirty = false
    publish('event: jobs\ndata: {}\n\n')
    jobTimer = setTimeout(() => {
      jobTimer = undefined
      if (jobsDirty) wakeJobs()
    }, 500)
    jobTimer.unref()
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Content-Security-Policy', policy)
    res.setHeader('Referrer-Policy', 'same-origin')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('X-Teskra-Protocol', String(WEB_PROTOCOL_VERSION))
    res.setHeader('Cache-Control', 'no-store')
    const path = req.url ?? ''
    const peer = req.socket.remoteAddress
    check(!closing && peer && (secure || peer === '127.0.0.1' || peer === '::ffff:127.0.0.1'))
    // Local mode is an administrative boundary. Never treat forwarded
    // requests as a local operator, including pairing and path discovery.
    if (!secure) {
      const proxied = Object.keys(req.headers).some(
        (name) =>
          ['forwarded', 'via', 'x-real-ip'].includes(name) || name.startsWith('x-forwarded-'),
      )
      check(!proxied, 403, '远程访问请使用已配置 HTTPS 的服务。')
    }
    check(req.headersDistinct.host?.length === 1 && req.headers.host === target.host)
    const origin = req.headers.origin
    const site = req.headers['sec-fetch-site']
    check(origin === undefined || origin === target.origin)
    admit(peer, path === '/api/pair')
    if (req.method === 'GET' && path !== '/api/events') return staticFile(res, path, options.assets)

    // Same-origin EventSource GETs may omit Origin and cannot add custom headers.
    // In that case require the browser's same-origin Fetch Metadata.
    check(
      (site === undefined || site === 'same-origin') &&
        (origin === target.origin || (req.method === 'GET' && site === 'same-origin')),
    )
    if (req.method === 'GET') {
      const grant = current(req)
      check(grant, 401)
      check(grant.streams.size < 8, 429)
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
      grant.streams.add(res)
      res.once('close', () => grant.streams.delete(res))
      res.write(': connected\n\n')
      return
    }
    check(req.method === 'POST', 405)
    check(req.headers['x-teskra-version'] === String(WEB_PROTOCOL_VERSION), 426, '协议版本不兼容。')
    const method = methodFor(path)
    if (method !== 'pair') check(current(req), 401)
    if (method === 'projectGrant' || method === 'projectPickDirectory')
      check(!secure, 403, '仅限执行主机上的本机控制设备管理目录。')
    const body = await readBody(req, method)
    check(!closing && !res.destroyed)
    if (method === 'pair') {
      check('code' in body, 400)
      const offer = codes.get(body.code)
      check(offer && offer.until > Date.now(), 401, '配对码无效或已过期。')
      codes.delete(body.code)
      check(grants.size < 32, 429)
      const device = { id: randomUUID(), role: offer.role }
      const secret = token()
      grants.set(secret, { device, until: Date.now() + 24 * 60 * MINUTE, streams: new Set() })
      try {
        const data = await options.handle('state', {}, device)
        check(!closing && !res.destroyed && grants.has(secret), 401)
        const prior = current(req)
        if (prior) revoke(prior.device.id)
        res.setHeader('Set-Cookie', cookie + '=' + secret + '; ' + flags)
        json(res, 200, { ok: true, data })
      } catch (error) {
        revoke(device.id)
        throw error
      }
      return
    }
    const grant = current(req)
    check(grant, 401)
    if (method === 'logout') {
      revoke(grant.device.id)
      res.setHeader('Set-Cookie', cookie + '=; Max-Age=0; ' + flags)
      json(res, 200, { ok: true })
      return
    }
    check(
      grant.device.role === 'control' ||
        readMethods.has(method) ||
        (method === 'terminal' && 'action' in body && body.action === 'read'),
    )
    const data = await options.handle(method, body, grant.device)
    check(current(req) === grant, 401)
    json(res, 200, { ok: true, data })
  }

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    void route(req, res).catch((error: unknown) => {
      if (res.headersSent || res.destroyed) return res.destroy()
      if (!req.complete) res.setHeader('Connection', 'close')
      const status =
        error instanceof Rejection ? error.status : error instanceof WebFault ? 400 : 500
      json(res, status, failure(error))
    })
  }
  const limits = {
    requestTimeout: 15_000,
    headersTimeout: 10_000,
    keepAliveTimeout: 5_000,
    maxHeaderSize: 16 * 1024,
  }
  const server = options.tls
    ? createTlsServer({ ...limits, ...options.tls, minVersion: 'TLSv1.2' }, handler)
    : createServer(limits, handler)
  server.maxConnections = 128
  let closed: Promise<void> | undefined
  function close() {
    if (closed) return closed
    closing = true
    clearInterval(heartbeat)
    clearTimeout(wakeTimer)
    clearTimeout(jobTimer)
    codes.clear()
    counters.clear()
    for (const { device } of grants.values()) revoke(device.id)
    closed = new Promise<void>((resolve) => {
      const cutoff = setTimeout(() => server.closeAllConnections(), 2000)
      server.close(() => {
        clearTimeout(cutoff)
        resolve()
      })
    })
    return closed
  }
  return {
    server,
    wake,
    wakeJobs,
    pair,
    revoke,
    devices: () =>
      Array.from(grants.values())
        .filter((grant) => grant.until > Date.now())
        .map((grant) => ({ ...grant.device })),
    close,
  }
}
