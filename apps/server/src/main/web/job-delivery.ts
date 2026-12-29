import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  webJobPartSchema,
  webJobTestSchema,
  type TestStrategy,
  webJobSpecSchema,
  type FullWorkflowRunSummary,
  type WebJobDetail,
  type Workspace,
  type Worktree,
} from '@teskra/contracts'
import { fingerprint } from '../native/resources'
import type { RuntimeServices } from '@teskra/runtime/runtime/compose'
import type { TeskraRuntime } from '@teskra/runtime/runtime/facade'
import { latestCriterionScores } from '@teskra/runtime/workflows/criteria-gate-step-executor'
import { requireWeb, unwrap, WebFault } from './common'
import { deliveryHeads } from './delivery-guard'
import { strategy } from './job-tests'
import type { createWebReview } from './review'

const partSchema = webJobPartSchema.extend({
  tests: z.array(webJobTestSchema).optional(),
  status: z.enum([
    'needs_confirmation',
    'queued',
    'running',
    'passed',
    'failed',
    'cancelled',
    'merged',
    'conflict',
  ]),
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
    'integrating',
    'needs_confirmation',
    'planning',
    'planned',
    'running',
    'passed',
    'failed',
    'cancelled',
    'merged',
    'conflict',
  ]),
  integration: webJobTestSchema.optional(),
  integrationBase: z.string().optional(),
  integrationStages: z
    .array(z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u))
    .max(4)
    .optional(),
  integrationTaskId: z.string().optional(),
  integrationRunId: z.string().optional(),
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
function verified(summary: FullWorkflowRunSummary, part: Part, tree: Worktree, mode: TestStrategy) {
  const { run, steps } = summary
  const final = steps.filter((s) => s.iteration === run.currentIteration)
  const tests = final.filter((s) => s.nodeType === 'shell' && s.status !== 'skipped')
  return (
    run.id === part.runId &&
    run.status === 'completed' &&
    run.taskId === part.taskId &&
    run.criteriaSetId === part.criteriaSetId &&
    summary.worktree?.id === tree.id &&
    (run.definition.testStrategy ?? 'command') === mode &&
    (mode === 'command'
      ? tests.length > 0 &&
        tests.every((s) => s.status === 'completed' && s.result?.['exitCode'] === 0)
      : tests.length === 0) &&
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

// Never expose this record to the browser. A team stage can include earlier
// siblings, so the commit to deliver may differ from the reviewed child HEAD.
interface JobPin {
  tree: Worktree
  base: string
  revision: string
  target: string
  stamp: string
}

export function createJobDelivery(
  runtime: TeskraRuntime,
  services: RuntimeServices,
  review: ReturnType<typeof createWebReview>,
) {
  async function head(root: Workspace, tree: Pick<Worktree, 'path'>, ref: string) {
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
  async function inspect(root: Workspace, part: Part, mode: TestStrategy) {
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
    return { tree, revision, stamp, summary, passed: verified(summary, part, tree, mode) }
  }
  async function seal(root: Workspace, part: Part, mode: TestStrategy) {
    const { tree, revision, passed } = await inspect(root, part, mode)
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
  ): Promise<{ detail: WebJobDetail; pin?: JobPin }> {
    const part = payload.parts[index]
    requireWeb(part)
    const mode = strategy(payload.spec)
    const { tree, revision, stamp, summary, passed } = await inspect(root, part, mode)
    const baseRef = 'refs/heads/' + tree.baseBranch
    const base = await head(root, tree, baseRef)
    // Later child branches are siblings of the first. Deliver the tested
    // intermediate commits in order, without re-running merge resolution.
    const next = payload.parts.findIndex((p) => p.status !== 'merged')
    const stage = payload.integrationStages?.[index]
    const ready = !!stage && next === index && payload.integrationBase === base
    const preflight = unwrap(await runtime.worktree.preflight({ worktreeId: tree.id }))
    requireWeb(preflight.worktreeId === tree.id)
    const target = ready ? stage : revision
    const committed =
      ready ||
      (preflight.status === 'pass' && tree.state === 'ready' && part.reviewedHead === revision)
    const diff = await review.diff(tree, committed ? { from: base, to: target } : undefined)
    const alignable =
      ready &&
      preflight.checks.some(
        (c) => c.id === 'base-branch' && c.blocker?.code === 'BASE_BRANCH_MISMATCH',
      )
    const checks: WebJobDetail['checks'] = preflight.checks
      .filter((c) => c.id !== 'required-tests')
      .map((c) =>
        alignable && c.id === 'base-branch'
          ? { label: '确认后将子任务分支快进到预览的集成提交', outcome: 'skipped' }
          : {
              label: checkLabels[c.id],
              outcome: c.outcome,
            },
      )
    const test = part.tests?.[part.tests.length - 1]
    const autoPassed = test?.outcome === 'passed' || test?.outcome === 'confirmed'
    const requiresIntegration =
      (mode === 'auto' || !!payload.integrationStages) &&
      payload.spec.mode === 'team' &&
      payload.parts.length > 1
    const integrated =
      !requiresIntegration ||
      (ready &&
        (mode !== 'auto' ||
          payload.integration?.outcome === 'confirmed' ||
          payload.integration?.outcome === 'passed'))
    const approved =
      passed &&
      (part.reviewedHead === revision || (ready && stage === revision)) &&
      tree.state === 'ready'
    if (mode !== 'command')
      checks.push({
        label:
          mode === 'skip'
            ? '已选择跳过自动测试'
            : test?.outcome === 'confirmed'
              ? '测试结果已由用户确认'
              : '自主测试证据',
        outcome: mode === 'skip' ? 'skipped' : autoPassed ? 'pass' : 'failed',
      })
    if (requiresIntegration)
      checks.push({
        label: mode === 'auto' ? '负责人集成检查' : '分支合并顺序和基准版本',
        outcome: integrated ? 'pass' : payload.integrationStages ? 'failed' : 'skipped',
        ...(payload.integrationBase && payload.integrationBase !== base
          ? { reason: '目标分支已变化，原集成结果已失效。' }
          : next !== index && { reason: '请按子任务顺序依次确认合并。' }),
      })
    checks.push({
      label: mode === 'command' ? '最终测试、评审与交付版本' : '评审与交付版本',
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
      integrated &&
      (!payload.integrationStages || ready) &&
      (mode !== 'auto' || autoPassed) &&
      (preflight.status === 'pass' ||
        (alignable &&
          preflight.checks.every((c) => c.outcome !== 'failed' || c.id === 'base-branch')))
    ) {
      let heads
      try {
        heads = await deliveryHeads(services, root, tree)
      } catch (error) {
        if (!(error instanceof WebFault)) throw error
        checks.push({ label: '分支与工作区状态', outcome: 'failed', reason: error.message })
        return { detail }
      }
      requireWeb(
        heads.base === base &&
          heads.revision === revision &&
          (await fingerprint(services, root, tree)) === stamp,
        '分支已变化，请重新预览。',
      )
      detail.token = digest([
        root.id,
        id,
        version,
        index,
        tree.id,
        stamp,
        base,
        revision,
        target,
        detail,
      ])
      return { detail, pin: { tree, base, revision, target, stamp } }
    }
    return { detail }
  }
  async function baseHead(root: Workspace, baseBranch: string) {
    return head(root, { path: root.path }, 'refs/heads/' + baseBranch)
  }

  async function merge(root: Workspace, pin: JobPin, authorize: () => void) {
    const { tree, base, revision, target } = pin
    const stale = '验收结果或分支已变化，请重新预览。'
    async function recheck(expected: string) {
      const stamp = await fingerprint(services, root, tree)
      const heads = await deliveryHeads(services, root, tree)
      const current = unwrap(services.repositories.worktrees.getById(tree.id))
      requireWeb(
        current &&
          current.workspaceId === root.id &&
          current.state === 'ready' &&
          current.runId === tree.runId &&
          !current.archivedAt &&
          current.isolation === 'worktree' &&
          current.path === tree.path &&
          current.branch === tree.branch &&
          current.baseBranch === tree.baseBranch &&
          heads.base === base &&
          heads.revision === expected &&
          (expected !== revision || stamp === pin.stamp),
        stale,
      )
      authorize()
    }
    if (target !== revision) {
      // Only align a clean, unchanged team checkout to the tested stage.
      const git = async (args: string[]) => {
        const result = unwrap(
          await services.commands.run({
            command: 'git',
            runtime: unwrap(services.runtimeFor(root.runtime)),
            cwd: tree.path,
            args,
            timeoutMs: 15000,
          }),
        )
        requireWeb(result.exitCode === 0, '无法安全快进至预览的集成提交，请核对分支。')
      }
      await git(['merge-base', '--is-ancestor', base, target])
      await git(['merge-base', '--is-ancestor', revision, target])
      await recheck(revision)
      await git([
        'merge',
        '--ff-only',
        '--no-autostash',
        '--no-squash',
        '--no-overwrite-ignore',
        '--',
        target,
      ])
    }
    const result = await runtime.worktree.merge(
      { worktreeId: tree.id },
      {
        revision: target,
        async authorize(record) {
          requireWeb(
            record.id === tree.id &&
              record.workspaceId === root.id &&
              record.path === tree.path &&
              record.branch === tree.branch &&
              record.baseBranch === tree.baseBranch,
            stale,
          )
          // The Runtime preflight is asynchronous. Recheck the exact pair of
          // commits and the device grant after it, immediately before writing.
          await recheck(target)
        },
      },
    )
    requireWeb(result.ok, '未确认合并成功。请核对主机分支、提交及设备授权，再重新预览。')
    return result.data
  }
  return { seal, preview, baseHead, merge }
}
