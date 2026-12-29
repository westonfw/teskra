import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  webJobPartSchema,
  webJobSpecSchema,
  type FullWorkflowRunSummary,
  type WebJobDetail,
  type Workspace,
  type Worktree,
} from '@teskra/contracts'
import { fingerprint } from '../native/resources'
import type { RuntimeServices } from '../runtime/compose'
import type { TeskraRuntime } from '../runtime/facade'
import { latestCriterionScores } from '../workflows/criteria-gate-step-executor'
import { requireWeb, unwrap } from './common'
import type { createWebReview } from './review'

const partSchema = webJobPartSchema.extend({
  status: z.enum(['queued', 'running', 'passed', 'failed', 'cancelled', 'merged', 'conflict']),
  taskId: z.string().optional(),
  runId: z.string().optional(),
  criteriaSetId: z.string().optional(),
  worktreeId: z.string().optional(),
  branch: z.string().optional(),
  baseBranch: z.string().optional(),
  reviewedHead: z.string().optional(),
  rounds: z.int().optional(),
  message: z.string().optional(),
})
export const payloadSchema = z.strictObject({
  spec: webJobSpecSchema,
  status: z.enum([
    'planning',
    'planned',
    'running',
    'passed',
    'failed',
    'cancelled',
    'merged',
    'conflict',
  ]),
  planningTaskId: z.string().optional(),
  parts: z.array(partSchema).max(4),
  message: z.string().optional(),
})
export type JobPayload = z.infer<typeof payloadSchema>
export type Part = z.infer<typeof partSchema>

export function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

const checkLabels = {
  'main-clean': '主工作区干净',
  'worktree-clean': '工作树改动已提交',
  'branch-exists': '交付分支存在',
  'base-branch': '目标分支可用',
  'no-ongoing-operation': '无其他进行中的 Git 操作',
  'worktree-healthy': '工作树状态正常',
  'required-tests': '测试通过',
  'acceptance-criteria': '验收标准已满足',
}
function verified(summary: FullWorkflowRunSummary, part: Part, tree: Worktree) {
  const { run, steps } = summary
  const final = steps.filter((s) => s.iteration === run.currentIteration)
  const tests = final.filter((s) => s.nodeType === 'shell' && s.status !== 'skipped')
  return (
    run.id === part.runId &&
    run.status === 'completed' &&
    run.taskId === part.taskId &&
    run.criteriaSetId === part.criteriaSetId &&
    summary.worktree?.id === tree.id &&
    tests.length > 0 &&
    tests.every((s) => s.status === 'completed' && s.result?.['exitCode'] === 0) &&
    final.some(
      (s) =>
        s.nodeType === 'review-panel' &&
        s.status === 'completed' &&
        s.result?.['consensus'] === 'approve',
    ) &&
    final.some(
      (s) =>
        s.nodeType === 'criteria-gate' &&
        s.status === 'completed' &&
        s.result?.['criteriaOutcome'] === 'pass',
    ) &&
    summary.criteriaOutcome === 'pass' &&
    summary.criteria.length === part.criteria.length
  )
}

export function createJobDelivery(
  runtime: TeskraRuntime,
  services: RuntimeServices,
  review: ReturnType<typeof createWebReview>,
) {
  async function head(root: Workspace, tree: Worktree, ref: string) {
    const result = unwrap(
      await services.commands.run({
        runtime: unwrap(services.runtimeFor(root.runtime)),
        cwd: tree.path,
        command: 'git',
        args: ['rev-parse', '--verify', ref],
        timeoutMs: 12000,
      }),
    )
    const sha = result.stdout.trim()
    requireWeb(
      result.exitCode === 0 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(sha),
      '无法核实交付分支。',
    )
    return sha
  }
  async function inspect(root: Workspace, part: Part) {
    requireWeb(part.runId && part.worktreeId, '该任务尚未生成可检查的工作树。')
    const tree = unwrap(await runtime.worktree.validate({ worktreeId: part.worktreeId }))
    requireWeb(
      tree.id === part.worktreeId &&
        tree.workspaceId === root.id &&
        tree.branch === part.branch &&
        tree.baseBranch === part.baseBranch &&
        tree.isolation === 'worktree',
    )
    const stamp = await fingerprint(services, root, tree)
    const revision = await head(root, tree, 'HEAD')
    const summary = unwrap(await runtime.workflow.runSummary({ runId: part.runId }))
    requireWeb(
      summary.run.taskId === part.taskId && summary.run.criteriaSetId === part.criteriaSetId,
    )
    return { tree, revision, stamp, summary, passed: verified(summary, part, tree) }
  }
  async function seal(root: Workspace, part: Part) {
    const { tree, revision, passed } = await inspect(root, part)
    requireWeb(passed, '测试、评审或验收记录不完整，不能交付。')
    requireWeb(tree.state === 'ready', '工作树尚有未提交的改动，请在主机核对。')
    return revision
  }
  async function preview(
    root: Workspace,
    id: string,
    version: number,
    payload: JobPayload,
    index: number,
  ): Promise<WebJobDetail> {
    const part = payload.parts[index]
    requireWeb(part)
    const { tree, revision, stamp, summary, passed } = await inspect(root, part)
    const baseRef = 'refs/heads/' + tree.baseBranch
    const base = await head(root, tree, baseRef)
    const diff = await review.diff(tree)
    const preflight = unwrap(await runtime.worktree.preflight({ worktreeId: tree.id }))
    requireWeb(preflight.worktreeId === tree.id)
    const checks: WebJobDetail['checks'] = preflight.checks
      .filter((c) => c.id !== 'required-tests')
      .map((c) => ({
        label: checkLabels[c.id],
        outcome: c.outcome,
      }))
    const approved = passed && part.reviewedHead === revision && tree.state === 'ready'
    checks.push({
      label: '最终测试、评审与交付版本',
      outcome: approved ? 'pass' : 'failed',
      ...(!approved && { reason: '工作树已变化或未通过完整验收，请在主机核实。' }),
    })
    const latest = latestCriterionScores(summary.criterionScores)
    const scores = summary.criteria.map((c) => ({
      description: c.description,
      result: latest.find((s) => s.criterionId === c.id)?.result ?? 'unknown',
    }))
    const detail: WebJobDetail = {
      branch: tree.branch,
      baseBranch: tree.baseBranch,
      diff: diff.text,
      checks,
      scores,
    }
    if (
      payload.status === 'passed' &&
      part.status === 'passed' &&
      approved &&
      preflight.status === 'pass'
    ) {
      requireWeb(
        (await head(root, tree, baseRef)) === base &&
          (await fingerprint(services, root, tree)) === stamp,
        '分支已变化，请重新预览。',
      )
      detail.token = digest([root.id, id, version, index, tree.id, stamp, base, detail])
    }
    return detail
  }
  return { seal, preview }
}
