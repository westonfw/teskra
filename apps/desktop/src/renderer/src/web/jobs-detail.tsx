import { BranchesOutlined, DiffOutlined, StopOutlined } from '@ant-design/icons'
import type {
  WebJob,
  WebJobStep,
  WebJobItem,
  WebJobDetail,
  WebJobTest,
  WebSnapshot,
} from '@teskra/contracts'
import { useState } from 'react'
import { call, errorMessage } from './client'
import { ConfirmPlan, JobTesting } from './jobs-form'
import { Activity, stepNames, useJobActivity } from './jobs-activity'

const labels = {
  planning: '规划中',
  planned: '待确认计划',
  integrating: '集成检查中',
  needs_confirmation: '待人工确认',
  unverified: '证据不足',
  confirmed: '已人工确认',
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
            {stepNames[item.nodeId] ?? item.nodeId}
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

function TestReport({ test, integration = false }: { test: WebJobTest; integration?: boolean }) {
  return (
    <section className="job-report" aria-label={integration ? '集成检查' : '测试记录'}>
      <div className="job-row">
        <strong>{integration ? '负责人集成检查' : '第 ' + String(test.round) + ' 轮测试'}</strong>
        <JobStatus state={test.outcome} />
      </div>
      {test.summary && <p>{test.summary}</p>}
      {test.commands.map(({ command, exitCode, detail }, i) => (
        <div className="job-command-result" key={i}>
          <div className="job-row">
            <code>{command}</code>
            <small className={exitCode === 0 ? undefined : 'error'}>退出码 {exitCode}</small>
          </div>
          {detail && <p>{detail}</p>}
        </div>
      ))}
      {!!test.uncovered.length && (
        <div className="job-warn">
          <div>
            <strong>未覆盖范围</strong>
            <ul>
              {test.uncovered.map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </section>
  )
}

function ConfirmTests({ job, index, disabled, change }: JobProps & { index: number }) {
  const { workspaceId, id, version } = job
  const target = job.parts[index]?.title ?? '团队集成检查'
  function confirm() {
    if (
      disabled ||
      !window.confirm(
        '「' +
          target +
          '」的自动测试证据不足。请先人工核对结果和未覆盖范围。确认接受剩余风险并继续验收吗？本次确认不会合并代码。',
      )
    )
      return
    change(() => call('jobConfirmTests', { workspaceId, id, version, index, confirm: true }))
  }
  return (
    <div className="job-cta">
      <small>测试证据不足，请先人工验证。确认后仍需单独预检和合并。</small>
      <button data-action="jobConfirmTests" disabled={disabled} onClick={confirm}>
        确认已人工验证
      </button>
    </div>
  )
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
        (job.parts.length > 1 ? '先将子任务分支快进至预览的集成提交，再将 ' : '将 ') +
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
          {control &&
            job.status === 'needs_confirmation' &&
            job.parts[index]?.status === 'needs_confirmation' && (
              <ConfirmTests {...{ job, index, disabled, change }} />
            )}
          {control && job.status === 'passed' && detail.token && (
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

export function JobDetails({
  job: base,
  host,
  disabled,
  change,
  reload,
}: JobProps & { host: WebSnapshot; reload: number }) {
  const { snapshot, offline } = useJobActivity(base, reload)
  const job = snapshot?.job ?? base
  const control = host.role === 'control'
  const team = job.mode === 'team'
  const edit = job.status === 'planned' && control
  const cancel =
    control &&
    ['planning', 'planned', 'running', 'integrating', 'needs_confirmation'].includes(job.status)
  const name = (id: string) => host.agentChecks.find((a) => a.agentType === id)?.name ?? id
  const { workspaceId, id, version } = job
  const criteria = !job.criteria.length && !team ? (job.parts[0]?.criteria ?? []) : job.criteria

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
        {part.tests?.map((test) => (
          <TestReport key={test.round} test={test} />
        ))}
        {part.status !== 'failed' && part.message && part.message !== job.message && (
          <p className="job-warn">{part.message}</p>
        )}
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
        <Activity job={job} snapshot={snapshot} offline={offline} name={name} />
        {!!criteria.length && (
          <div className="job-note">
            <strong>验收标准</strong>
            <ul>
              {criteria.map((criterion, i) => (
                <li key={i}>{criterion}</li>
              ))}
            </ul>
          </div>
        )}
        <div className="job-parameters">
          <span>
            {job.leader
              ? '负责人 ' + name(job.leader)
              : '执行者 ' + job.workers.map(name).join('、')}
          </span>
          <span>评审者 {job.reviewers.map(name).join('、')}</span>
          <span>最多 {job.maxRounds} 轮</span>
          <JobTesting job={job} />
        </div>
        {job.message && <p className="job-warn">{job.message}</p>}
        {job.status === 'planning' && (
          <p className="job-note" role="status">
            {team
              ? '负责人正在拆分目标，完成后可在此编辑并确认分工。'
              : '执行者正在制定验收标准，完成后自动开始开发。'}
          </p>
        )}
        {control && team && job.status === 'running' && (
          <p className="job-note">
            {job.testStrategy === 'auto' && job.parts.length > 1
              ? '子任务通过后，负责人将检查各分支集成后的结果。'
              : '全部子任务通过后，可逐一预检并合并。'}
          </p>
        )}
        {job.status === 'integrating' && (
          <p className="job-note" role="status">
            {job.testStrategy === 'auto'
              ? '负责人正在检查各分支集成后的结果。'
              : '正在检查分支冲突并准备集成提交。'}
          </p>
        )}
        {control &&
          job.status === 'needs_confirmation' &&
          job.parts.some((p) => p.status === 'needs_confirmation') && (
            <p className="job-warn">请先人工核对测试结果，再打开「查看变更与预检」确认。</p>
          )}
        {control && job.status === 'passed' && (
          <p className="job-note">
            {job.parts.length > 1
              ? '请按列表顺序逐项确认合并。每次合并只交付当前预览的提交。'
              : '请查看代码变更，通过预检后再确认合并。'}
          </p>
        )}
      </section>
      {job.integration && (
        <section className="job-card job-fields">
          <TestReport test={job.integration} integration />
          {control &&
            job.status === 'needs_confirmation' &&
            job.integration.outcome === 'unverified' && (
              <ConfirmTests {...{ job, disabled, change }} index={4} />
            )}
        </section>
      )}
      {edit ? (
        <ConfirmPlan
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
