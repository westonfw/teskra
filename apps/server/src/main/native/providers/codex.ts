import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import type { WebProviderInfo } from '@teskra/contracts'
import { resolveRuntimePath } from '@teskra/runtime/workspace/runtime'
import {
  approve,
  bounded,
  deferred,
  MAX_PENDING,
  object,
  openPipe,
  PROBE_TIMEOUT_MS,
  ProviderModelError,
  ProviderTurnError,
} from './common'
import { ProviderHandshakeError, supportsHandshake } from './compatibility'
import { codexLogin, visibleModels } from './diagnostics'
import type { NativeProvider, NativeProviderInput } from './index'

type RpcId = string | number
type JsonObject = Record<string, unknown>
type Outcome = 'completed' | 'interrupted'

function failedTurn(error: unknown) {
  const info = error && typeof error === 'object' ? object(error)['codexErrorInfo'] : undefined
  switch (info) {
    case 'unauthorized':
      return new ProviderTurnError('authentication')
    case 'sessionBudgetExceeded':
    case 'usageLimitExceeded':
    case 'apiKeySpendLimitExceeded':
    case 'projectSpendLimitExceeded':
    case 'organizationSpendLimitExceeded':
    case 'gatewaySpendLimitExceeded':
    case 'rateLimitExceeded':
      return new ProviderTurnError('limit')
  }
  if (info && typeof info === 'object') {
    for (const key of [
      'httpConnectionFailed',
      'responseStreamConnectionFailed',
      'responseStreamDisconnected',
      'responseTooManyFailedAttempts',
    ]) {
      const detail = object(info)[key]
      if (detail && typeof detail === 'object')
        return ProviderTurnError.fromHttpStatus(object(detail)['httpStatusCode'])
    }
  }
  return new ProviderTurnError()
}

function isId(id: unknown): id is RpcId {
  return (
    (typeof id === 'string' && !!id && id.length <= 128) ||
    (typeof id === 'number' && Number.isSafeInteger(id))
  )
}

