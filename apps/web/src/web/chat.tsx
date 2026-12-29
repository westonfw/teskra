import {
  ArrowDownOutlined,
  ArrowUpOutlined,
  BranchesOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  CodeOutlined,
  LockOutlined,
  PlayCircleOutlined,
  RobotOutlined,
  SettingOutlined,
  SafetyCertificateOutlined,
  StopOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import type { NativeEvent, WebSnapshot } from '@teskra/contracts'
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { errorMessage, operation, type RequestOf } from './client'
import { choose, refresh, useDesk, type Conversation } from './store'
import { AgentChecks } from './agent-checks'
import { AccountAndModel, Connection, useToolPicker, type ToolChoice } from './tool-picker'
import { toolLabel } from './tools-panel'
import { SwitchAccount } from './profiles'

interface ChatProps {
  host: WebSnapshot
  enabled: boolean
}

function submitKey(e: KeyboardEvent<HTMLTextAreaElement>, submit: () => void) {
  if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return
  e.preventDefault()
  if (!e.repeat) submit()
}

export function NewSession({
  host,
  enabled,
  workspaceId,
  manage,
}: ChatProps & { workspaceId: string; manage: (choice: ToolChoice) => void }) {
  const [text, setText] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [submit] = useState(operation)
  const direct = host.workspaces.find((w) => w.id === workspaceId)?.kind === 'folder'
  const preferred = host.defaultAgent ?? host.agents[0]?.agentType ?? ''
  const [agent, setAgent] = useState(preferred)
  const [manual, setManual] = useState(false)
  const picker = useToolPicker(host, workspaceId, agent, enabled)
  const valid = enabled && !pending && !!text.trim() && picker.usable
  const untouched = !text && !manual && !picker.account && !picker.model && !pending
  // A changed host default must never redirect an existing draft.
  useLayoutEffect(() => {
    if (!agent || untouched) setAgent(preferred)
  }, [agent, preferred, untouched])
  async function start() {
    if (!valid) return
    if (
      direct &&
      !window.confirm('这次会话将直接修改主工作区，未做隔离。确认允许工具在原文件夹中操作吗？')
    )
      return
    setPending(true)
    setError('')
    try {
      const created = await submit('create', {
        ...picker.request,
        title: text.trim(),
        ...(direct && { direct: true as const }),
      })
      const state = useDesk.getState()
      if (state.workspaceId === workspaceId && !state.sessionId) choose(workspaceId, created.id)
      else refresh()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="start">
      <section>
        <div className="session-heading">
          <div className="key">
            <BranchesOutlined />
          </div>
          <button
            onClick={() => manage(picker.request)}
            data-action="manageTools"
            disabled={pending}
          >
            <SettingOutlined />
            管理 AI 工具
          </button>
        </div>
        <h2>新建会话</h2>
        <p>
          {direct ? 'AI 工具将在原文件夹中执行。' : '首条消息会自动创建独立的 Git 工作树。'}
          工具、账号和模型选择会保存在本次会话中。
        </p>
        <div className="selectors session-fields">
          <label>
            AI 工具（CLI）
            <select
              value={agent}
              onChange={(e) => {
                setManual(true)
                setAgent(e.target.value)
                picker.changeAccount('')
                setError('')
              }}
              disabled={!enabled || pending}
            >
              {!agent && (
                <option disabled value="">
                  暂无可用的工具
                </option>
              )}
              {agent && !host.agentChecks.some((a) => a.agentType === agent) && (
                <option disabled value={agent}>
                  工具已移除，请重新选择
                </option>
              )}
              {host.agentChecks.map((a) => (
                <option key={a.agentType} value={a.agentType} disabled={a.status !== 'ready'}>
                  {toolLabel(a)}
                  {a.agentType === host.defaultAgent && ' · 默认'}
                </option>
              ))}
            </select>
          </label>
          <AccountAndModel picker={picker} disabled={!enabled || pending} />
        </div>
        {picker.available && <Connection picker={picker} disabled={!enabled || pending} />}
        <AgentChecks
          host={host}
          enabled={enabled && !pending}
          expanded={
            !picker.available || host.agentChecks.some((c) => c.native && c.status !== 'ready')
          }
        />
        <div className="compose">
          <textarea
            aria-label="消息"
            rows={5}
            placeholder="发送第一条消息，例如请梳理这个仓库的启动流程…"
            maxLength={1024}
            value={text}
            disabled={!enabled || pending}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => submitKey(e, () => void start())}
          />
          <div className="tools">
            <small>{text.length} / 1024</small>
            <button
              className="primary"
              disabled={!valid}
              data-action="create"
              onClick={() => void start()}
            >
              {pending ? '正在创建…' : '发送'}
              <ArrowUpOutlined />
            </button>
          </div>
        </div>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </section>
    </div>
  )
}

// Stream fragments form one reply while consecutive and bound to the same turn.
// Keep the original sequence in the journal so a reconnect never re-appends text.
export function groupEvents(events: NativeEvent[]) {
  const rows: NativeEvent[] = []
  for (const event of events) {
    if (event.kind === 'queued') continue
    const last = rows.at(-1)
    if (event.kind === 'delta' && last?.kind === 'delta' && last.turnId === event.turnId)
      last.text += event.text
    else rows.push({ ...event })
  }
  return rows
}

function Transcript({ chat, name }: { chat: Conversation; name: string }) {
  const scroller = useRef<HTMLDivElement>(null)
  const [follow, setFollow] = useState(true)
  const rows = useMemo(() => groupEvents(chat.events), [chat.events])
  useLayoutEffect(() => {
    const el = scroller.current
    if (follow && el) el.scrollTop = el.scrollHeight
  }, [chat.nextSeq, follow, chat.pendingRequestId])
  return (
    <>
      <div
        className="transcript"
        ref={scroller}
        role="log"
        aria-label="会话记录"
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 70)
        }}
      >
        <div className="measure">
          {chat.truncated && <p className="system">仅显示主机保留的最近记录。</p>}
          {!rows.length && <p className="system">等待第一条消息</p>}
          {rows.map((row) => {
            const { kind, text } = row
            if (
              kind === 'approval' &&
              row.requestId === chat.pendingRequestId &&
              row.turnId === chat.session.turnId
            )
              return null
            const you = kind === 'user' || kind === 'steer'
            return (
              <div key={row.seq} data-seq={row.seq} data-kind={kind}>
                {you || kind === 'delta' ? (
                  <article className={you ? 'outgoing' : 'incoming'}>
                    <b>
                      {you ? (
                        kind === 'steer' ? (
                          '你 · 插话'
                        ) : (
                          '你'
                        )
                      ) : (
                        <>
                          <RobotOutlined />
                          {name}
                        </>
                      )}
                    </b>
                    <p>{text}</p>
                  </article>
                ) : kind === 'activity' ? (
                  <details className="activity">
                    <summary>
                      <CodeOutlined />
                      {text.split('\n', 1)[0] || '执行活动'}
                    </summary>
                    <pre>{text}</pre>
                  </details>
                ) : (
                  <p className={'system ' + kind}>
                    {kind === 'completed' ? (
                      <CheckCircleOutlined />
                    ) : kind === 'approval' ? (
                      <SafetyCertificateOutlined />
                    ) : (
                      <ClockCircleOutlined />
                    )}
                    {text || kind}
                  </p>
                )}
              </div>
            )
          })}
        </div>
      </div>
      {!follow && (
        <button className="jump" onClick={() => setFollow(true)}>
          <ArrowDownOutlined />
          回到最新
        </button>
      )}
    </>
  )
}

