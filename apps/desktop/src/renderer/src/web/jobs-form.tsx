import {
  DeleteOutlined,
  PartitionOutlined,
  PlayCircleOutlined,
  PlusOutlined,
} from '@ant-design/icons'
import type { WebAgentCheck, WebJob, WebJobPart, WebJobSpec, WebSnapshot } from '@teskra/contracts'
import { useState } from 'react'

const criteria = (text: string) =>
  text
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)

function criteriaError(text: string) {
  const lines = criteria(text)
  if (lines.length > 12) return '最多 12 条验收标准。'
  if (lines.some((line) => line.length > 500)) return '每条验收标准不能超过 500 字。'
  return ''
}

function CriteriaField({ value, change }: { value: string; change: (value: string) => void }) {
  const error = criteriaError(value)
  return (
    <label className="job-field">
      <span>
        验收标准 <small>每行一条 · 最多 12 条</small>
      </span>
      <textarea
        required
        data-action="jobCriteria"
        aria-label="验收标准"
        aria-invalid={!!error}
        rows={3}
        value={value}
        placeholder={'连续失败 5 次后限制登录\n新增测试覆盖超时后重新登录'}
        onChange={(e) => change(e.target.value)}
      />
      {error && (
        <small className="error" role="alert">
          {error}
        </small>
      )}
    </label>
  )
}

function ToolSelect({
  list,
  label,
  value,
  change,
}: {
  list: WebAgentCheck[]
  label: '负责人' | '执行者'
  value: string
  change: (agent: string) => void
}) {
  return (
    <label className="job-field">
      {label}
      <select
        required
        data-action={label === '负责人' ? 'jobLeader' : 'jobWorker'}
        value={value}
        onChange={(e) => change(e.target.value)}
      >
        {!list.some((a) => a.agentType === value) && (
          <option value={value} disabled>
            工具不可用，请重新选择
          </option>
        )}
        {list.map((a) => (
          <option key={a.agentType} value={a.agentType}>
            {a.name}
          </option>
        ))}
      </select>
    </label>
  )
}

function MultiTools({
  list,
  label,
  selected,
  change,
}: {
  list: WebAgentCheck[]
  label: '开发者' | '评审者'
  selected: string[]
  change: (value: string[]) => void
}) {
  return (
    <fieldset className="job-options">
      <legend>
        {label} <small>可多选</small>
      </legend>
      <div>
        {list.map(({ agentType, name }) => {
          const picked = selected.includes(agentType)
          return (
            <label key={agentType}>
              <input
                type="checkbox"
                value={agentType}
                data-action={label === '开发者' ? 'jobWorker' : 'jobReviewer'}
                checked={picked}
                disabled={!picked && selected.length >= 4}
                onChange={() =>
                  change(
                    picked ? selected.filter((a) => a !== agentType) : [...selected, agentType],
                  )
                }
              />
              {name}
            </label>
          )
        })}
      </div>
      {!selected.length && <small className="error">至少选择一位{label}</small>}
    </fieldset>
  )
}

