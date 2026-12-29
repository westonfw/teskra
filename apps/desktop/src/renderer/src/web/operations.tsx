import { LoadingOutlined, ReloadOutlined, RightOutlined } from '@ant-design/icons'
import { Drawer } from 'antd'
import type { DoctorOutcome, RecoveryIssueKind, WebAuditRisk, WebSnapshot } from '@teskra/contracts'
import { useEffect, useState } from 'react'
import { describe } from './agent-checks'
import { call, errorMessage, type ResponseOf } from './client'
import { refresh, useDesk } from './store'
import './operations.css'

type Props = {
  host: WebSnapshot
  workspaceId: string
  onClose: () => void
  onSelect: (workspaceId: string, sessionId: string) => void
}

const outcomes: Record<DoctorOutcome, string> = { pass: '正常', issue: '异常', skipped: '未检查' }
const recoveryLabels: Record<RecoveryIssueKind, string> = {
  interrupted_run: '执行中断',
  broken_worktree: '工作树失效',
  dirty_worktree: '工作树有未提交修改',
  conflict: '存在合并冲突',
  stale_process: '进程状态异常',
}
const riskLabels: Record<WebAuditRisk, string> = {
  READ_ONLY: '只读',
  WORKSPACE_WRITE: '项目写入',
  NETWORK_WRITE: '网络写入',
  SYSTEM_WRITE: '系统写入',
  DESTRUCTIVE: '破坏性操作',
  UNKNOWN: '未分类',
}
const statusLabels = {
  idle: '排队中',
  working: '执行中',
  paused: '已暂停',
  uncertain: '结果待核对',
}

function Inbox({ host, onSelect }: Pick<Props, 'host' | 'onSelect'>) {
  const approvals = new Map(host.pendingApprovals?.map((item) => [item.sessionId, item]))
  const projects = new Map(host.workspaces.map((project) => [project.id, project.name]))
  const agents = new Map(host.agentChecks.map((agent) => [agent.agentType, agent.name]))
  const pending: WebSnapshot['sessions'] = []
  const interrupted: WebSnapshot['sessions'] = []
  const running: WebSnapshot['sessions'] = []
  for (const session of host.sessions) {
    if (!projects.has(session.workspaceId) || session.merged) continue
    if (approvals.has(session.id)) pending.push(session)
    else if (session.status === 'uncertain' || session.status === 'paused')
      interrupted.push(session)
    else if (session.status === 'working' || session.queued) running.push(session)
  }
  const groups = [
    { title: '待审批', sessions: pending },
    { title: '待核对或恢复', sessions: interrupted },
    { title: '正在执行或排队', sessions: running },
  ]
  return (
    <>
      <p>
        汇总此设备可见的全部项目。
        {host.role === 'read'
          ? '当前仅可查看，请使用控制设备审批或恢复。'
          : '打开会话后可核对请求、审批或恢复执行。'}
      </p>
      {groups.every((group) => !group.sessions.length) && (
        <p role="status" className="ops-empty">
          当前没有待处理或运行中的会话
        </p>
      )}
      {groups.map(
        ({ title, sessions }) =>
          !!sessions.length && (
            <section key={title}>
              <h3>
                {title} · {sessions.length}
              </h3>
              {sessions.map((session) => {
                const approval = approvals.get(session.id)
                const label = approval ? '等待审批' : statusLabels[session.status]
                return (
                  <button
                    key={session.id}
                    className="ops-session"
                    data-action="operationOpen"
                    onClick={() => onSelect(session.workspaceId, session.id)}
                  >
                    <span>
                      <strong>{session.title}</strong>
                      <small>
                        {projects.get(session.workspaceId)} ·{' '}
                        {agents.get(session.agentType) ?? session.agentType}
                      </small>
                      <small
                        className={approval || session.status === 'uncertain' ? 'ops-warning' : ''}
                      >
                        {label}
                        {approval?.expiresAt &&
                          ' · ' +
                            new Date(approval.expiresAt).toLocaleTimeString('zh-CN') +
                            ' 到期'}
                        {!!session.queued && ' · 排队 ' + session.queued + ' 条'}
                      </small>
                    </span>
                    <RightOutlined />
                  </button>
                )
              })}
            </section>
          ),
      )}
    </>
  )
}

type Report = ResponseOf<'operations'>