export function Chat({ host, chat, enabled }: ChatProps & { chat: Conversation }) {
  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState(false)
  const [issue, setIssue] = useState('')
  const [submit] = useState(operation)
  const { session, queuedMessages, pendingRequestId } = chat
  const { id, epoch, turnId, status } = session
  const agent = host.agents.find((a) => a.agentType === session.agentType)
  const approval =
    pendingRequestId && turnId
      ? chat.events.find(
          (e) => e.kind === 'approval' && e.requestId === pendingRequestId && e.turnId === turnId,
        )
      : undefined
  const blocked = !enabled || pending || status === 'uncertain'
  const queue = !!turnId || status === 'paused' || !!queuedMessages.length
  const canSteer = agent?.canSteer && !!turnId && !pendingRequestId
  const canSend = !blocked && !!agent && !!draft.trim()
  const hasInput = host.role === 'control'

  async function command(type: RequestOf<'command'>['type'], allow?: boolean) {
    if (!enabled || pending || (status === 'uncertain' && type !== 'resume')) return
    const typing = type === 'send' || type === 'steer'
    if ((typing && !canSend) || (type === 'steer' && !canSteer)) return
    if ((type === 'steer' || type === 'reply' || type === 'interrupt') && !turnId) return
    if (type === 'reply' && (!pendingRequestId || (!approval && allow))) return
    setPending(true)
    setIssue('')
    try {
      await submit('command', {
        type,
        epoch,
        sessionId: id,
        ...(typing ? { text: draft.trim() } : {}),
        ...(turnId && type !== 'send' && type !== 'resume' ? { turnId } : {}),
        ...(type === 'reply' && pendingRequestId
          ? { requestId: pendingRequestId, allow: !!allow }
          : {}),
      })
      if (typing) setDraft('')
    } catch (e) {
      setIssue(errorMessage(e))
    } finally {
      setPending(false)
      refresh()
    }
  }

  return (
    <section className="conversation" aria-label="Agent 对话">
      <Transcript chat={chat} name={agent?.name ?? session.agentType} />
      <div className="dock">
        <div className="measure">
          {hasInput && !agent && <AgentChecks host={host} enabled={enabled && !pending} expanded />}
          {status === 'uncertain' && (
            <div className="notice danger" role="alert">
              上一轮投递结果未知。请先在主机核对，避免重复执行。
              {hasInput && (
                <button
                  disabled={!enabled || pending || !agent}
                  data-action="resume"
                  onClick={() => {
                    if (
                      window.confirm('已核对主机状态？恢复后会继续执行队列，不会重新发送上一轮。')
                    )
                      void command('resume')
                  }}
                >
                  核对后恢复
                </button>
              )}
            </div>
          )}
          {pendingRequestId && (
            <div className="approval">
              <b>
                <SafetyCertificateOutlined />
                等待审批
              </b>
              <pre>{approval?.text ?? '无法核对请求的完整内容，请在主机检查。'}</pre>
              {hasInput && (
                <div className="buttons">
                  <button
                    disabled={blocked}
                    data-action="deny"
                    onClick={() => void command('reply', false)}
                  >
                    拒绝
                  </button>
                  <button
                    disabled={blocked || !approval}
                    className="primary"
                    data-action="allow"
                    onClick={() => void command('reply', true)}
                  >
                    仅允许这次
                  </button>
                </div>
              )}
            </div>
          )}
          {hasInput && status === 'paused' && !!queuedMessages.length && (
            <div className="notice" role="status">
              消息已保留，无需重发。核对后点击「恢复」继续发送。
            </div>
          )}
          {!!queuedMessages.length && (
            <div className="queue">
              <b>排队中 · {queuedMessages.length}</b>
              <ol>
                {queuedMessages.map((m) => (
                  <li key={m.operationId}>{m.text}</li>
                ))}
              </ol>
            </div>
          )}
          {issue && (
            <p className="error" role="alert">
              {issue}
            </p>
          )}
          {!hasInput ? (
            <p className="system">
              <LockOutlined />
              此设备仅可查看会话
            </p>
          ) : (
            <div className="compose">
              <textarea
                rows={2}
                aria-label="消息"
                maxLength={65536}
                value={draft}
                disabled={blocked}
                placeholder={queue ? '继续输入，发送后加入队列…' : '发送下一条指令…'}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) =>
                  submitKey(e, () => void command(e.ctrlKey || e.metaKey ? 'steer' : 'send'))
                }
              />
              <div className="tools">
                <small>{turnId ? '执行中' : status === 'paused' ? '已暂停' : 'Enter 发送'}</small>
                {agent && !turnId && (
                  <SwitchAccount host={host} session={session} enabled={!blocked} />
                )}
                {status === 'paused' && !turnId && (
                  <button
                    data-action="resume"
                    disabled={blocked || !agent}
                    onClick={() => void command('resume')}
                  >
                    <PlayCircleOutlined />
                    恢复
                  </button>
                )}
                {turnId && (
                  <button
                    data-action="interrupt"
                    disabled={blocked}
                    className="danger"
                    onClick={() => void command('interrupt')}
                  >
                    <StopOutlined />
                    中断
                  </button>
                )}
                {turnId && agent?.canSteer && (
                  <button
                    data-action="steer"
                    disabled={!canSend || !canSteer}
                    title="插入当前轮 · Ctrl + Enter"
                    onClick={() => void command('steer')}
                  >
                    <ThunderboltOutlined />
                    插话
                  </button>
                )}
                <button
                  data-action="send"
                  className="primary"
                  disabled={!canSend}
                  onClick={() => void command('send')}
                >
                  {queue ? '排队' : '发送'}
                  <ArrowUpOutlined />
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  )
}
