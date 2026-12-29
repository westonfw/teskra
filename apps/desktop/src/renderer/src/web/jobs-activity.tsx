import type {
  WebJob,
  WebJobActivity,
  WebJobActivityRun as Run,
  WebJobActivityEntry,
  WebJobStep,
} from '@teskra/contracts'
import { useEffect, useState } from 'react'
import { call } from './client'
import { subscribeJobUpdates } from './store'

export const stepNames: Record<string, string> = {
  implement: '开发',
  fix: '返工',
  'test-implement': '测试',
  'test-fix': '测试',
  'review-implement': '评审',
  'review-fix': '评审',
  'gate-implement': '验收',
  'gate-fix': '验收',
}
const phases = {
  planning: '规划',
  implement: '开发',
  fix: '返工',
  review: '评审',
  integrating: '集成检查',
}
const queue = {
  fifo: '等待前面的任务',
  capacity: '等待可用的执行名额',
  directory_busy: '等待目录释放',
  worktree_busy: '等待工作树释放',
}

function executing(job: WebJob) {
  return job.status === 'planning' || job.status === 'running' || job.status === 'integrating'
}

interface Snapshot extends WebJobActivity {
  received: number
}
// Updates to the selected task are independent of the list and never remount
// the plan editor or invalidate a delivery preview on a mere output event.
export function useJobActivity(base: WebJob, reload: number) {
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [offline, setOffline] = useState(false)
  const { workspaceId, id, version } = base
  const live = executing(base)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let pending = false
    let dirty = false
    async function refresh() {
      if (signal.aborted || document.hidden) return
      if (pending) {
        dirty = true
        return
      }
      pending = true
      try {
        const data = await call('jobActivity', { workspaceId, id }, { signal })
        if (
          !signal.aborted &&
          data.job.id === id &&
          data.job.workspaceId === workspaceId &&
          data.job.version >= version
        ) {
          setSnapshot({ ...data, received: Date.now() })
          setOffline(false)
        }
      } catch {
        if (!signal.aborted) setOffline(true)
      } finally {
        pending = false
        if (dirty) {
          dirty = false
          void refresh()
        }
      }
    }
    const update = () => void refresh()
    const unsubscribe = live ? subscribeJobUpdates(update) : undefined
    const timer = live ? window.setInterval(update, 3000) : undefined
    document.addEventListener('visibilitychange', update)
    window.addEventListener('online', update)
    update()
    return () => {
      controller.abort()
      unsubscribe?.()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', update)
      window.removeEventListener('online', update)
    }
  }, [workspaceId, id, version, live, reload])
  return {
    snapshot: snapshot?.job.id === id && snapshot.job.version >= version ? snapshot : undefined,
    offline,
  }
}

function clock(value: string) {
  return new Date(value).toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}
