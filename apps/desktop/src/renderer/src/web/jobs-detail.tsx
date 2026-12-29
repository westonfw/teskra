import { BranchesOutlined, DiffOutlined, StopOutlined } from '@ant-design/icons'
import type { WebJob, WebJobStep, WebJobItem, WebJobDetail, WebSnapshot } from '@teskra/contracts'
import { useState } from 'react'
import { call, errorMessage } from './client'
import { TeamPlan } from './jobs-form'

const labels = {
  planning: '生成分工中',
  planned: '待确认分工',
  running: '执行中',
  passed: '已通过',
  failed: '未通过',
  cancelled: '已取消',
  merged: '已合并',
  conflict: '合并冲突',
  queued: '排队中',
  pending: '等待中',
  skipped: '已跳过',
  completed: '已完成',
  pass: '通过',
  fail: '未通过',
  unknown: '待核对',
}
const steps: Record<string, string> = {
  implement: '开发',
  fix: '返工',
  'test-implement': '测试',
  'test-fix': '测试',
  'review-implement': '评审',
  'review-fix': '评审',
  'gate-implement': '验收',
  'gate-fix': '验收',
}

export function JobStatus({ state }: { state: keyof typeof labels }) {
  return (
    <span className="job-status" data-status={state}>
      {labels[state]}
    </span>
  )
}

function Progress({ items }: { items: WebJobStep[] }) {
  return (
    <ol className="job-progress" aria-label="执行步骤">
      {items.map((item, index) => (
        <li key={index}>
          <div>
            <small>第 {item.iteration + 1} 轮</small>
            {steps[item.nodeId] ?? item.nodeId}
            <JobStatus state={item.status} />
          </div>
          {item.note && <small>{item.note}</small>}
        </li>
      ))}
    </ol>
  )
}

type JobProps = {
  job: WebJob
  disabled: boolean
  change: (action: () => Promise<WebJob>) => void
}