function ProjectReport({
  project,
  folder,
}: {
  project: NonNullable<Report['project']>
  folder: boolean
}) {
  const issues = (Object.keys(recoveryLabels) as RecoveryIssueKind[]).filter(
    (kind) => project.recovery?.[kind],
  )
  return (
    <section>
      <h3>项目恢复检查</h3>
      {folder ? (
        <p>普通文件夹无需检查 Git 工作树。</p>
      ) : !project.recovery ? (
        <p className="ops-warning">恢复检查未完成，请在主机核对仓库。</p>
      ) : issues.length ? (
        <>
          {issues.map((kind) => (
            <div className="ops-row" key={kind}>
              <span>{recoveryLabels[kind]}</span>
              <strong className="ops-warning">{project.recovery?.[kind]}</strong>
            </div>
          ))}
          <p>请在项目的工作树列表或执行主机核对，保留需要的修改。</p>
        </>
      ) : (
        <p>未发现需要恢复的运行或工作树异常。</p>
      )}
      <details>
        <summary>近期命令审计{project.audit && ' · ' + project.audit.length + ' 条'}</summary>
        <p>仅显示执行后识别到的最近 32 条记录，可能不涵盖全部命令。</p>
        {!project.audit ? (
          <p>暂时无法读取审计记录。</p>
        ) : !project.audit.length ? (
          <p>暂无记录。</p>
        ) : (
          project.audit.map(({ risk, detectedAt }, i) => (
            <div key={i} className="ops-row">
              <span className={risk === 'DESTRUCTIVE' ? 'ops-warning' : ''}>
                {riskLabels[risk]}
              </span>
              <time dateTime={detectedAt}>{new Date(detectedAt).toLocaleString('zh-CN')}</time>
            </div>
          ))
        )}
      </details>
    </section>
  )
}

function Diagnostics({ project }: { project: WebSnapshot['workspaces'][number] | undefined }) {
  const [report, setReport] = useState<Report>()
  const [error, setError] = useState('')
  const workspaceId = project?.id
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void call('operations', workspaceId ? { workspaceId } : {}, { signal }).then(
      (data) => {
        if (!signal.aborted) setReport(data)
      },
      (reason) => {
        if (!signal.aborted) setError(errorMessage(reason))
      },
    )
    return () => controller.abort()
  }, [workspaceId])
  if (error)
    return (
      <p className="error" role="alert">
        {error}
      </p>
    )
  if (!report)
    return (
      <p role="status">
        <LoadingOutlined /> 正在检查主机和项目…
      </p>
    )
  const { host } = report
  return (
    <>
      <section>
        <h3>执行主机</h3>
        <div className="ops-row">
          <span>Teskra</span>
          <strong>{host.appVersion ?? '版本未知'}</strong>
        </div>
        <div className="ops-row">
          <span>Node.js</span>
          <strong>{host.nodeVersion ?? '版本未知'}</strong>
        </div>
        <div className="ops-row">
          <span>Git</span>
          <strong data-check={host.git}>{host.gitVersion ?? outcomes[host.git]}</strong>
        </div>
        <div className="ops-row">
          <span>数据库</span>
          <strong data-check={host.database}>{outcomes[host.database]}</strong>
        </div>
        <div className="ops-row">
          <span>数据目录</span>
          <strong data-check={host.dataDirectory}>{outcomes[host.dataDirectory]}</strong>
        </div>
        <p>主机检查时间 {new Date(host.checkedAt).toLocaleString('zh-CN')}，结果缓存 15 秒。</p>
      </section>
      {report.project && report.project.workspaceId === workspaceId && (
        <ProjectReport project={report.project} folder={project?.kind === 'folder'} />
      )}
    </>
  )
}

export default function Operations({ host, workspaceId, onClose, onSelect }: Props) {
  const issue = useDesk((state) => state.issue)
  const [diagnostics, setDiagnostics] = useState(false)
  const [revision, setRevision] = useState(0)
  const [selected, setSelected] = useState(workspaceId)
  const project = host.workspaces.find((item) => item.id === selected) ?? host.workspaces[0]
  return (
    <Drawer
      open
      title="待办与诊断"
      size="min(560px, 100vw)"
      onClose={onClose}
      extra={
        <button
          data-action="operationRefresh"
          onClick={() => {
            refresh()
            setRevision((n) => n + 1)
          }}
        >
          <ReloadOutlined /> 刷新
        </button>
      }
    >
      <div className="ops-panel">
        <div className="ops-tabs" role="group" aria-label="查看内容">
          <button
            data-action="operationPending"
            aria-pressed={!diagnostics}
            onClick={() => setDiagnostics(false)}
          >
            会话待办
          </button>
          <button
            data-action="operationDiagnostics"
            aria-pressed={diagnostics}
            onClick={() => setDiagnostics(true)}
          >
            主机诊断
          </button>
        </div>
        {issue && (
          <p role="alert" className="ops-warning">
            连接异常，显示的状态可能已过期。
          </p>
        )}
        {diagnostics ? (
          <>
            {!!project && (
              <label>
                检查项目
                <select
                  data-action="operationProject"
                  value={project.id}
                  onChange={(e) => setSelected(e.target.value)}
                >
                  {host.workspaces.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <Diagnostics key={JSON.stringify([project?.id, revision])} project={project} />
            <section>
              <h3>命令行工具</h3>
              <p>显示最近的工具检测结果。要重新检测，请打开「管理 AI 工具」。</p>
              {host.agentChecks.map((check) => (
                <div className="ops-row" key={check.agentType}>
                  <strong>
                    {check.name} CLI {check.version}
                  </strong>
                  <span>
                    {describe(check)}
                    {check.headless && '，可用于任务'}
                  </span>
                </div>
              ))}
            </section>
          </>
        ) : (
          <Inbox host={host} onSelect={onSelect} />
        )}
      </div>
    </Drawer>
  )
}