function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  return (
    (hours ? String(hours) + ' 小时 ' : '') +
    (minutes ? String(minutes % 60) + ' 分 ' : '') +
    String(seconds % 60) +
    ' 秒'
  )
}
function current(run: Run) {
  return (
    !run.finishedAt && !['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status)
  )
}

function runNote(run: Run) {
  if (run.alert) return run.alert
  switch (run.status) {
    case 'queued':
      return '排队中 · ' + (run.queuedReason ? queue[run.queuedReason] : '等待调度')
    case 'created':
    case 'preparing':
      return '正在准备运行环境'
    case 'waiting_for_user':
      return '等待用户输入，请查看执行主机'
    case 'waiting_for_permission':
      return '等待授权，请查看执行主机'
    case 'waiting_for_agent':
      return '等待其他工具完成'
    default:
      return undefined
  }
}
function stepLabel(step: WebJobStep) {
  return '第 ' + String(step.iteration + 1) + ' 轮 · ' + (stepNames[step.nodeId] ?? step.nodeId)
}

function recentEvents(job: WebJob, runs: Run[], name: (agent: string) => string) {
  const events: (WebJobActivityEntry & { actor: string })[] = []
  function actor(index: number | undefined, role: string) {
    const title = job.mode === 'team' && index !== undefined ? job.parts[index]?.title : undefined
    return title ? title + ' · ' + role : role
  }
  for (const run of runs) {
    const label = actor(run.index, name(run.agentType) + ' · ' + phases[run.phase])
    events.push({
      at: run.startedAt ?? run.createdAt,
      actor: label,
      kind: 'notice',
      text: run.startedAt ? '工具已启动' : '已创建运行',
    })
    for (const entry of run.entries) events.push({ ...entry, actor: label })
    if (run.finishedAt) {
      const text =
        run.alert ??
        (run.status === 'completed'
          ? '工具已完成'
          : run.status === 'cancelled'
            ? '已取消'
            : run.status === 'interrupted'
              ? '执行中断'
              : '工具运行失败')
      events.push({
        at: run.finishedAt,
        actor: label,
        kind: run.status === 'failed' ? 'warning' : 'notice',
        text,
      })
    }
  }
  for (const [index, part] of job.parts.entries()) {
    for (const step of part.steps) {
      if (step.finishedAt && step.note && step.status !== 'skipped')
        events.push({
          at: step.finishedAt,
          actor: actor(index, stepLabel(step)),
          kind: step.status === 'failed' ? 'warning' : 'notice',
          text: step.note,
        })
    }
  }
  return events
    .sort((a, b) => a.at.localeCompare(b.at))
    .slice(-40)
    .reverse()
}

function CurrentActivity({
  job,
  runs,
  now,
  name,
}: {
  job: WebJob
  runs: Run[]
  now: number | null
  name: (agent: string) => string
}) {
  const team = job.mode === 'team'
  function line(index?: number) {
    const part = index === undefined ? undefined : job.parts[index]
    const step = part?.steps.find((s) => s.status === 'running')
    const acting = runs.filter(
      (r) =>
        current(r) &&
        r.index === index &&
        (job.status === 'planning'
          ? r.phase === 'planning'
          : job.status === 'integrating'
            ? r.phase === 'integrating'
            : true),
    )
    const phase =
      job.status === 'planning'
        ? team
          ? '制定分工'
          : '生成验收标准'
        : job.status === 'integrating'
          ? acting.length
            ? '集成测试'
            : '准备合并并检查冲突'
          : step
            ? stepLabel(step)
            : acting[0]
              ? phases[acting[0].phase]
              : '准备工作流'
    const agent = part
      ? step?.nodeId.startsWith('review')
        ? job.reviewers.map(name).join('、')
        : name(part.worker)
      : job.status === 'integrating' && !acting.length
        ? '执行主机'
        : name(job.leader ?? job.workers[0]!)
    return (
      <div className="job-now" key={index ?? 'leader'}>
        {part && team && <strong className="job-now-title">{part.title}</strong>}
        {acting.length === 0 && (
          <div className="job-now-line">
            <strong>{phase}</strong>
            <span>
              {step?.nodeId.startsWith('test-') || step?.nodeId.startsWith('gate-')
                ? '执行主机'
                : agent}
            </span>
            {step?.startedAt && <small>{clock(step.startedAt)} 开始</small>}
          </div>
        )}
        {acting.map((run, i) => {
          const entry = run.entries.at(-1)
          const progress = run.entries.filter((e) => e.kind === 'progress').at(-1)
          const last = [run.lastOutputAt, entry?.at, run.startedAt, run.createdAt]
            .filter((s): s is string => !!s)
            .sort()
            .at(-1)!
          const quiet = now === null ? null : now - Date.parse(last)
          const note = runNote(run)
          const warning =
            !!run.alert ||
            run.status === 'waiting_for_user' ||
            run.status === 'waiting_for_permission'
          return (
            <div key={i} className="job-actor">
              <div className="job-now-line">
                <strong>{phase}</strong>
                <span>{name(run.agentType)}</span>
                <small title={clock(last)}>
                  最近活动{' '}
                  {quiet === null ? clock(last) : quiet < 3000 ? '刚刚' : duration(quiet) + '前'}
                </small>
              </div>
              <div
                className={warning || entry?.kind === 'warning' ? 'job-attention' : undefined}
                role="status"
              >
                {note ??
                  entry?.text ??
                  (run.lastOutputAt
                    ? '已收到工具输出，等待进度摘要。'
                    : '工具已启动，等待首次输出。')}
              </div>
              {note && entry && <small>上一条动态 · {entry.text}</small>}
              {!note && progress && progress !== entry && <small>AI 进度 · {progress.text}</small>}
              {!note && quiet !== null && quiet >= 60000 && (
                <div className="job-attention">
                  暂无新输出，主机仍显示运行中。长时间无变化时请检查主机上的工具或网络。
                </div>
              )}
            </div>
          )
        })}
      </div>
    )
  }
  if (job.status !== 'running') return line()
  return job.parts.map(
    (part, index) => (part.status === 'running' || part.status === 'queued') && line(index),
  )
}

export function Activity({
  job,
  snapshot,
  offline,
  name,
}: {
  job: WebJob
  snapshot: Snapshot | undefined
  offline: boolean
  name: (agent: string) => string
}) {
  const live = executing(job)
  const [tick, setTick] = useState(() => Date.now())
  useEffect(() => {
    if (!live) return
    const timer = window.setInterval(() => setTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [live])
  const drift = snapshot ? Math.max(0, tick - snapshot.received) : 0
  const now = snapshot ? Date.parse(snapshot.observedAt) + drift : tick
  const stale = offline || (live && drift > 12000)
  const runs = snapshot?.runs ?? []
  const events = recentEvents(job, runs, name)
  const failures = job.parts.flatMap((part, index) => {
    if (part.status !== 'failed' || !part.message) return []
    const report = part.tests?.at(-1)
    const failure = runs.filter((r) => r.index === index).at(-1)?.alert
    return [
      <div key={index} className="job-attention">
        <strong>
          {job.mode === 'team' ? part.title + ' · ' : ''}
          {part.message}
        </strong>
        {failure && <div>{failure}</div>}
        {!!report && report.outcome !== 'skipped' && (
          <div>
            本轮记录了 {report.commands.length} 条测试命令，{report.uncovered.length}{' '}
            项未覆盖。请查看下方测试报告。
          </div>
        )}
      </div>,
    ]
  })
  if (!live && !events.length && !stale && !failures.length) return null
  return (
    <section
      className={'job-activity' + (live ? ' is-live' : '')}
      data-action="jobActivity"
      aria-label="任务动态"
    >
      {live && (
        <>
          <div className="job-row">
            <strong className="job-live-label" data-stale={stale}>
              {stale ? '上次同步状态' : '当前进度'}
            </strong>
            {!stale && <span>已用时 {duration(now - Date.parse(job.createdAt))}</span>}
          </div>
          <CurrentActivity job={job} runs={runs} now={stale ? null : now} name={name} />
        </>
      )}
      {stale && (
        <p role="alert" className="job-attention">
          进度同步失败，{snapshot ? '上次同步于 ' + clock(snapshot.observedAt) + '，' : ''}
          {live ? '正在重试。' : '请刷新任务。'}
        </p>
      )}
      {failures}
      {!!events.length && (
        <details>
          <summary>
            {live ? '最近动态' : '执行记录'} · {events.length} 条
          </summary>
          <ol aria-label="最近动态">
            {events.map(({ actor, at, kind, text }, index) => (
              <li key={index} data-kind={kind}>
                <time dateTime={at}>{clock(at)}</time>
                <div>
                  <small>{actor}</small>
                  <div>{text}</div>
                </div>
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  )
}
