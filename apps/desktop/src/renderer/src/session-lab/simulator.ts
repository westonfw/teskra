import type { IpcResult } from '@teskra/contracts'
import {
  labCommandSchema,
  labCursorSchema,
  labSignalSchema,
  type LabCommand,
  type LabCursor,
  type LabSignal,
} from '@teskra/contracts/session-lab'

type Kind =
  | 'user'
  | 'queued'
  | 'steer'
  | 'started'
  | 'assistant'
  | 'approval'
  | 'answered'
  | 'completed'
  | 'interrupted'
export interface LabEvent {
  readonly seq: number
  readonly kind: Kind
  readonly turnId: string | null
  readonly text: string
}

interface Receipt {
  readonly operationId: string
  readonly seq: number
}

function reject(
  message: string,
  code: 'VALIDATION_FAILED' | 'CONFLICT' | 'CAPABILITY_NOT_AVAILABLE' = 'CONFLICT',
): IpcResult<never> {
  return { ok: false, error: { code, message, retryable: false } }
}

// A bounded, synchronous stand-in for a single host. An append and the
// corresponding receipt are committed together before control returns.
// Provider acceptance is instantaneous here. This is NOT a durable outbox.
export function createSimulator(scope: Pick<LabCursor, 'sessionId' | 'epoch'>, canSteer = true) {
  const { sessionId, epoch } = scope
  const history: LabEvent[] = []
  const receipts = new Map<string, { payload: string; receipt: Receipt }>()
  const queue: string[] = []
  const answered = new Set<string>()
  let turnId: string | null = null
  let requestId: string | null = null
  let turns = 0

  const belongs = (input: Pick<LabCursor, 'sessionId' | 'epoch'>) =>
    input.sessionId === sessionId && input.epoch === epoch

  function emit(kind: Kind, text: string) {
    history.push(
      Object.freeze({
        seq: history.length + 1,
        kind,
        turnId: kind === 'queued' ? null : turnId,
        text,
      }),
    )
  }
  function start(text: string) {
    turnId = 'T' + String(++turns)
    emit('started', '开始执行')
    emit('user', text)
  }
  function next() {
    const head = queue.shift()
    if (head !== undefined) start(head)
  }

  function execute(input: LabCommand | LabSignal): IpcResult<Receipt> {
    if (!belongs(input)) return reject('会话或宿主代次已变更。')
    // Schemas normalize property order and trim message text before deduplication.
    const payload = JSON.stringify(input)
    const prior = receipts.get(input.operationId)
    if (prior) {
      return prior.payload === payload
        ? { ok: true, data: prior.receipt }
        : reject('同一操作编号不能用于不同内容。')
    }
    if ('turnId' in input && input.turnId !== turnId) return reject('目标轮次已失效。')
    // Bound both retained text and dedupe records. Never silently evict an old
    // receipt and then accept a retry of the original operation as a new one.
    if (receipts.size >= 256) return reject('实验记录已满，请重置。')
    switch (input.type) {
      case 'send':
        if (turnId || queue.length) {
          queue.push(input.text)
          emit('queued', input.text)
        } else start(input.text)
        break
      case 'resume':
        if (turnId || !queue.length) return reject('没有暂停的队列。')
        next()
        break
      case 'steer':
        if (!canSteer) return reject('当前 Agent 不支持插话。', 'CAPABILITY_NOT_AVAILABLE')
        if (requestId) return reject('请先处理当前审批。')
        emit('steer', input.text)
        break
      case 'ask':
        if (requestId || answered.has(input.requestId)) return reject('审批已发起或处理。')
        requestId = input.requestId
        emit('approval', input.text)
        break
      case 'reply':
        if (input.requestId !== requestId) return reject('审批请求已失效。')
        answered.add(requestId)
        requestId = null
        emit('answered', input.allow ? '已允许本次请求' : '已拒绝本次请求')
        break
      case 'complete':
        if (requestId) return reject('请先处理当前审批。')
        emit('assistant', input.text)
        emit('completed', '本轮完成')
        turnId = null
        next()
        break
      case 'interrupt':
        if (requestId) answered.add(requestId)
        requestId = null
        emit('interrupted', '本轮已中断')
        turnId = null
        break
    }
    const receipt = Object.freeze({ operationId: input.operationId, seq: history.length })
    receipts.set(input.operationId, { payload, receipt })
    return { ok: true, data: receipt }
  }

  function read(cursor: LabCursor) {
    const result = labCursorSchema.safeParse(cursor)
    if (!result.success || !belongs(result.data) || result.data.seq > history.length) {
      return reject('游标失效，请重新同步。')
    }
    return {
      ok: true as const,
      data: {
        turnId,
        requestId,
        queued: queue.slice(),
        events: history.slice(result.data.seq),
        cursor: history.length,
      },
    }
  }

  return {
    read,
    command(value: unknown) {
      const input = labCommandSchema.safeParse(value)
      return input.success
        ? execute(input.data)
        : reject('无效消息，请检查正文、长度或目标。', 'VALIDATION_FAILED')
    },
    signal(value: unknown) {
      const input = labSignalSchema.safeParse(value)
      return input.success ? execute(input.data) : reject('无效的模拟事件。', 'VALIDATION_FAILED')
    },
  }
}