export function openCodex(input: NativeProviderInput): Promise<NativeProvider>
export function openCodex(input: NativeProviderInput, probe: true): Promise<WebProviderInfo>
export async function openCodex(
  input: NativeProviderInput,
  probe = false,
): Promise<NativeProvider | WebProviderInfo> {
  const pipe = openPipe(input, ['app-server', '--listen', 'stdio://'])
  const pending = new Map<number, ReturnType<typeof deferred<JsonObject>>>()
  const approvals = new Map<RpcId, AbortController>()
  let sequence = 0
  let threadId: string | undefined
  let active:
    | {
        id?: string
        started: ReturnType<typeof deferred<void>>
        done: ReturnType<typeof deferred<Outcome>>
        early: JsonObject[]
      }
    | undefined
  let closed = false
  let stopping: Promise<void> | undefined

  function cancelRequests() {
    for (const request of approvals.values()) request.abort()
    approvals.clear()
  }
  function close(unexpected = false): Promise<void> {
    if (stopping) return stopping
    closed = true
    cancelRequests()
    const reason = new Error('Codex connection closed')
    for (const waiting of pending.values()) waiting.reject(reason)
    pending.clear()
    active?.done.reject(reason)
    stopping = input.processes.stop(pipe.info.id).then(() => undefined)
    if (unexpected) input.onDisconnect()
    return stopping
  }
  // Codex can acknowledge turn/start before the model is ready to accept
  // turn/interrupt. Never retarget a waiting control to a subsequent turn.
  async function readyTurn() {
    const target = active
    if (!target?.id) throw new Error('No active Codex turn')
    await bounded(Promise.race([target.started.promise, target.done.promise]))
    if (closed || active !== target) throw new Error('Codex turn already ended')
    return target.id
  }
  function send(payload: JsonObject) {
    if (closed || pipe.stdin.destroyed || pipe.stdin.writableEnded || pipe.stdin.writableNeedDrain)
      throw new Error('Codex transport unavailable')
    pipe.stdin.write(JSON.stringify(payload) + '\n')
  }
  async function call(method: string, params: JsonObject) {
    if (pending.size >= MAX_PENDING) throw new Error('Codex request limit exceeded')
    const id = ++sequence
    const reply = deferred<JsonObject>()
    pending.set(id, reply)
    try {
      send({ method, id, params })
      return await bounded(reply.promise, probe ? PROBE_TIMEOUT_MS : undefined)
    } finally {
      pending.delete(id)
    }
  }

  async function readModels() {
    const rows: unknown[] = []
    let cursor: string | undefined
    for (let page = 0; page < 4 && !closed; page++) {
      const result = await call('model/list', { includeHidden: false, limit: 128, cursor })
      const data = result['data']
      if (!Array.isArray(data)) break
      const pageRows: unknown[] = data.slice(0, 128)
      rows.push(...pageRows)
      const next = result['nextCursor']
      if (!next || typeof next !== 'string' || next.length > 4096 || next === cursor) break
      cursor = next
    }
    return visibleModels('codex', rows)
  }

  async function request(method: string, id: RpcId, params: JsonObject) {
    if (approvals.has(id)) throw new Error('Duplicate active server request')
    const command = method === 'item/commandExecution/requestApproval'
    const file = method === 'item/fileChange/requestApproval'
    if (!command && !file) {
      // Unsupported controls never inherit the answer to a different request.
      if (method === 'item/permissions/requestApproval')
        send({ id, result: { permissions: {}, scope: 'turn' } })
      else if (method === 'item/tool/requestUserInput') send({ id, result: { answers: {} } })
      else send({ id, error: { code: -32601, message: 'Unsupported request' } })
      return
    }
    const turn = active
    const action = command ? params['command'] : (params['grantRoot'] ?? params['reason'])
    if (
      !threadId ||
      !turn?.id ||
      params['threadId'] !== threadId ||
      params['turnId'] !== turn.id ||
      approvals.size >= MAX_PENDING ||
      typeof action !== 'string' ||
      !action.trim()
    ) {
      send({ id, result: { decision: 'decline' } })
      return
    }
    const controller = new AbortController()
    approvals.set(id, controller)
    const key = String(id)
    const prompt = command ? 'Command: ' + action : 'File change: ' + action
    const ok = await approve(input, key, prompt, controller.signal)
    if (controller.signal.aborted || active !== turn || closed) {
      input.onApprovalSettled?.(key, 'rejected')
      return
    }
    approvals.delete(id)
    send({ id, result: { decision: ok ? 'accept' : 'decline' } })
    input.onApprovalSettled?.(key, 'uncertain')
  }

  function receive(msg: JsonObject) {
    const id = msg['id']
    const method = msg['method']
    if (method === undefined) {
      const reply = typeof id === 'number' ? pending.get(id) : undefined
      if (!reply) return
      if (msg['error'] !== undefined) reply.reject(new Error('Codex rejected the request'))
      else reply.resolve(object(msg['result']))
      return
    }
    if (typeof method !== 'string') throw new Error('Invalid Codex method')
    const params = object(msg['params'] ?? {})
    if (method === 'serverRequest/resolved') {
      const key = params['requestId']
      if (isId(key) && params['threadId'] === threadId) approvals.get(key)?.abort()
      return
    }
    if (active && !active.id && params['threadId'] === threadId) {
      // A notification can be in the same read as the turn/start response.
      if (active.early.length >= MAX_PENDING) throw new Error('Too many unbound frames')
      active.early.push(msg)
      return
    }
    if (isId(id)) {
      void request(method, id, params).catch(() => close(true))
      return
    }
    if (!active?.id || params['threadId'] !== threadId) return
    if (method === 'turn/started' && object(params['turn'])['id'] === active.id) {
      active.started.resolve()
      return
    }
    if (method === 'turn/completed') {
      const turn = object(params['turn'])
      if (turn['id'] !== active.id) return
      const status = turn['status']
      const current = active
      active = undefined
      cancelRequests()
      if (status === 'completed' || status === 'interrupted') current.done.resolve(status)
      else if (status === 'failed') current.done.reject(failedTurn(turn['error']))
      else current.done.reject(new Error('Codex turn failed'))
      return
    }
    if (params['turnId'] !== active.id) return
    if (method === 'item/agentMessage/delta' && typeof params['delta'] === 'string')
      input.onDelta(params['delta'])
    if (method === 'error' && params['willRetry'] === true) input.onActivity?.('Retrying')
  }
  const lines = createInterface({ input: pipe.stdout, crlfDelay: Infinity })
  lines.on('line', (line) => {
    if (closed) return
    try {
      receive(object(JSON.parse(line)))
    } catch {
      void close(true)
    }
  })
  lines.on('close', () => void close(true))
  lines.on('error', () => void close(true))
  pipe.once('exit', () => void close(true))

  try {
    const init = await call('initialize', { clientInfo: { name: 'teskra', version: '0.1.0' } })
    const home = input.env['CODEX_HOME']
    if (
      !supportsHandshake('codex', init['userAgent']) ||
      (home &&
        (typeof init['codexHome'] !== 'string' ||
          resolveRuntimePath(input.runtime, init['codexHome']) !==
            resolveRuntimePath(input.runtime, home)))
    )
      throw new ProviderHandshakeError('Unsupported Codex protocol or CLI home')
    send({ method: 'initialized' })
    if (probe) {
      const [login, models] = await Promise.all([
        call('account/read', { refreshToken: false })
          .then(codexLogin)
          .catch(() => 'unknown' as const),
        bounded(readModels(), PROBE_TIMEOUT_MS).catch(() => []),
      ])
      if (closed) throw new Error('Codex connection closed during probe')
      await close()
      return { login, models }
    }
    const model = input.model
    if (model !== undefined) {
      const models = await bounded(readModels(), PROBE_TIMEOUT_MS).catch(() => [])
      if (!models.some((entry) => entry.id === model)) throw new ProviderModelError()
    }
    const resume = input.providerSessionId
    const started = await call(resume ? 'thread/resume' : 'thread/start', {
      ...(resume ? { threadId: resume, excludeTurns: true } : {}),
      ...(model !== undefined ? { model } : {}),
      cwd: input.cwd,
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
    })
    if (model !== undefined && started['model'] !== model) throw new ProviderModelError()
    const sandbox = object(started['sandbox'])
    const thread = object(started['thread'])
    const id = thread['id']
    if (
      typeof id !== 'string' ||
      !id ||
      (resume && resume !== id) ||
      object(thread['status'])['type'] !== 'idle' ||
      started['approvalPolicy'] !== 'on-request' ||
      started['approvalsReviewer'] !== 'user' ||
      sandbox['type'] !== 'readOnly' ||
      sandbox['networkAccess'] !== false ||
      typeof started['cwd'] !== 'string' ||
      resolveRuntimePath(input.runtime, started['cwd']) !==
        resolveRuntimePath(input.runtime, input.cwd)
    )
      throw new ProviderHandshakeError('Codex thread did not match session policy')
    threadId = id
    return {
      providerSessionId: id,
      canSteer: true,
      async quotaStatus() {
        const result = await call('account/rateLimits/read', {})
        const limits = object(result['rateLimits'])
        const used = [limits['primary'], limits['secondary']].flatMap((value) => {
          if (!value) return []
          const percent = object(value)['usedPercent']
          return typeof percent === 'number' ? [percent] : []
        })
        return !used.length ? 'unknown' : used.some((n) => n >= 100) ? 'limited' : 'available'
      },
      async run(text, onAccepted) {
        if (active || closed) throw new Error('Codex session unavailable')
        const done = deferred<Outcome>()
        // A disconnect can arrive before the first RPC has returned.
        void done.promise.catch(() => undefined)
        active = { done, started: deferred<void>(), early: [] }
        try {
          const response = await call('turn/start', {
            threadId,
            clientUserMessageId: randomUUID(),
            input: [{ type: 'text', text }],
          })
          const turn = object(response['turn'])
          if (
            closed ||
            typeof turn['id'] !== 'string' ||
            !turn['id'] ||
            turn['status'] !== 'inProgress'
          )
            throw new Error('Codex did not accept the turn')
          active.id = turn['id']
          onAccepted()
          for (const frame of active.early.splice(0)) receive(frame)
          return await done.promise
        } catch (error) {
          await close(!(error instanceof ProviderTurnError))
          throw error
        }
      },
      async steer(text) {
        const target = await readyTurn()
        const result = await call('turn/steer', {
          threadId,
          expectedTurnId: target,
          clientUserMessageId: randomUUID(),
          input: [{ type: 'text', text }],
        })
        if (result['turnId'] !== target) throw new Error('Wrong Codex steer target')
      },
      async interrupt() {
        const turnId = await readyTurn()
        await call('turn/interrupt', { threadId, turnId })
      },
      close: () => close(),
    }
  } catch (error) {
    await close()
    throw error
  }
}
