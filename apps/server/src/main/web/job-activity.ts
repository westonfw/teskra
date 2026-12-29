import type {
  AgentRun,
  WebJob,
  WebJobActivity,
  WebJobActivityRun,
  WebJobActivityEntry,
} from '@teskra/contracts'
import type { RuntimeServices } from '@teskra/runtime/runtime/compose'
import type { TeskraRuntime } from '@teskra/runtime/runtime/facade'
import { unwrap } from './common'
import type { JobPayload } from './job-delivery'
import { activityEvent } from './job-activity-event'

function failureNote(run: AgentRun): string | undefined {
  switch (run.failureClassification?.kind) {
    case 'rate-limited':
      return '工具暂时受限，请核对额度和重试时间。'
    case 'authentication-required':
    case 'authentication-expired':
      return '工具未能通过认证，请检查执行主机上的 CLI 配置。'
    case 'network':
      return '连接模型服务失败，请检查执行主机的网络。'
    case 'permission':
      return '工具权限不足，请在执行主机核对。'
    case 'process-crash':
      return '工具进程意外退出。'
    default:
      return run.exitCode === undefined ? undefined : '工具退出码 ' + String(run.exitCode)
  }
}

function recentEntries(services: RuntimeServices, runId: string): WebJobActivityEntry[] {
  const entries: WebJobActivityEntry[] = []
  for (const event of unwrap(services.repositories.agentEvents.recentActivity(runId))) {
    if (event.runId !== runId) continue
    const entry = activityEvent(event)
    if (!entry) continue
    const last = entries.at(-1)
    if (last && last.kind === entry.kind && last.text === entry.text) last.at = entry.at
    else entries.push(entry)
  }
  return entries.slice(-12)
}

// Only the trusted job row supplies the tasks. The browser cannot name an
// agent run or ask for arbitrary output, decisions, profiles or event types.
export function jobActivity(
  runtime: TeskraRuntime,
  services: RuntimeServices,
  job: WebJob,
  payload: JobPayload,
): WebJobActivity {
  const { workspaceId } = job
  const active = ['planning', 'running', 'integrating'].includes(job.status)
  const decisions = active ? unwrap(runtime.decision.list({ workspaceId, status: 'open' })) : []
  const runs: WebJobActivityRun[] = []
  function collect(taskId: string | undefined, group: 'planning' | 'integrating' | number) {
    if (!taskId) return
    const candidates = unwrap(runtime.agent.list({ workspaceId, taskId }))
      .filter(
        (run) =>
          run.workspaceId === workspaceId &&
          run.taskId === taskId &&
          run.mode === 'exec' &&
          (active || run.createdAt <= job.updatedAt),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    // The inbox may later dispatch another workflow against the same Task.
    // Only show this workflow's reviewers and the original development tree.
    const part = typeof group === 'number' ? job.parts[group] : undefined
    const tree =
      typeof group === 'number'
        ? (payload.parts[group]?.worktreeId ??
          candidates.find((r) => r.role === 'implementer' && r.agentType === part?.worker)
            ?.worktreeId)
        : undefined
    const reviewers = new Set<string>()
    if (part?.runId && candidates.some((run) => run.role === 'reviewer')) {
      const repo = services.repositories.reviews
      for (const panel of unwrap(repo.listPanelsByTask(taskId))) {
        if (panel.workflowRunId !== part.runId || panel.taskId !== taskId) continue
        for (const member of unwrap(repo.listMembers(panel.id))) reviewers.add(member.runId)
      }
    }
    for (const run of candidates) {
      let phase: WebJobActivityRun['phase']
      if (group === 'planning') {
        if (run.agentType !== (job.leader ?? job.workers[0]) || run.role !== 'implementer') continue
        phase = group
      } else if (group === 'integrating') {
        if (
          run.agentType !== job.leader ||
          run.role !== 'tester' ||
          (payload.integrationRunId && run.id !== payload.integrationRunId)
        )
          continue
        phase = group
      } else if (run.role === 'reviewer') {
        if (!reviewers.has(run.id) || !job.reviewers.includes(run.agentType)) continue
        phase = 'review'
      } else {
        if (
          run.agentType !== part?.worker ||
          (run.role !== 'implementer' && run.role !== 'fixer') ||
          (tree && run.worktreeId !== tree)
        )
          continue
        phase = run.role === 'fixer' ? 'fix' : 'implement'
      }
      const { agentType, status, createdAt, startedAt, finishedAt, lastOutputAt, queuedReason } =
        run
      const pending = decisions.find(
        (d) => d.runId === run.id && (d.kind === 'agent_blocker' || d.kind === 'stalled_run'),
      )
      const alert =
        status === 'failed'
          ? failureNote(run)
          : finishedAt
            ? undefined
            : pending?.kind === 'agent_blocker'
              ? '工具报告了阻塞或问题，请核对执行主机上的任务记录。'
              : pending?.kind === 'stalled_run'
                ? '主机检测到长时间没有活动，请核对工具进程。'
                : undefined
      runs.push({
        phase,
        agentType,
        status,
        createdAt,
        ...(typeof group === 'number' && { index: group }),
        ...(queuedReason && { queuedReason }),
        ...(startedAt && { startedAt }),
        ...(finishedAt && { finishedAt }),
        ...(lastOutputAt && { lastOutputAt }),
        ...(alert && { alert }),
        entries: recentEntries(services, run.id),
      })
      if (typeof group !== 'number') break
    }
  }
  collect(payload.planningTaskId, 'planning')
  payload.parts.forEach((part, index) => collect(part.taskId, index))
  collect(payload.integrationTaskId, 'integrating')
  return { job, observedAt: new Date().toISOString(), runs }
}
