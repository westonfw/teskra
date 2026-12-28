import {
  ApiOutlined,
  AuditOutlined,
  CheckCircleOutlined,
  CodeOutlined,
  DisconnectOutlined,
  ExperimentOutlined,
  HistoryOutlined,
  MessageOutlined,
  ReloadOutlined,
  RobotOutlined,
  SendOutlined,
  StopOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import { useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'

import { createLab, type LabAction, type LabView } from './controller'
import './style.css'

type LabEvent = LabView['events'][number]

function useLog(cursor: number) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight
  }, [cursor])
  return ref
}

function Entry({ event }: { event: LabEvent }) {
  const { kind, text, turnId } = event
  if (kind === 'started' || kind === 'completed' || kind === 'interrupted') {
    return (
      <div className={'divider ' + kind}>
        <code>{turnId}</code>
        {text}
      </div>
    )
  }
  const agent = kind === 'assistant' || kind === 'approval'
  return (
    <article className={agent ? 'agent' : 'user'}>
      <div className="author">
        {agent ? (
          <>
            <RobotOutlined />
            模拟 Agent
          </>
        ) : (
          '你'
        )}
        {kind === 'steer' && <small>插话</small>}
        {kind === 'answered' && <small>审批答复</small>}
      </div>
      <p>{text}</p>
    </article>
  )
}

function EventStream({ view }: { view: LabView }) {
  const log = useLog(view.cursor)
  return (
    <section className="panel stream" aria-label="事件流">
      <header>
        <h2>
          <CodeOutlined />
          事件流
        </h2>
        <span>
          游标 <code data-testid="cursor">{view.cursor}</code>
        </span>
      </header>
      <div ref={log} className="entries" tabIndex={0} aria-label="协议事件">
        {view.events.length === 0 && <p>等待第一个事件</p>}
        {view.events.map((event) => (
          <div className="entry" key={event.seq} data-kind={event.kind} title={event.text}>
            <span>#{String(event.seq).padStart(3, '0')}</span>
            <b>{event.kind}</b>
            <span>{event.turnId ?? '—'}</span>
          </div>
        ))}
      </div>
    </section>
  )
}