export function CreateJob({
  host,
  mode,
  disabled,
  busy,
  create,
}: {
  host: WebSnapshot
  mode: WebJobSpec['mode']
  disabled: boolean
  busy: boolean
  create: (request: WebJobSpec) => void
}) {
  const team = mode === 'team'
  const tools = host.agentChecks.filter((a) => a.headless)
  const ids = tools.map((a) => a.agentType)
  const primary =
    host.defaultAgent && ids.includes(host.defaultAgent) ? host.defaultAgent : (ids[0] ?? '')
  const [goal, setGoal] = useState('')
  const [checks, setChecks] = useState('')
  const [test, setTest] = useState('npm test')
  const [rounds, setRounds] = useState(2)
  const [lead, setLead] = useState<string>()
  const [developers, setDevelopers] = useState<string[]>()
  const [review, setReview] = useState<string[]>()
  const leader = lead ?? primary
  const workers = developers ?? (team ? ids.slice(0, 4) : [primary])
  const reviewers = review ?? [ids.find((id) => id !== (team ? primary : workers[0])) ?? primary]
  const selected = [...workers, ...reviewers, ...(team ? [leader] : [])]
  const stale = selected.some((a) => !ids.includes(a))
  const valid =
    !disabled &&
    !stale &&
    !!workers.length &&
    !!reviewers.length &&
    !!goal.trim() &&
    !!test.trim() &&
    !!criteria(checks).length &&
    !criteriaError(checks)
  return (
    <form
      className="job-card"
      onSubmit={(event) => {
        event.preventDefault()
        if (valid)
          create({
            mode,
            goal: goal.trim(),
            criteria: criteria(checks),
            workers,
            reviewers,
            ...(team && { leader }),
            testCommand: test.trim(),
            maxRounds: rounds,
          })
      }}
    >
      <fieldset className="job-fields" disabled={disabled}>
        <label className="job-field">
          开发目标
          <textarea
            data-action="jobGoal"
            value={goal}
            rows={3}
            required
            maxLength={4000}
            onChange={(e) => setGoal(e.target.value)}
            placeholder={
              team
                ? '例如，改造登录流程，分别完成验证码接口和前端表单'
                : '例如，为登录接口增加失败次数限制，并补充单元测试'
            }
          />
        </label>
        <CriteriaField value={checks} change={setChecks} />
        {tools.length ? (
          <>
            <div className="job-columns">
              {team ? (
                <ToolSelect list={tools} label="负责人" value={leader} change={setLead} />
              ) : (
                <ToolSelect
                  list={tools}
                  label="执行者"
                  value={workers[0] ?? ''}
                  change={(a) => setDevelopers([a])}
                />
              )}
              <MultiTools list={tools} label="评审者" selected={reviewers} change={setReview} />
            </div>
            {team && (
              <MultiTools list={tools} label="开发者" selected={workers} change={setDevelopers} />
            )}
            {stale && (
              <div className="job-warn">
                所选工具已不可用。
                <button
                  type="button"
                  onClick={() => {
                    setLead(undefined)
                    setDevelopers(undefined)
                    setReview(undefined)
                  }}
                >
                  重新匹配工具
                </button>
              </div>
            )}
          </>
        ) : (
          <p className="job-warn">
            没有可执行任务的 CLI。请在「AI 工具设置」检查主机安装情况并重新检测。
          </p>
        )}
        <div className="job-columns">
          <label className="job-field">
            测试命令
            <input
              className="job-command"
              data-action="jobTest"
              aria-label="测试命令"
              aria-describedby="job-test-format"
              value={test}
              spellCheck={false}
              required
              maxLength={1024}
              onChange={(e) => setTest(e.target.value)}
            />
            <small id="job-test-format">只执行单条命令，不支持管道或 &amp;&amp;。</small>
          </label>
          <label className="job-field">
            执行轮数上限
            <select
              data-action="jobRounds"
              value={rounds}
              onChange={(e) => setRounds(Number(e.target.value))}
            >
              <option value={1}>1 轮 · 不返工</option>
              <option value={2}>2 轮 · 最多返工 1 次</option>
              <option value={3}>3 轮 · 最多返工 2 次</option>
            </select>
          </label>
        </div>
        <div className="job-cta">
          <small>
            {team
              ? '负责人将调用模型拆分目标。确认分工后，主机才会运行测试命令。'
              : '点击「开始执行」即确认验收标准，允许开发者在独立工作树中自动编辑文件并运行测试命令。'}
            可能消耗模型额度。
          </small>
          <button type="submit" className="primary" data-action="jobCreate" disabled={!valid}>
            {team ? <PartitionOutlined /> : <PlayCircleOutlined />}
            {busy ? '正在提交…' : team ? '生成分工' : '开始执行'}
          </button>
        </div>
      </fieldset>
    </form>
  )
}

type Draft = Omit<WebJobPart, 'criteria'> & { criteria: string }

