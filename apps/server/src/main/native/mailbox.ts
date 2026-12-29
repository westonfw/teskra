import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  ipcIdSchema,
  IPC_TEXT_MAX,
  workerHandoffSchema,
  type MailDispatch,
} from '@teskra/contracts'
import { computeCriteriaReviewOutcome } from '@teskra/shared'
import { createMailboxRepository } from '@teskra/runtime/db/repositories/mailbox-repository'
import { toPublicError } from '@teskra/runtime/errors'
import type { AutoCommitService } from '@teskra/runtime/git/auto-commit-service'
import type { TeskraRuntime } from '@teskra/runtime/runtime/facade'
import { latestCriterionScores } from '@teskra/runtime/workflows/criteria-gate-step-executor'
import { TESKRA_AGENT_PROTOCOL } from '@teskra/runtime/prompts/prompt-template-service'

interface MailRuntime {
  readonly workflow: Pick<TeskraRuntime['workflow'], 'dispatch' | 'fullLaunchDefaults'>
  readonly review: Pick<TeskraRuntime['review'], 'startPanel' | 'listCriterionScores'>
  readonly criteria: Pick<TeskraRuntime['criteria'], 'listSets' | 'getSet'>
  readonly handoff: TeskraRuntime['handoff']
  readonly worktree: Pick<TeskraRuntime['worktree'], 'validate'>
}