function SessionLab() {
  const [lab] = useState(createLab)
  const [view, setView] = useState(() => lab.snapshot())
  const [dropReceipt, setDropReceipt] = useState(false)
  const [draft, setDraft] = useState('')
  const [note, setNote] = useState('')
  const input = useRef<HTMLTextAreaElement>(null)
  const log = useLog(view.cursor)
  const { connected, turnId, requestId, queued, events, error } = view
  const busy = turnId !== null
  const paused = !busy && queued.length > 0
  const shouldQueue = busy || paused
  const waiting = requestId !== null
  const canSend = connected && !view.pendingReceipt && draft.trim() !== ''
  const canSteer = canSend && busy && !waiting
  const canRetry =
    connected && events.some((e) => e.kind === 'user' || e.kind === 'queued' || e.kind === 'steer')
  const status = !connected
    ? '已断开'
    : waiting
      ? '等待审批'
      : busy
        ? '执行中'
        : paused
          ? '队列暂停'
          : '空闲'

  function act(action: LabAction) {
    if (action.type === 'send' || action.type === 'steer') lab.dispatch({ ...action, dropReceipt })
    else lab.dispatch(action)
    const next = lab.snapshot()
    setView(next)
    setNote('')
    if (next.error) return
    switch (action.type) {
      case 'send':
      case 'steer':
      case 'reset':
        setDropReceipt(false)
        setDraft('')
        input.current?.focus()
        break
      case 'retry':
        setNote(view.pendingReceipt ? '已取回原回执，未重复投递。' : '已重试，重复消息未写入。')
        break
      case 'reconnect':
        setNote('已重连，补收 ' + String(next.events.length - events.length) + ' 个事件。')
        break
      case 'ask':
      case 'complete':
        if (!connected) setNote('模拟服务端已处理，重连后查看变化。')
    }
  }

  return (
    <main>
      <header className="top">
        <div className="identity">
          <strong>Teskra</strong>
          <h1>会话实验室</h1>
        </div>
        <span className="simulation">
          <ExperimentOutlined />
          本地模拟
        </span>
        <p>仅使用页面内存，不执行真实命令，不发起网络请求。</p>
        <button data-action="reset" onClick={() => act({ type: 'reset' })}>
          <ReloadOutlined />
          重置
        </button>
      </header>
      <div className="workspace">
        <section className="panel chat" aria-label="模拟会话">
          <header>
            <h2>
              <MessageOutlined />
              对话
            </h2>
            <span className="status" data-status={status} role="status">
              {status}
            </span>
            <code>{turnId}</code>
          </header>
          <div ref={log} className="messages" role="log" tabIndex={0} aria-label="对话记录">
            {events.length === 0 && (
              <div className="empty">
                <RobotOutlined />
                <b>开始一次模拟会话</b>发送消息后，可在模拟控制区完成本轮或发起审批。
              </div>
            )}
            {events.map((e) => e.kind !== 'queued' && <Entry key={e.seq} event={e} />)}
          </div>
          {waiting && (
            <div className="approval">
              <strong>
                <AuditOutlined />
                审批请求 <code>{requestId}</code>
              </strong>
              <button
                data-action="deny"
                disabled={!connected}
                onClick={() => act({ type: 'reply', allow: false })}
              >
                拒绝
              </button>
              <button
                className="primary"
                data-action="allow"
                disabled={!connected}
                onClick={() => act({ type: 'reply', allow: true })}
              >
                允许
              </button>
            </div>
          )}
          <div className="composer">
            {queued.length > 0 && (
              <section className="queued" aria-label="消息队列">
                <div>
                  <strong>待发送 · {queued.length}</strong>
                  {paused && (
                    <button
                      data-action="resume"
                      disabled={!connected}
                      onClick={() => act({ type: 'resume' })}
                    >
                      继续队列
                    </button>
                  )}
                </div>
                <ol>
                  {queued.map((text, index) => (
                    <li key={index}>{text}</li>
                  ))}
                </ol>
              </section>
            )}
            <div className="input">
              <textarea
                ref={input}
                aria-label="消息"
                disabled={!connected}
                rows={2}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder={
                  !connected
                    ? '重连后可以继续发送'
                    : shouldQueue
                      ? '补充说明，或为下一轮安排任务…'
                      : '给模拟 Agent 发送消息…'
                }
                onKeyDown={(e) => {
                  if (
                    e.key !== 'Enter' ||
                    e.shiftKey ||
                    e.nativeEvent.isComposing ||
                    e.keyCode === 229
                  )
                    return
                  e.preventDefault()
                  if (e.repeat) return
                  const steer = e.ctrlKey || e.metaKey
                  if (steer ? canSteer : canSend)
                    act({ type: steer ? 'steer' : 'send', text: draft.trim() })
                }}
              />
              <div className="compose-actions">
                <small>
                  {busy && !waiting
                    ? 'Enter 排队 · Ctrl + Enter 插话'
                    : shouldQueue
                      ? 'Enter 排队 · Shift + Enter 换行'
                      : 'Enter 发送 · Shift + Enter 换行'}
                </small>
                <button
                  data-action="steer"
                  disabled={!canSteer}
                  title="把消息直接交给当前轮"
                  onClick={() => act({ type: 'steer', text: draft.trim() })}
                >
                  <ThunderboltOutlined />
                  插话
                </button>
                <button
                  className="primary"
                  data-action="send"
                  disabled={!canSend}
                  onClick={() => act({ type: 'send', text: draft.trim() })}
                >
                  <SendOutlined />
                  {shouldQueue ? '加入队列' : '发送'}
                </button>
              </div>
            </div>
          </div>
        </section>

        <section className="panel controls" aria-label="模拟控制">
          <header>
            <h2>模拟控制</h2>
            <button
              data-action={connected ? 'disconnect' : 'reconnect'}
              className={connected ? '' : 'primary'}
              onClick={() => act({ type: connected ? 'disconnect' : 'reconnect' })}
            >
              {connected ? (
                <>
                  <DisconnectOutlined />
                  断开
                </>
              ) : (
                <>
                  <ApiOutlined />
                  重连
                </>
              )}
            </button>
          </header>
          <div className="actions">
            <button
              data-action="ask"
              disabled={!busy || waiting}
              onClick={() => act({ type: 'ask' })}
            >
              <AuditOutlined />
              发起审批
            </button>
            <button
              data-action="complete"
              disabled={!busy || waiting}
              onClick={() => act({ type: 'complete' })}
            >
              <CheckCircleOutlined />
              完成本轮
            </button>
            <button
              data-action="retry"
              disabled={!canRetry}
              onClick={() => act({ type: 'retry' })}
              title="重新投递最近一次发送，验证去重"
            >
              <HistoryOutlined />
              {view.pendingReceipt ? '核对回执' : '重试发送'}
            </button>
            <button
              data-action="interrupt"
              disabled={!connected || !busy}
              onClick={() => act({ type: 'interrupt' })}
            >
              <StopOutlined />
              中断
            </button>
          </div>
          <label className="drop-receipt">
            <input
              type="checkbox"
              checked={dropReceipt}
              disabled={!connected || !!view.pendingReceipt}
              onChange={(event) => setDropReceipt(event.target.checked)}
            />
            模拟下一条消息的回执丢失
          </label>
          <p className={error ? 'error' : ''} role="status">
            {error ||
              (connected && view.pendingReceipt && '回执丢失。请核对原操作，避免重复发送。') ||
              note ||
              (!connected
                ? '断开期间可模拟服务端操作，重连后补收事件。'
                : waiting
                  ? '模拟 Agent 正在等待你的答复。'
                  : paused
                    ? '队列已暂停。点击“继续队列”启动下一轮。'
                    : busy
                      ? '插话会影响当前轮。完成本轮后，自动处理下一条排队消息。'
                      : '发送一条新消息，启动下一轮。')}
          </p>
        </section>
        <EventStream view={view} />
      </div>
    </main>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('Missing lab root')
createRoot(root).render(<SessionLab />)