export function TeamPlan({
  job,
  tools,
  disabled,
  start,
}: {
  job: WebJob
  tools: WebAgentCheck[]
  disabled: boolean
  start: (parts: WebJobPart[]) => void
}) {
  const fresh = (n: number): Draft => ({
    title: '',
    instruction: '',
    criteria: '',
    worker: job.workers[n % job.workers.length] ?? '',
  })
  const [drafts, setDrafts] = useState<Draft[]>(() =>
    job.parts.length
      ? job.parts.map(({ title, instruction, worker, criteria }) => ({
          title,
          instruction,
          worker,
          criteria: criteria.join('\n'),
        }))
      : [fresh(0)],
  )
  const workers = tools.filter((a) => a.headless && job.workers.includes(a.agentType))
  const ready = (id: string) => workers.some((a) => a.agentType === id)
  const unavailable = job.reviewers.some(
    (id) => !tools.some((a) => a.agentType === id && a.headless),
  )
  const valid =
    !disabled &&
    !unavailable &&
    drafts.every(
      (p) =>
        ready(p.worker) &&
        !!p.title.trim() &&
        !!p.instruction.trim() &&
        !!criteria(p.criteria).length &&
        !criteriaError(p.criteria),
    )
  function edit(index: number, item: Partial<Draft>) {
    setDrafts(drafts.map((d, i) => (i === index ? { ...d, ...item } : d)))
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        if (valid)
          start(
            drafts.map((p) => ({
              ...p,
              title: p.title.trim(),
              instruction: p.instruction.trim(),
              criteria: criteria(p.criteria),
            })),
          )
      }}
    >
      <fieldset className="job-fields" disabled={disabled}>
        <div>
          <h3>确认分工</h3>
          <p className="job-note">
            各子任务从原项目独立开发，分别评审和合并。请拆分为互不依赖的工作，避免同时修改相同文件。
          </p>
        </div>
        {drafts.map((part, index) => (
          <section className="job-card job-fields" key={index}>
            <div className="job-row">
              <strong>子任务 {index + 1}</strong>
              <button
                type="button"
                aria-label={'移除子任务 ' + String(index + 1)}
                disabled={drafts.length === 1}
                onClick={() => setDrafts(drafts.filter((_, i) => i !== index))}
              >
                <DeleteOutlined />
                移除
              </button>
            </div>
            <div className="job-columns">
              <label className="job-field">
                子任务标题
                <input
                  data-action="jobPartTitle"
                  value={part.title}
                  required
                  maxLength={160}
                  onChange={(e) => edit(index, { title: e.target.value })}
                />
              </label>
              <ToolSelect
                list={workers}
                value={part.worker}
                label="执行者"
                change={(worker) => edit(index, { worker })}
              />
            </div>
            <label className="job-field">
              工作说明
              <textarea
                data-action="jobPartInstruction"
                value={part.instruction}
                rows={2}
                required
                maxLength={4000}
                onChange={(e) => edit(index, { instruction: e.target.value })}
              />
            </label>
            <CriteriaField
              value={part.criteria}
              change={(value) => edit(index, { criteria: value })}
            />
          </section>
        ))}
        <button
          type="button"
          data-action="jobAddPart"
          disabled={drafts.length >= 4}
          onClick={() => setDrafts([...drafts, fresh(drafts.length)])}
        >
          <PlusOutlined />
          添加子任务（{drafts.length}/4）
        </button>
        {unavailable && <p className="job-warn">评审者不可用，请先检查 AI 工具设置。</p>}
        <div className="job-cta">
          <small>
            确认后，允许每个子任务在独立工作树中自动编辑文件，并在主机运行{' '}
            <code>{job.testCommand}</code>
            。可能消耗模型额度。
          </small>
          <button type="submit" className="primary" data-action="jobStart" disabled={!valid}>
            <PlayCircleOutlined />
            确认并执行
          </button>
        </div>
      </fieldset>
    </form>
  )
}