// The browser can enqueue or ask the host to execute. Only this bridge can
// attach the result of an isolated workflow, review and close an attempt.
export function createMailbox(
  db: Database.Database,
  runtime: MailRuntime,
  autoCommit: Pick<AutoCommitService, 'waitForRun'>,
) {
  const repository = createMailboxRepository(db)
  repository.recover()
  let closing = false
  function execute(
    workspaceId: string,
    id: string,
    attempt: number,
    reviewers?: string[],
  ): Promise<MailDispatch> {
    // The HTTP caller must be able to reject stale or over-budget claims
    // immediately, before returning an accepted response to the device.
    if (closing) throw Error('Mailbox is shutting down.')
    return deliver(repository.claim(workspaceId, id, attempt), reviewers)
  }
  async function deliver(job: MailDispatch, reviewers?: string[]): Promise<MailDispatch> {
    const { taskId, agentType, workspaceId, id, attempt } = job
    const failed = (text: string) =>
      repository.report(workspaceId, id, attempt, { status: 'failed', text })
    const stopped = () => failed('宿主正在关闭，请核实本轮执行记录。')
    try {
      if (!reviewers) {
        const defaults = await runtime.workflow.fullLaunchDefaults({ workspaceId })
        if (closing) return stopped()
        if (!defaults.ok) return failed('无法解析评审人。')
        reviewers = defaults.data.reviewers
      }
      if (!z.array(ipcIdSchema).min(1).max(4).safeParse(reviewers).success)
        return failed('需要一至四名评审人。')
      const sets = runtime.criteria.listSets({ taskId })
      const set = sets.ok
        ? sets.data.filter((s) => s.status === 'confirmed').sort((a, b) => b.version - a.version)[0]
        : undefined
      if (!set) return failed('派发前请先确认验收标准。')
      const criteria = runtime.criteria.getSet({ setId: set.id })
      if (
        !criteria.ok ||
        !criteria.data?.criteria.length ||
        criteria.data.set.id !== set.id ||
        criteria.data.set.status !== 'confirmed' ||
        criteria.data.set.taskId !== taskId
      )
        return failed('没有可验证的验收标准。')
      const scope = criteria.data.criteria.map((c) => ({
        id: c.id,
        description: c.description,
        required: c.required,
      }))
      const prompt = [job.prompt, JSON.stringify(scope), TESKRA_AGENT_PROTOCOL].join('\n\n')
      if (prompt.length > IPC_TEXT_MAX) return failed('任务及验收标准过长，请精简后重新派发。')
      repository.verifyHost()
      const dispatch = await runtime.workflow.dispatch({
        workspaceId,
        taskId,
        agent: agentType,
        isolation: 'worktree',
        prompt,
      })
      if (!dispatch.ok) return failed('独立工作树派发失败。')
      const { agentRun, run, worktree, handoff } = dispatch.data
      repository.bind(workspaceId, id, attempt, agentRun.id, run.id)
      if (
        agentRun.status !== 'completed' ||
        run.status !== 'completed' ||
        worktree.id !== agentRun.worktreeId ||
        worktree.workspaceId !== workspaceId ||
        (handoff && handoff.runId !== agentRun.id)
      )
        return failed('执行未成功或交付记录不匹配。')
      // A disposable reviewer snapshot starts from the branch's committed
      // HEAD. Wait for TASK-087 if active, never commit on behalf of the user.
      await autoCommit.waitForRun(agentRun.id)
      if (closing) return stopped()
      const checked = await runtime.worktree.validate({ worktreeId: worktree.id })
      if (closing) return stopped()
      if (
        !checked.ok ||
        checked.data.state !== 'ready' ||
        checked.data.runId !== agentRun.id ||
        checked.data.workspaceId !== workspaceId ||
        checked.data.id !== worktree.id
      )
        return failed('工作树未就绪或存在未提交变更，无法确认评审版本。')
      repository.verifyHost()
      const result = await runtime.review.startPanel({
        workspaceId,
        taskId,
        targetRunId: agentRun.id,
        targetWorktreeId: worktree.id,
        workflowRunId: run.id,
        reviewers,
      })
      if (!result.ok) return failed('评审启动失败。')
      const { panel, members } = result.data
      if (
        panel.taskId !== taskId ||
        panel.workflowRunId !== run.id ||
        panel.criteriaSetId !== set.id ||
        panel.status !== 'completed' ||
        panel.consensus !== 'approve' ||
        panel.aggregate?.verdict !== 'pass' ||
        members.length !== reviewers.length ||
        members.some((m) => m.member.verdict !== 'approve' || m.member.panelId !== panel.id)
      )
        return failed('评审未通过或评审目标已变化。')

      // Same TASK-063 gate semantics, restricted to this dispatch and this
      // panel. A passing review from another attempt on the task is irrelevant.
      const current = runtime.criteria.getSet({ setId: set.id })
      if (
        !current.ok ||
        current.data?.set.status !== 'confirmed' ||
        current.data.set.taskId !== taskId ||
        current.data.set.id !== set.id ||
        current.data.set.version !== set.version ||
        JSON.stringify(current.data.criteria) !== JSON.stringify(criteria.data.criteria)
      )
        return failed('评审期间验收标准已变化。')
      // TASK-054 attributes scores to targetRunId (or the reviewer when
      // absent). A matching database row alone cannot prove this panel
      // supplied the score, e.g. if an implementer scored its own output.
      const evidence = new Map<string, Set<string>>()
      for (const { member } of members) {
        const record = runtime.handoff.get({ runId: member.runId })
        if (!record.ok || record.data?.runId !== member.runId || record.data.parseStatus !== 'ok')
          return failed('缺少有效的评审交付记录。')
        const parsed = workerHandoffSchema.safeParse(record.data.payload)
        if (
          !parsed.success ||
          parsed.data.runId !== member.runId ||
          parsed.data.type !== 'review' ||
          (parsed.data.targetRunId !== undefined && parsed.data.targetRunId !== agentRun.id)
        )
          return failed('评审交付记录的运行目标不匹配。')
        const target = parsed.data.targetRunId ?? member.runId
        const passes = evidence.get(target) ?? new Set<string>()
        for (const score of parsed.data.criterionScores ?? []) {
          if (score.result === 'pass') passes.add(score.criterionId)
        }
        evidence.set(target, passes)
      }
      const scores = []
      for (const [runId, passes] of evidence) {
        const rows = runtime.review.listCriterionScores({ runId })
        if (!rows.ok) return failed('读取验收分数失败。')
        scores.push(
          ...rows.data.filter(
            (row) => row.runId === runId && (row.result !== 'pass' || passes.has(row.criterionId)),
          ),
        )
      }
      const outcome = computeCriteriaReviewOutcome(scope, latestCriterionScores(scores))
      return repository.report(workspaceId, id, attempt, {
        status: outcome === 'pass' ? 'completed' : 'failed',
        text: outcome === 'pass' ? '评审和验收标准均通过。' : '验收标准未通过或证据不足。',
        runId: agentRun.id,
        workflowRunId: run.id,
        panelId: panel.id,
      })
    } catch (error) {
      toPublicError({
        code: 'UNKNOWN',
        retryable: false,
        message: 'Dispatch interrupted.',
        detail: 'Mail dispatch failed before settling.',
        cause: error instanceof Error ? error.name : 'unknown',
      })
      return failed('本次派发无法确认，请检查运行记录。')
    }
  }
  return {
    stop() {
      closing = true
    },
    confirmedTasks: repository.confirmedTasks,
    withOperation: repository.withOperation,
    dispatch: repository.dispatch,
    list: repository.list,
    get: repository.get,
    retry: repository.retry,
    execute,
  }
}
