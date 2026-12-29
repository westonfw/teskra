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
  const [newTitle, setNewTitle] = useState('')
  const [requirements, setRequirements] = useState('')
  const [reviewers, setReviewers] = useState<Record<string, string>>({})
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
  // Keep a draft pinned to the user's choice while polling for new tasks.
  const creating = !taskId
  const criteria = requirements
    .split(/\r?\n/u)
    .map((s) => s.trim())
    .filter(Boolean)
  const validCriteria =
    criteria.length > 0 && criteria.length <= 12 && criteria.every((s) => s.length <= 500)
  const confirmed = tasks.some((t) => t.id === taskId && t.confirmed)

  const agentType = agent || tools[0]?.agentType || ''
  const parents = jobs.filter((j) => j.status === 'running' && j.depth < 3)
  const key = (job: MailDispatch) => job.id + '/' + String(job.attempt)
  const parent = parents.find((j) => key(j) === parentKey)
  const blocked = !!pending || !!issue || !enabled
  const canDispatch =
    !blocked &&
    !!prompt.trim() &&
    (!parentKey || !!parent) &&
    (creating ? !!newTitle.trim() && validCriteria && prompt.trim().length <= 4000 : confirmed) &&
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
    if (
      creating &&
      !window.confirm(
        '确认以下验收标准并加入收件箱？本次只排队，点击「开始执行」后才会调用 AI。\n\n' +
          newTitle.trim() +
          '\n' +
          criteria.map((c) => '• ' + c).join('\n'),
      )
    )
      return
    void perform('dispatch', async () => {
      if (creating) {
        await post('mailCreate', {
          workspaceId,
          title: newTitle.trim(),
          worker: agentType,
          instruction: prompt.trim(),
          criteria,
          confirm: true,
        })
        setNewTitle('')
        setRequirements('')
      } else {
        await post('mailDispatch', {
          workspaceId,
          taskId,
          agentType,
          prompt,
          ...(parent ? { parentId: parent.id, parentAttempt: parent.attempt } : {}),
        })
      }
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
          (tools.length ? (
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
                    value={taskId}
                    disabled={blocked}
                    onChange={(e) => {
                      setTaskId(e.target.value)
                      setParentKey('')
                    }}
                  >
                    <option value="">新建任务</option>
                    {!creating && !tasks.some((t) => t.id === taskId) && (
                      <option value={taskId}>任务已不可用</option>
                    )}
                    {tasks.map((t) => (
                      <option key={t.id} value={t.id} disabled={!t.confirmed}>
                        {t.title}
                        {!t.confirmed && ' · 验收标准未确认'}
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
              {creating && (
                <>
                  <label className="mail-field">
                    任务名称
                    <input
                      required
                      maxLength={160}
                      disabled={blocked}
                      value={newTitle}
                      placeholder="例如，补充导出功能"
                      onChange={(e) => setNewTitle(e.target.value)}
                    />
                  </label>
                  <label className="mail-field">
                    验收标准
                    <textarea
                      required
                      rows={3}
                      maxLength={6100}
                      disabled={blocked}
                      value={requirements}
                      onChange={(e) => setRequirements(e.target.value)}
                      placeholder="每行一条，例如，导出文件包含全部筛选结果"
                    />
                    <small className={requirements && !validCriteria ? 'error' : ''}>
                      每行一条，最多 12 条，每条不超过 500 字。希望 AI
                      自动拟定标准时，请使用上方的「任务」模式。
                    </small>
                  </label>
                </>
              )}
              {!creating && !confirmed && (
                <small className="error">任务已不可用或未确认验收标准，请重新选择。</small>
              )}
              {!creating && (parents.length > 0 || parentKey) && (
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
                maxLength={creating ? 4000 : 65536}
                placeholder="说明要完成的工作和交付内容…"
                required
                value={prompt}
                disabled={blocked}
                onChange={(e) => setPrompt(e.target.value)}
              />
              <div className="mail-controls">
                <small>加入后等待手动执行。每次执行使用独立工作树，完成后自动评审。</small>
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
            <p>当前主机没有可用的执行工具，请打开「AI 工具设置」重新检测。</p>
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
          const reviewer = reviewers[id] ?? ''
          const available = !reviewer || tools.some((t) => t.agentType === reviewer)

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
                  <div className="mail-execute">
                    {!retry && (
                      <label>
                        评审工具
                        <select
                          disabled={blocked}
                          value={reviewer}
                          onChange={(e) => setReviewers({ ...reviewers, [id]: e.target.value })}
                        >
                          <option value="">使用主机默认设置</option>
                          {!available && (
                            <option disabled value={reviewer}>
                              工具已不可用
                            </option>
                          )}
                          {tools.map((t) => (
                            <option key={t.agentType} value={t.agentType}>
                              {t.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <button
                      type="button"
                      data-action={method}
                      disabled={blocked || (!retry && !available)}
                      onClick={() =>
                        void perform(id, () =>
                          retry
                            ? call('mailRetry', { workspaceId, id, attempt })
                            : call('mailExecute', {
                                workspaceId,
                                id,
                                attempt,
                                ...(reviewer && { reviewers: [reviewer] }),
                              }),
                        )
                      }
                    >
                      {pending === id ? '正在提交…' : retry ? '重新排队' : '开始执行'}
                    </button>
                  </div>
                )}
              </div>
            </section>
          )
        })}
      </div>
    </section>
  )
}