function Preview({
  job,
  index,
  control,
  disabled,
  change,
}: JobProps & { index: number; control: boolean }) {
  const [detail, setDetail] = useState<WebJobDetail>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const { workspaceId, id, version } = job
  async function inspect() {
    setLoading(true)
    setError('')
    setDetail(undefined)
    try {
      setDetail(await call('jobDetail', { workspaceId, id, index }))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }
  function merge() {
    if (!detail?.token || !control || disabled) return
    const token = detail.token
    if (
      !window.confirm(
        '将 ' +
          detail.branch +
          ' 合并到 ' +
          detail.baseBranch +
          '，会修改主机上的目标分支。确认继续吗？',
      )
    )
      return
    setDetail(undefined)
    change(() => call('jobMerge', { workspaceId, id, index, version, token, confirm: true }))
  }

  return (
    <div className="job-preview">
      <div className="job-row">
        <button data-action="jobDetail" disabled={loading} onClick={() => void inspect()}>
          <DiffOutlined />
          {loading ? '正在预检…' : detail ? '重新预检' : '查看变更与预检'}
        </button>
        {detail && <button onClick={() => setDetail(undefined)}>收起</button>}
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {detail && (
        <>
          {!!detail.scores.length && (
            <div>
              <strong>验收结果</strong>
              {detail.scores.map(({ description, result }, i) => (
                <div key={i} className="job-check">
                  <JobStatus state={result === 'pass' || result === 'fail' ? result : 'unknown'} />
                  <span>{description}</span>
                </div>
              ))}
            </div>
          )}
          <div>
            <strong>合并预检</strong>
            <p className="job-note">
              <code>
                {detail.branch} → {detail.baseBranch}
              </code>
            </p>
            {detail.checks.map(({ label, outcome, reason }, i) => (
              <div key={i} className="job-check">
                <JobStatus state={outcome} />
                <span>
                  {label}
                  {reason && <small> · {reason}</small>}
                </span>
              </div>
            ))}
          </div>
          <p className="job-note">
            预览会脱敏并过滤隐藏文件。合并会包含该分支的全部提交，请在主机核对完整变更。
          </p>
          {detail.diff ? (
            <div className="changes job-diff" aria-label="代码变更" tabIndex={0}>
              <pre>
                {detail.diff.split('\n').map((line, i) => (
                  <span
                    className={
                      line.startsWith('diff --git ') || line.startsWith('@@')
                        ? 'hunk'
                        : line.startsWith('+')
                          ? 'add'
                          : line.startsWith('-')
                            ? 'delete'
                            : ''
                    }
                    key={i}
                  >
                    {line + '\n'}
                  </span>
                ))}
              </pre>
            </div>
          ) : (
            <p className="job-note">暂无可预览的代码变更</p>
          )}
          {control && detail.token && (
            <div className="job-cta">
              <small>仅合并当前分支。其他分支需要重新预检。</small>
              <button
                data-action="jobMerge"
                className="primary"
                disabled={disabled}
                onClick={merge}
              >
                <BranchesOutlined />
                确认合并
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

export function JobDetails({ job, host, disabled, change }: JobProps & { host: WebSnapshot }) {
  const control = host.role === 'control'
  const team = job.mode === 'team'
  const edit = job.status === 'planned' && control
  const cancel = control && ['planning', 'planned', 'running'].includes(job.status)
  const name = (id: string) => host.agentChecks.find((a) => a.agentType === id)?.name ?? id
  const { workspaceId, id, version } = job

  function renderPart(part: WebJobItem, index: number) {
    return (
      <section className="job-card job-fields" key={index}>
        <div className="job-row">
          <strong>{team ? part.title : '执行进度'}</strong>
          <JobStatus state={part.status} />
        </div>
        <p className="job-note">
          执行者 {name(part.worker)}
          {part.rounds ? ' · 已执行 ' + String(part.rounds) + ' 轮' : ''}
          {part.branch && (
            <>
              {' '}
              · <code>{part.branch}</code>
            </>
          )}
        </p>
        {team && (
          <details className="job-note">
            <summary>工作说明与验收标准</summary>
            <p>{part.instruction}</p>
            <ul>
              {part.criteria.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          </details>
        )}
        {!!part.steps.length && <Progress items={part.steps} />}
        {part.message && part.message !== job.message && <p className="job-warn">{part.message}</p>}
        {part.branch && (
          // A merge or any other version change invalidates all previous preflights.
          <Preview key={version} {...{ job, index, control, disabled, change }} />
        )}
      </section>
    )
  }

  return (
    <>
      <section className="job-card job-fields">
        <div className="job-row">
          <JobStatus state={job.status} />
          {cancel && (
            <button
              data-action="jobCancel"
              disabled={disabled}
              onClick={() => {
                if (window.confirm('确认取消此任务及所有尚未完成的步骤吗？'))
                  change(() => call('jobCancel', { workspaceId, id, version }))
              }}
            >
              <StopOutlined />
              取消任务
            </button>
          )}
        </div>
        <h3>{job.goal}</h3>
        <div className="job-note">
          <strong>验收标准</strong>
          <ul>
            {job.criteria.map((criterion, i) => (
              <li key={i}>{criterion}</li>
            ))}
          </ul>
        </div>
        <div className="job-parameters">
          <span>
            {job.leader
              ? '负责人 ' + name(job.leader)
              : '执行者 ' + job.workers.map(name).join('、')}
          </span>
          <span>评审者 {job.reviewers.map(name).join('、')}</span>
          <span>最多 {job.maxRounds} 轮</span>
          <span>
            测试命令 <code>{job.testCommand}</code>
          </span>
        </div>
        {job.message && <p className="job-warn">{job.message}</p>}
        {team && job.status === 'planning' && (
          <p className="job-note" role="status">
            负责人正在拆分目标，完成后可在此编辑并确认分工。
          </p>
        )}
        {control && team && job.status === 'running' && (
          <p className="job-note">全部子任务通过后，可逐一预检并合并。</p>
        )}
        {control && job.status === 'passed' && (
          <p className="job-note">请查看代码变更，通过预检后再确认合并。</p>
        )}
      </section>
      {edit ? (
        <TeamPlan
          key={version}
          job={job}
          tools={host.agentChecks}
          disabled={disabled}
          start={(parts) => change(() => call('jobStart', { workspaceId, id, version, parts }))}
        />
      ) : (
        job.parts.map(renderPart)
      )}
    </>
  )
}
