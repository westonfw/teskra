import { InboxOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import type { MailDispatch, WebSnapshot } from '@teskra/contracts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { call, errorMessage, operation, type ResponseOf } from './client'
import './mailbox.css'

type Props = { workspaceId: string; host: WebSnapshot; enabled: boolean }
const status = { queued: '待执行', running: '执行中', completed: '已通过', failed: '未通过' }

export default function Mailbox({ workspaceId, host, enabled }: Props) {
  const [jobs, setJobs] = useState<MailDispatch[]>([])
  const [tasks, setTasks] = useState<ResponseOf<'mailTasks'>>([])
  const [taskId, setTaskId] = useState('')
  const [agent, setAgent] = useState('')
  const [parentKey, setParentKey] = useState('')
  const [prompt, setPrompt] = useState('')
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')
  const [issue, setIssue] = useState('')
  const [ready, setReady] = useState(false)
  const [post] = useState(operation)
  const active = useRef<AbortController | null>(null)

  // A change of workspace remounts this pane. Out-of-order reads from a
  // previous poll must not replace the result of a manual retry or claim.
  const refresh = useCallback(async () => {
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    try {
      const [next, list] = await Promise.all([
        call('mailList', { workspaceId }, { signal }),
        call('mailTasks', { workspaceId }, { signal }),
      ])
      if (signal.aborted) return
      setTasks(list)
      setJobs(next)
      setIssue('')
      setReady(true)
    } catch (e) {
      if (!signal.aborted) setIssue(errorMessage(e))
    } finally {
      if (active.current === controller) active.current = null
    }
  }, [workspaceId])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => {
      if (!document.hidden && !active.current) void refresh()
    }, 5000)
    return () => {
      window.clearInterval(timer)
      active.current?.abort()
    }
  }, [refresh])

  const tools = host.agentChecks.filter((a) => a.headless)
  const name = (type: string) => host.agentChecks.find((a) => a.agentType === type)?.name ?? type
  const title = (id: string) => tasks.find((t) => t.id === id)?.title ?? id
  const selectedTask = taskId || tasks[0]?.id || ''
  const agentType = agent || tools[0]?.agentType || ''
  const parents = jobs.filter((j) => j.status === 'running' && j.depth < 3)
  const key = (job: MailDispatch) => job.id + '/' + String(job.attempt)
  const parent = parents.find((j) => key(j) === parentKey)
  const blocked = !!pending || !!issue || !enabled
  const canDispatch =
    !blocked &&
    !!prompt.trim() &&
    (!parentKey || !!parent) &&
    tasks.some((t) => t.id === selectedTask) &&
    tools.some((a) => a.agentType === agentType)

  async function perform(action: string, send: () => Promise<unknown>) {
    if (blocked) return
    setPending(action)
    setError('')
    try {
      await send()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      await refresh()
      setPending('')
    }
  }

  function dispatch() {
    if (!canDispatch) return
    void perform('dispatch', async () => {
      await post('mailDispatch', {
        workspaceId,
        taskId: selectedTask,
        agentType,
        prompt,
        ...(parent ? { parentId: parent.id, parentAttempt: parent.attempt } : {}),
      })
      setPrompt('')
      setParentKey('')
    })
  }

  return (
    <section className="inspector mailbox" aria-label="多 Agent 收件箱">
      <header>
        <InboxOutlined />
        <b>工作区收件箱</b>
        <small>{jobs.filter((j) => j.status === 'running').length} / 4 执行中</small>
        <button className="square" aria-label="刷新收件箱" onClick={() => void refresh()}>
          <ReloadOutlined />
        </button>
      </header>
      {(issue || error) && (
        <p className="error" role="alert">
          {issue || error}
        </p>
      )}
      <div className="mail-scroll">
        {ready &&
          host.role === 'control' &&
          (tasks.length && tools.length ? (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                dispatch()
              }}
            >
              <div className="selectors">
                <label>
                  派发任务
                  <select
                    aria-label="派发任务"
                    value={selectedTask}
                    disabled={blocked}
                    onChange={(e) => setTaskId(e.target.value)}
                  >
                    {!tasks.some((t) => t.id === selectedTask) && (
                      <option value={selectedTask}>任务已不可用</option>
                    )}
                    {tasks.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.title}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  执行代理
                  <select
                    aria-label="执行代理"
                    value={agentType}
                    disabled={blocked}
                    onChange={(e) => setAgent(e.target.value)}
                  >
                    {!tools.some((a) => a.agentType === agentType) && (
                      <option disabled value={agentType}>
                        工具不可用，请重新选择
                      </option>
                    )}
                    {tools.map((a) => (
                      <option key={a.agentType} value={a.agentType}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {(parents.length > 0 || parentKey) && (
                <select
                  aria-label="上级派发"
                  disabled={blocked}
                  value={parentKey}
                  onChange={(e) => setParentKey(e.target.value)}
                >
                  <option value="">独立派发</option>
                  {parentKey && !parent && (
                    <option value={parentKey}>上级任务已结束，请重新选择</option>
                  )}
                  {parents.map((j) => (
                    <option key={key(j)} value={key(j)}>
                      跟随 {title(j.taskId)} · {name(j.agentType)} · {j.id.slice(0, 8)}
                    </option>
                  ))}
                </select>
              )}
              <textarea
                aria-label="任务说明"
                rows={3}
                maxLength={65536}
                placeholder="说明要完成的工作和交付内容…"
                required
                value={prompt}
                disabled={blocked}
                onChange={(e) => setPrompt(e.target.value)}
              />
              <div className="mail-controls">
                <small>
                  在桌面确认验收标准后即可执行。每次执行使用独立工作树，完成后自动评审。
                </small>
                <button
                  type="submit"
                  data-action="mailDispatch"
                  className="primary"
                  disabled={!canDispatch}
                >
                  <PlusOutlined />
                  加入收件箱
                </button>
              </div>
            </form>
          ) : (
            <p>
              {tasks.length ? '当前主机没有可用的执行代理。' : '请先在桌面创建任务并确认验收标准。'}
            </p>
          ))}
        {!ready && !issue && <p>正在读取收件箱…</p>}
        {ready && !jobs.length && <p>收件箱为空</p>}
        {jobs.map((job) => {
          const retry =
            job.status === 'failed' &&
            job.attempt < 3 &&
            (!job.parentId ||
              parents.some((j) => j.id === job.parentId && j.attempt === job.parentAttempt))
          const method = retry ? 'mailRetry' : 'mailExecute'
          const { id, attempt } = job
          return (
            <section className="mail-item" key={id} data-mail={id}>
              <div className="mail-controls">
                <strong>{title(job.taskId)}</strong>
                <span className={'mail-status ' + job.status}>{status[job.status]}</span>
              </div>
              <small>
                {name(job.agentType)} · 第 {attempt} 次尝试
                {job.parentId && ' · 上级 ' + job.parentId.slice(0, 8)}
              </small>
              <p>{job.prompt}</p>
              {job.text && (
                <p className={job.status === 'failed' ? 'error' : 'mail-result'}>{job.text}</p>
              )}
              <div className="mail-controls">
                <details>
                  <summary>执行记录</summary>
                  <code>派发 {id}</code>
                  {job.runId && <code>运行 {job.runId}</code>}
                  {job.workflowRunId && <code>工作流 {job.workflowRunId}</code>}
                  {job.panelId && <code>评审 {job.panelId}</code>}
                </details>
                {host.role === 'control' && (job.status === 'queued' || retry) && (
                  <button
                    type="button"
                    data-action={method}
                    disabled={blocked}
                    onClick={() =>
                      void perform(id, () => call(method, { workspaceId, id, attempt }))
                    }
                  >
                    {pending === id ? '正在提交…' : retry ? '重新排队' : '开始执行'}
                  </button>
                )}
              </div>
            </section>
          )
        })}
      </div>
    </section>
  )
}
