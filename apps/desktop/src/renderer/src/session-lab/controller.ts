import type { LabCommand } from '@teskra/contracts/session-lab'
import { createSimulator, type LabEvent } from './simulator'

export type LabAction =
  | { type: 'send' | 'steer'; text: string; dropReceipt?: boolean }
  | { type: 'reply'; allow: boolean }
  | {
      type:
        'complete' | 'interrupt' | 'ask' | 'disconnect' | 'reconnect' | 'reset' | 'retry' | 'resume'
    }

export interface LabView {
  connected: boolean
  pendingReceipt: string | null
  turnId: string | null
  requestId: string | null
  queued: string[]
  cursor: number
  events: LabEvent[]
  error: string | null
}

function emptyView(): LabView {
  return {
    connected: true,
    pendingReceipt: null,
    turnId: null,
    requestId: null,
    queued: [],
    cursor: 0,
    events: [],
    error: null,
  }
}

export function createLab() {
  let scope = { sessionId: 'lab', epoch: 1 }
  let host = createSimulator(scope)
  let view = emptyView()
  let last: LabCommand | undefined
  let sequence = 0

  function sync() {
    const result = host.read({ ...scope, seq: view.cursor })
    if (!result.ok) {
      view = { ...view, error: result.error.message }
      return
    }
    view = { ...view, ...result.data, events: [...view.events, ...result.data.events] }
  }

  function dispatch(action: LabAction) {
    view = { ...view, error: null }
    if (action.type === 'reset') {
      scope = { ...scope, epoch: scope.epoch + 1 }
      host = createSimulator(scope)
      last = undefined
      view = emptyView()
      return
    }
    if (action.type === 'disconnect' || action.type === 'reconnect') {
      view.connected = action.type === 'reconnect'
      if (view.connected) sync()
      return
    }

    const op = { ...scope, operationId: String(++sequence) }
    if (action.type === 'ask' || action.type === 'complete') {
      // The simulated provider can emit while offline. Target only the
      // visible turn so a second click never settles an unseen queued turn.
      if (!view.turnId) {
        view.error = '当前没有可操作的轮次。'
        return
      }
      const target = { ...op, turnId: view.turnId }
      const result = host.signal(
        action.type === 'ask'
          ? {
              ...target,
              type: 'ask',
              requestId: 'R' + String(sequence),
              text: '是否允许运行登录模块的测试？（仅模拟）',
            }
          : { ...target, type: 'complete', text: '本轮模拟执行结束，未运行实际命令。' },
      )
      if (!result.ok) view.error = result.error.message
      if (view.connected) sync()
      return
    }

    if (!view.connected) {
      view.error = '当前已断开，请先重连。'
      return
    }
    if (view.pendingReceipt && (action.type === 'send' || action.type === 'steer')) {
      view.error = '请先核对上一条消息的回执。'
      return
    }
    const turnId = view.turnId
    let command: LabCommand
    switch (action.type) {
      case 'retry':
        if (!last) return
        command = last
        break
      case 'send':
        command = { ...op, type: action.type, text: action.text }
        break
      case 'resume':
        command = { ...op, type: 'resume' }
        break
      case 'steer':
        if (!turnId) return
        command = { ...op, type: action.type, turnId, text: action.text }
        break
      case 'interrupt':
        if (!turnId) return
        command = { ...op, type: action.type, turnId }
        break
      case 'reply':
        if (!turnId || !view.requestId) return
        command = { ...op, type: 'reply', turnId, requestId: view.requestId, allow: action.allow }
        break
    }
    const result = host.command(command)
    if (!result.ok) view.error = result.error.message
    else if (action.type === 'send' || action.type === 'steer') {
      // The event stream and the command reply can fail independently.
      last = command
      view.pendingReceipt = action.dropReceipt ? command.operationId : null
    } else if (action.type === 'retry' && result.data.operationId === view.pendingReceipt) {
      view.pendingReceipt = null
    }
    sync()
  }

  dispatch({ type: 'send', text: '请修复登录超时的问题，先检查现有测试。' })
  return { snapshot: () => view, dispatch }
}
