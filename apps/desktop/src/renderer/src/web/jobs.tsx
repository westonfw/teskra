import { PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import type { WebJob, WebSnapshot } from '@teskra/contracts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { call, errorMessage, operation } from './client'
import { JobDetails, JobStatus } from './jobs-detail'
import { CreateJob } from './jobs-form'
import './jobs.css'

interface Props {
  workspaceId: string
  host: WebSnapshot
  mode: WebJob['mode']
  enabled: boolean
}

export default function Jobs(props: Props) {
  return <JobBoard key={props.workspaceId + props.mode} {...props} />
}

function JobBoard({ workspaceId, host, mode, enabled }: Props) {
  const [jobs, setJobs] = useState<WebJob[]>()
  // undefined selects the most recent job once, null keeps a new draft open across polls.
  const [selection, select] = useState<string | null>()
  const [issue, setIssue] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)
  const [post] = useState(operation)
  const pending = useRef<AbortController | null>(null)
  const active = jobs?.find((job) => job.id === selection)
  const control = host.role === 'control'
  const team = mode === 'team'
  const label = team ? '团队任务' : '任务'
  const disabled = !enabled || !control || busy || !!issue
  const refresh = useCallback(async () => {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    const { signal } = controller
    try {
      const list = await call('jobList', { workspaceId }, { signal })
      if (signal.aborted) return
      const items = list.filter((job) => job.mode === mode)
      setJobs(items)
      select((prev) => (prev === undefined || (!control && !prev) ? (items[0]?.id ?? null) : prev))
      setIssue('')
    } catch (err) {
      if (!signal.aborted) setIssue(errorMessage(err))
    } finally {
      if (pending.current === controller) pending.current = null
    }
  }, [workspaceId, mode, control])

  useEffect(() => {
    void refresh()
    function poll() {
      if (!document.hidden && !pending.current) void refresh()
    }
    const timer = window.setInterval(poll, 3000)
    document.addEventListener('visibilitychange', poll)
    return () => {
      pending.current?.abort()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', poll)
    }
  }, [refresh])

  function open(id: string | null) {
    setError('')
    select(id)
  }

  async function change(action: () => Promise<WebJob>) {
    if (disabled) return
    setBusy(true)
    setError('')
    try {
      const result = await action()
      pending.current?.abort()
      setJobs((items) => [result, ...(items ?? []).filter((job) => job.id !== result.id)])
      open(result.id)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="jobs" aria-label={team ? '团队模式' : '任务模式'}>
      <div className="job-toolbar">
        <h2>{team ? '团队模式' : '任务模式'}</h2>
        <button
          className="square"
          aria-label="刷新任务"
          title="刷新任务"
          onClick={() => {
            setReload((n) => n + 1)
            void refresh()
          }}
        >
          <ReloadOutlined />
        </button>
        {control && (
          <button
            data-action="jobNew"
            disabled={busy || selection == null}
            onClick={() => open(null)}
          >
            <PlusOutlined />
            新建{label}
          </button>
        )}
      </div>
      {!!jobs?.length && (
        <select
          className="job-switch"
          aria-label="切换任务"
          value={selection ?? ''}
          disabled={busy}
          onChange={(event) => open(event.target.value)}
        >
          {!active && (
            <option disabled value="">
              选择已有任务
            </option>
          )}
          {jobs.map((job) => (
            <option value={job.id} key={job.id}>
              {job.goal.slice(0, 70)}
            </option>
          ))}
        </select>
      )}
      {(error || issue) && (
        <p className="job-alert error" role="alert">
          {issue || error}
        </p>
      )}
      <div className="job-layout">
        <div className="job-content" key={selection}>
          {jobs && (
            <div className="job-body">
              {active ? (
                <JobDetails
                  job={active}
                  reload={reload}
                  host={host}
                  disabled={disabled}
                  change={(action) => void change(action)}
                />
              ) : selection ? (
                <p className="job-note">此任务已不在最近的任务列表中，请重新选择。</p>
              ) : control ? (
                <>
                  <div>
                    <h3>{team ? '新建团队任务' : '新建任务'}</h3>
                    <p className="job-note">
                      {team
                        ? '负责人先拆分目标。你确认分工后，开发者在独立的 Git 工作树中并行执行。'
                        : '执行者在独立的 Git 工作树中开发。通过评审和验收后，由你决定是否合并。'}
                    </p>
                  </div>
                  <CreateJob
                    host={host}
                    mode={mode}
                    disabled={disabled}
                    busy={busy}
                    create={(spec) =>
                      void change(() => post('jobCreate', { ...spec, workspaceId }))
                    }
                  />
                </>
              ) : (
                <p className="job-note">此项目暂无{label}。当前设备仅可查看。</p>
              )}
            </div>
          )}
          {!jobs && !issue && (
            <p className="job-note" role="status">
              正在加载任务…
            </p>
          )}
        </div>
        <nav className="job-history" aria-label="最近任务">
          <h3>最近任务</h3>
          {jobs?.map((job) => (
            <button
              key={job.id}
              aria-current={job.id === selection}
              disabled={busy}
              onClick={() => open(job.id)}
            >
              <span className="job-history-goal">{job.goal}</span>
              <span className="job-row">
                <JobStatus state={job.status} />
                <small>
                  {new Date(job.updatedAt).toLocaleString('zh-CN', {
                    month: 'numeric',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </small>
              </span>
            </button>
          ))}
          {jobs?.length === 0 && <p className="job-note">暂无{label}</p>}
        </nav>
      </div>
    </section>
  )
}
