import { randomUUID } from 'node:crypto'
import {
  webJobPlanSchema,
  workerHandoffSchema,
  type WebApi,
  type WebJob,
  type WorkflowStep,
  type WebJobStep,
  type WebJobItem,
  type WebJobPart,
  type WebJobSpec,
  type Workspace,
} from '@teskra/contracts'
import {
  createWebJobRepository,
  type WebJobRecord,
} from '@teskra/runtime/db/repositories/web-job-repository'
import { TESKRA_AGENT_PROTOCOL } from '@teskra/runtime/prompts/prompt-template-service'
import { containsSecretValue } from '@teskra/runtime/redact'
import type { RuntimeServices } from '@teskra/runtime/runtime/compose'
import type { TeskraRuntime } from '@teskra/runtime/runtime/facade'
import { DEFAULT_FULL_WORKFLOW_ID } from '@teskra/runtime/workflows/default-workflow'
import { failure, requireWeb, unwrap, WebFault } from './common'
import {
  createJobDelivery,
  digest,
  payloadSchema,
  type Part,
  type JobPayload,
} from './job-delivery'
import type { createWebReview } from './review'
import { collectTests, evidence, strategy } from './job-tests'
import { runTeamIntegration } from './job-integration'
import { jobActivity } from './job-activity'

const stale = '任务已更新，请刷新后核对。'
const planFallback = '负责人未返回有效分工。请手动添加子任务并确认。'
function publicStep({
  nodeId,
  nodeType,
  status,
  iteration,
  result,
  startedAt,
  finishedAt,
}: WorkflowStep): WebJobStep {
  let note: string | undefined
  // Only expose structured signals, never CLI output, shell environment or file paths.
  if (result?.['timedOut']) note = '命令执行超时'
  else if (typeof result?.['exitCode'] === 'number') note = '退出码 ' + String(result['exitCode'])
  else if (nodeType === 'criteria-gate' && result) {
    const outcome = result['criteriaOutcome']
    note = outcome === 'pass' ? '验收通过' : outcome === 'fail' ? '验收未通过' : '缺少本轮有效评分'
  } else if (nodeType === 'review-panel' && result) {
    note =
      result['outcome'] === 'changes_requested'
        ? '评审要求返工'
        : result['consensus'] === 'approve'
          ? '评审同意'
          : '评审未通过或缺少交付文件'
  } else if (status === 'failed') note = '请查看执行主机的运行记录'
  return {
    nodeId,
    status,
    iteration,
    ...(startedAt && { startedAt }),
    ...(finishedAt && { finishedAt }),
    ...(note && { note }),
  }
}

function validateParts(spec: WebJobSpec, parts: WebJobPart[]) {
  requireWeb(
    parts.every((p) => spec.workers.includes(p.worker)),
    '请选择已授权的执行工具。',
  )
  requireWeb(!containsSecretValue(JSON.stringify(parts)), '分工含有疑似密钥，请移除后重试。')
}
function planningPrompt(spec: WebJobSpec) {
  return [
    spec.mode === 'task'
      ? '只读分析此项目，为用户的目标拟定 1 至 12 条具体可验证的验收标准。只交付一个任务，保留原始目标，不要修改文件。'
      : '你是团队负责人。只读分析项目，不要改动代码。把目标拆为 1 到 4 个可在独立 Git 工作树并行实现和验收的子任务，避免修改同一文件。每个子任务必须有自己的可验证验收条件。若任务相互依赖，合并为一个。',
    strategy(spec) === 'auto'
      ? '请结合项目设计测试策略，将每项应覆盖的行为写入验收标准。开发者将自行选择测试方法和命令。'
      : '请以可观察的行为描述验收要求。',
    JSON.stringify({ goal: spec.goal, criteria: spec.criteria, allowedWorkers: spec.workers }),
    TESKRA_AGENT_PROTOCOL,
    '在 TESKRA_HANDOFF_PATH 写入 JSON 文件。runId 取环境变量 TESKRA_RUN_ID，type 为 analysis。summary 必须是 JSON.stringify 后的分工数组字符串，不带 Markdown。worker 只能从 allowedWorkers 中选。不要添加额外字段。格式示例',
    JSON.stringify({
      runId: '<TESKRA_RUN_ID>',
      type: 'analysis',
      summary: JSON.stringify([
        {
          title: '子任务名称',
          instruction: '实施范围',
          worker: spec.workers[0],
          criteria: ['验收条件'],
        },
      ]),
    }),
  ].join('\n\n')
}

// Both Web jobs and queued mailbox work go through the same Runtime
// criteria lifecycle. Call inside the caller's submission transaction.
export function createConfirmedTask(
  runtime: TeskraRuntime,
  workspaceId: string,
  title: string,
  description: string,
  criteria: string[],
) {
  const taskId = unwrap(runtime.task.create({ workspaceId, title, description })).id
  const setId = unwrap(runtime.criteria.createSet({ taskId })).set.id
  for (const criterion of criteria)
    unwrap(
      runtime.criteria.addCriterion({
        setId,
        description: criterion,
        required: true,
        category: 'functional',
      }),
    )
  unwrap(runtime.criteria.confirmSet({ setId }))
  return { taskId, setId }
}

export function createWebJobs(
  runtime: TeskraRuntime,
  services: RuntimeServices,
  review: ReturnType<typeof createWebReview>,
  roots: Workspace[],
  workspace: (id: string) => Workspace,
  available: (agent: string) => boolean,
  tasks: Set<Promise<unknown>>,
  wake: () => void,
  merging = new Set<string>(),
) {
  const repo = createWebJobRepository(services.db)
  const delivery = createJobDelivery(runtime, services, review)
  const active = new Map<string, Set<string>>()
  const integrations = new Map<string, AbortController>()

  let stopped = false
  // SSE carries only an invalidation, never a run id, event payload or terminal data.
  const activityEvents = [
    'agent.started',
    'agent.queued',
    'agent.waiting',
    'agent.progress',
    'agent.observation',
    'agent.completed',
    'agent.failed',
    'agent.stalled',
    'decision.opened',
    'decision.resolved',
    'workflow.step_updated',
    'review.panel_updated',
  ] as const
  const unsubscribe = activityEvents.map((type) =>
    services.events.subscribe(type, () => {
      if (active.size || integrations.size) wake()
    }),
  )

  function load({
    workspaceId,
    id,
    version,
  }: {
    workspaceId: string
    id: string
    version?: number
  }) {
    const root = workspace(workspaceId)
    const row = repo.get(workspaceId, id)
    requireWeb(row && (!version || row.version === version), stale)
    return { root, row, payload: payloadSchema.parse(row.payload) }
  }
  function save(row: WebJobRecord, payload: JobPayload) {
    const result = repo.update(row.workspaceId, row.id, row.version, payloadSchema.parse(payload))
    wake()
    return result
  }
  function project(row: WebJobRecord): WebJob {
    const { id, workspaceId, version, createdAt, updatedAt } = row
    const { spec, status, message, parts, integration } = payloadSchema.parse(row.payload)
    return {
      id,
      workspaceId,
      version,
      createdAt,
      updatedAt,
      ...spec,
      testStrategy: strategy(spec),
      ...(integration && { integration }),
      status,
      ...(message && { message }),
      parts: parts.map((part): WebJobItem => {
        const {
          worker,
          title,
          instruction,
          criteria,
          taskId,
          branch,
          baseBranch,
          rounds,
          message,
        } = part
        const runId =
          part.runId ??
          (taskId
            ? unwrap(runtime.workflow.listRuns({ taskId })).find(
                (r) =>
                  r.taskId === taskId &&
                  r.criteriaSetId === part.criteriaSetId &&
                  r.definition.id === DEFAULT_FULL_WORKFLOW_ID,
              )?.id
            : undefined)
        const detail = runId ? unwrap(runtime.workflow.getRun({ runId })) : null
        const order = detail?.run.definition.steps.map((s) => s.id) ?? []
        const steps =
          detail && detail.run.taskId === taskId
            ? detail.steps
                .filter((s) => {
                  const node = detail.run.definition.steps.find((n) => n.id === s.nodeId)
                  return node?.runOn !== (s.iteration === 0 ? 'subsequent' : 'first')
                })
                .sort(
                  (a, b) =>
                    a.iteration - b.iteration || order.indexOf(a.nodeId) - order.indexOf(b.nodeId),
                )
            : []
        return {
          worker,
          title,
          instruction,
          criteria,
          status: part.status,
          ...(part.tests && { tests: part.tests }),
          ...(taskId && { taskId }),
          ...(runId && { runId }),
          ...(branch && { branch }),
          ...(baseBranch && { baseBranch }),
          ...(rounds !== undefined && { rounds }),
          ...(message && { message }),
          steps: steps.map(publicStep),
        }
      }),
    }
  }
  function list(workspaceId: string) {
    workspace(workspaceId)
    return repo.list(workspaceId).slice(0, 100).map(project)
  }
  function activity(request: WebApi['jobActivity']['request']) {
    const { row, payload } = load(request)
    return jobActivity(runtime, services, project(row), payload)
  }
  function prepare(
    workspaceId: string,
    spec: WebJobSpec,
    parts: WebJobPart[],
    planningTaskId?: string,
  ): JobPayload {
    validateParts(spec, parts)
    return {
      spec,
      ...(planningTaskId && { planningTaskId }),
      status: 'running',
      parts: parts.map((p) => {
        const description =
          spec.mode === 'task'
            ? spec.goal
            : [spec.goal, '总体要求', ...spec.criteria, '只负责以下子任务', p.instruction].join(
                '\n',
              )
        const { taskId, setId } = createConfirmedTask(
          runtime,
          workspaceId,
          p.title,
          description,
          p.criteria,
        )
        return { ...p, status: 'running', taskId, criteriaSetId: setId }
      }),
    }
  }
  function validateSpec(spec: WebJobSpec, workspaceId: string, count: number) {
    let running = 0
    for (const id of integrations.keys()) if (repo.get(workspaceId, id)) running++
    for (const [id, ids] of active) if (repo.get(workspaceId, id)) running += ids.size
    requireWeb(running + count <= 4, '每个仓库最多同时执行四个任务或子任务，请稍后再试。')
    requireWeb(
      !stopped &&
        [...spec.workers, ...spec.reviewers, ...(spec.leader ? [spec.leader] : [])].every(
          available,
        ),
      '所选工具无法执行自动任务，请先在主机检查 CLI。',
    )
    requireWeb(!containsSecretValue(JSON.stringify(spec)), '请勿在任务或测试命令中输入密钥。')
    requireWeb(!/[;&|<>\x60]/u.test(spec.testCommand ?? ''), '测试命令仅支持单个可执行文件和参数。')
  }
  async function plan(row: WebJobRecord, spec: WebJobSpec, taskId: string) {
    const { workspaceId } = row
    let parts: Part[] = []
    try {
      const planner = spec.leader ?? spec.workers[0]
      requireWeb(planner)
      const result = unwrap(
        await runtime.workflow.dispatch({
          workspaceId,
          taskId,
          agent: planner,
          isolation: 'worktree',
          includeHandoffContext: true,
          prompt: planningPrompt(spec),
        }),
      )
      const { agentRun, run, worktree, handoff } = result
      requireWeb(
        run.taskId === taskId &&
          run.status === 'completed' &&
          agentRun.status === 'completed' &&
          worktree.workspaceId === workspaceId &&
          worktree.id === agentRun.worktreeId &&
          handoff?.parseStatus === 'ok' &&
          handoff.runId === agentRun.id,
      )
      const record = workerHandoffSchema.parse(handoff.payload)
      requireWeb(
        record.type === 'analysis' &&
          record.runId === agentRun.id &&
          record.summary.length <= 65536,
      )
      const proposal = webJobPlanSchema.parse(JSON.parse(record.summary))
      validateParts(spec, proposal)
      requireWeb(spec.mode === 'team' || proposal.length === 1)
      parts = proposal.map((p) => ({ ...p, status: 'queued' }))
    } catch (error) {
      failure(error)
    }
    if (stopped) return
    const current = load({ workspaceId, id: row.id })
    if (current.payload.status !== 'planning') return
    if (spec.mode === 'task' && parts[0]) {
      // Only adopt criteria. A planner cannot replace the goal, command or tools.
      const criteria = parts[0].criteria
      const next = repo.transaction(() =>
        save(
          current.row,
          prepare(
            workspaceId,
            { ...spec, criteria },
            [
              {
                worker: spec.workers[0]!,
                title: spec.goal.slice(0, 160).trim(),
                instruction: spec.goal,
                criteria,
              },
            ],
            taskId,
          ),
        ),
      )
      launch(current.root, next)
      return
    }
    save(current.row, {
      ...current.payload,
      status: 'planned',
      parts,
      ...(!parts.length && {
        message: spec.mode === 'task' ? '未生成有效的验收标准，请手动填写后开始。' : planFallback,
      }),
    })
  }

  async function execute(root: Workspace, id: string, spec: WebJobSpec, part: Part, index: number) {
    const workspaceId = root.id
    const { taskId } = part
    requireWeb(taskId)
    part.status = 'failed'
    try {
      const result = await runtime.workflow.startFullWorkflow({
        allowWorktreeEdits: true,
        workspaceId,
        taskId,
        implementer: part.worker,
        reviewers: spec.reviewers,
        testStrategy: strategy(spec),
        ...(spec.testCommand && { testCommand: spec.testCommand }),
        policy: { maxRoundsPerCriteriaVersion: spec.maxRounds, maxTotalRounds: spec.maxRounds },
        isolation: 'worktree',
      })
      if (!result.ok)
        throw new WebFault(
          '工作流执行失败（' + result.error.code + '），请核对主机上的 CLI、仓库和任务记录。',
        )
      const { run, worktree, rounds, stopReason } = result.data
      requireWeb(
        run.taskId === taskId &&
          run.criteriaSetId === part.criteriaSetId &&
          worktree.workspaceId === workspaceId &&
          worktree.isolation === 'worktree',
      )
      Object.assign(part, {
        runId: run.id,
        worktreeId: worktree.id,
        branch: worktree.branch,
        baseBranch: worktree.baseBranch,
        rounds,
      })
      const detail = unwrap(runtime.workflow.getRun({ runId: run.id }))
      requireWeb(detail && detail.run.taskId === taskId)
      part.tests = collectTests(runtime, detail, spec)
      const last = part.tests[part.tests.length - 1]
      // At the round limit the controller can already point to the next
      // iteration. Explain the round that actually ran, including its scores.
      const finalSteps = detail.steps.filter(
        (s) => s.iteration + 1 === last?.round && s.status !== 'skipped',
      )
      const development = finalSteps.find((s) => s.nodeType === 'agent')
      const review = finalSteps.find((s) => s.nodeType === 'review-panel')
      const gate = finalSteps.find((s) => s.nodeType === 'criteria-gate')
      requireWeb(stopReason !== 'cancelled', '工作流已取消。')
      requireWeb(development?.status !== 'failed', '开发工具运行失败，请核对执行记录。')
      requireWeb(last, '未取得本轮的执行记录，请在主机核对。')
      requireWeb(last.outcome !== 'failed', '本轮测试未通过，请核对测试报告。')
      requireWeb(
        stopReason === 'passed' && run.status === 'completed',
        review?.result?.['consensus'] !== 'approve' || review.status !== 'completed'
          ? '本轮评审未通过，请核对评审记录和返工轮数。'
          : gate?.result?.['criteriaOutcome'] === 'unknown'
            ? '评审已同意，但部分验收标准没有明确评分，请核对验收结果。'
            : gate?.result?.['criteriaOutcome'] === 'fail'
              ? '验收未通过，请查看各条验收标准的评分。'
              : '工作流未完成，请查看步骤和验收结果。',
      )
      part.reviewedHead = await delivery.seal(root, part, strategy(spec))
      part.status = last.outcome === 'unverified' ? 'needs_confirmation' : 'passed'
    } catch (error) {
      failure(error)
      part.message = error instanceof WebFault ? error.message : '执行失败，请查看主机日志。'
    }
    if (stopped) return
    const { row, payload } = load({ workspaceId, id })
    if (payload.status !== 'running' || payload.parts[index]?.taskId !== taskId) return
    payload.parts[index] = part
    advance(root, row, payload)
  }

  // Every child re-reads the current version before calling advance. Only the
  // transition that settles the last child may schedule the integration run.
  function advance(root: Workspace, row: WebJobRecord, payload: JobPayload) {
    if (payload.parts.some((p) => p.status === 'running')) payload.status = 'running'
    else if (payload.parts.some((p) => p.status === 'failed')) payload.status = 'failed'
    else if (payload.parts.some((p) => p.status === 'needs_confirmation'))
      payload.status = 'needs_confirmation'
    else if (payload.spec.mode === 'team' && payload.parts.length > 1) {
      requireWeb(payload.parts.every((p) => p.status === 'passed' && p.reviewedHead))
      payload.status = 'integrating'
      const task = runtime.task.create({
        workspaceId: root.id,
        title: '团队集成 · ' + payload.spec.goal.slice(0, 150),
        description: payload.spec.goal,
      })
      if (!task.ok) {
        payload.status = 'failed'
        payload.message = '无法创建团队集成任务，请在主机核对。'
        return save(row, payload)
      }
      payload.integrationTaskId = task.data.id
      const current = save(row, payload)
      const controller = new AbortController()
      integrations.set(row.id, controller)
      track(
        integrate(root, current, payload, controller.signal).finally(() =>
          integrations.delete(row.id),
        ),
      )
      return current
    } else payload.status = 'passed'
    return save(row, payload)
  }

  async function integrate(
    root: Workspace,
    row: WebJobRecord,
    payload: JobPayload,
    signal: AbortSignal,
  ) {
    try {
      const { spec, parts } = payload
      const baseBranch = parts[0]?.baseBranch
      requireWeb(
        baseBranch &&
          spec.leader &&
          (strategy(spec) !== 'auto' || available(spec.leader)) &&
          parts.every((p) => p.baseBranch === baseBranch),
        '负责人不可用或各子任务目标分支不一致，无法集成。',
      )
      const taskId = payload.integrationTaskId
      requireWeb(taskId)
      const prepareOnly = strategy(spec) !== 'auto'
      const result = await runTeamIntegration(runtime, services, root, {
        prepareOnly,
        taskId,
        leader: spec.leader,
        goal: spec.goal,
        baseBranch,
        heads: parts.map((p) => p.reviewedHead!),
        criteria: [...spec.criteria, ...parts.flatMap((p) => p.criteria)],
        signal,
      })
      payload.integrationBase = result.baseHead
      payload.integrationStages = result.stages
      if (prepareOnly) payload.status = 'passed'
      else {
        payload.integrationRunId = result.runId
        const test = evidence(1, result.report, { role: 'integration' }, result.summary)
        payload.integration = test
        payload.status =
          test.outcome === 'failed'
            ? 'failed'
            : test.outcome === 'passed'
              ? 'passed'
              : 'needs_confirmation'
      }
    } catch (error) {
      if (signal.aborted) return
      failure(error)
      payload.status = 'failed'
      payload.message = error instanceof WebFault ? error.message : '团队集成失败，请在主机核对。'
    }
    if (!stopped && !signal.aborted) save(row, payload)
  }

  async function confirmTests(
    request: WebApi['jobConfirmTests']['request'],
    authorize: () => void,
  ) {
    const { root, row, payload } = load(request)
    requireWeb(
      request.confirm &&
        payload.status === 'needs_confirmation' &&
        strategy(payload.spec) === 'auto',
      stale,
    )
    const integration = request.index === 4
    const part = payload.parts[request.index]
    const test = integration ? payload.integration : part?.tests?.[part.tests.length - 1]
    requireWeb(test?.outcome === 'unverified', stale)
    if (integration) {
      const branch = payload.parts[0]?.baseBranch
      requireWeb(
        branch &&
          payload.integrationBase &&
          payload.integrationBase === (await delivery.baseHead(root, branch)),
        '目标分支已变化，原集成结果已失效。',
      )
    } else
      requireWeb(
        part?.status === 'needs_confirmation' &&
          part.reviewedHead &&
          part.reviewedHead === (await delivery.seal(root, part, 'auto')),
        '交付版本已变化，请核实工作树。',
      )
    authorize()
    load(request)
    test.outcome = 'confirmed'
    if (integration) {
      payload.status = 'passed'
      return project(save(row, payload))
    }
    requireWeb(part)
    part.status = 'passed'
    return project(advance(root, row, payload))
  }

  function track(task: Promise<unknown>) {
    tasks.add(task)
    void task.catch(failure).finally(() => {
      tasks.delete(task)
      wake()
    })
  }
  function launch(root: Workspace, row: WebJobRecord) {
    const { spec, status, planningTaskId, parts } = payloadSchema.parse(row.payload)
    const ids = active.get(row.id) ?? new Set<string>()
    active.set(row.id, ids)
    function spawn(taskId: string, run: () => Promise<void>) {
      ids.add(taskId)
      track(
        run().finally(() => {
          ids.delete(taskId)
          if (!ids.size) active.delete(row.id)
        }),
      )
    }
    if (status === 'planning' && planningTaskId)
      spawn(planningTaskId, () => plan(row, spec, planningTaskId))
    else
      parts.forEach((p, i) => {
        requireWeb(p.taskId)
        spawn(p.taskId, () => execute(root, row.id, spec, p, i))
      })
    wake()
    return project(row)
  }

  function create(request: WebApi['jobCreate']['request']) {
    const { workspaceId, operationId, ...spec } = request
    const root = workspace(workspaceId)
    const requestKey = digest(spec)
    const previous = repo.byOperation(workspaceId, operationId)
    if (previous) {
      requireWeb(requestKey === previous.requestKey, '请为新任务使用新的操作编号。')
      return project(previous)
    }
    validateSpec(spec, workspaceId, 1)
    const row = repo.transaction(() => {
      const title = spec.goal.slice(0, 160).trim()
      const payload: JobPayload =
        spec.mode === 'team' || !spec.criteria.length
          ? {
              spec,
              status: 'planning',
              parts: [],
              planningTaskId: unwrap(
                runtime.task.create({ workspaceId, title, description: spec.goal }),
              ).id,
            }
          : prepare(workspaceId, spec, [
              { title, instruction: spec.goal, worker: spec.workers[0]!, criteria: spec.criteria },
            ])
      return repo.create({ workspaceId, operationId, id: randomUUID(), requestKey, payload })
    })
    return launch(root, row)
  }
  function start(request: WebApi['jobStart']['request']) {
    const { root, row, payload } = load(request)
    requireWeb(payload.status === 'planned', stale)
    const spec = payload.spec
    validateSpec(spec, root.id, request.parts.length)
    if (spec.mode === 'task') {
      requireWeb(request.parts.length === 1 && !spec.criteria.length)
      spec.criteria = request.parts[0]!.criteria
    }
    const next = repo.transaction(() =>
      save(row, prepare(root.id, spec, request.parts, payload.planningTaskId)),
    )
    return launch(root, next)
  }

  // A child can still be creating its worktree when cancellation arrives.
  // Keep watching until the run exists or the launch has settled.
  async function abort(id: string) {
    const cancelling = new Set<string>()
    while (active.has(id) && !stopped) {
      for (const taskId of active.get(id) ?? []) {
        for (const run of unwrap(runtime.workflow.listRuns({ taskId }))) {
          if (
            run.taskId !== taskId ||
            !['created', 'running', 'waiting'].includes(run.status) ||
            cancelling.has(run.id)
          )
            continue
          cancelling.add(run.id)
          const result = await runtime.workflow.cancelRun({ runId: run.id })
          if (!result.ok) cancelling.delete(run.id)
        }
      }
      if (active.has(id)) await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
  function cancel(request: WebApi['jobCancel']['request']) {
    const { row, payload } = load(request)
    requireWeb(
      ['planning', 'planned', 'running', 'integrating', 'needs_confirmation'].includes(
        payload.status,
      ),
      stale,
    )
    payload.status = 'cancelled'
    for (const part of payload.parts)
      if (
        part.status === 'running' ||
        part.status === 'queued' ||
        part.status === 'needs_confirmation'
      )
        part.status = 'cancelled'
    const next = save(row, payload)
    integrations.get(row.id)?.abort()
    track(abort(row.id))
    return project(next)
  }
  async function detail(request: WebApi['jobDetail']['request']) {
    const { root, row, payload } = load(request)
    return (await delivery.preview(root, row.id, row.version, payload, request.index)).detail
  }
  async function merge(request: WebApi['jobMerge']['request'], authorize: () => void) {
    const { workspaceId, index, token } = request
    requireWeb(!merging.has(workspaceId), '仓库正在合并，请稍后重新预览。')
    merging.add(workspaceId)
    try {
      const { root, row, payload } = load(request)
      const { detail: preview, pin } = await delivery.preview(
        root,
        row.id,
        row.version,
        payload,
        index,
      )
      requireWeb(
        request.confirm && pin && preview.token === token,
        '验收结果或分支已变化，请重新预览。',
      )
      const part = payload.parts[index]
      requireWeb(part?.worktreeId && part.status === 'passed' && payload.status === 'passed')
      const authorizeWrite = () => {
        const current = load(request)
        requireWeb(
          !stopped && current.root.path === root.path && current.row.version === row.version,
          stale,
        )
        repo.transaction(() => undefined)
        authorize()
      }
      authorizeWrite()
      const result = await delivery.merge(root, pin, authorizeWrite)
      requireWeb(result.worktreeId === part.worktreeId)
      part.status = result.outcome
      if (result.outcome === 'conflict') {
        payload.status = 'conflict'
        part.message = '合并冲突，现场已保留，请在主机解决。'
      } else if (payload.parts.every((p) => p.status === 'merged')) payload.status = 'merged'
      else if (payload.integrationStages) payload.integrationBase = payload.integrationStages[index]
      return project(save(row, payload))
    } finally {
      merging.delete(workspaceId)
    }
  }

  function interrupt(targets = roots) {
    for (const root of targets)
      for (const row of repo.list(root.id)) {
        const payload = payloadSchema.parse(row.payload)
        if (!['planning', 'running', 'integrating'].includes(payload.status)) continue
        payload.status = payload.status === 'planning' ? 'planned' : 'failed'
        payload.message = '宿主已中断，请核对执行记录。不会自动重试。'
        for (const part of payload.parts) if (part.status === 'running') part.status = 'failed'
        save(row, payload)
      }
  }
  interrupt()
  function busy(id: string) {
    return (
      merging.has(id) ||
      [...active.keys(), ...integrations.keys()].some((job) => !!repo.get(id, job))
    )
  }
  return {
    busy,
    resume(root: Workspace) {
      if (!busy(root.id)) interrupt([root])
    },
    list,
    activity,
    create,
    start,
    cancel,
    confirmTests,
    detail,
    merge,
    stop() {
      stopped = true
      for (const dispose of unsubscribe) dispose()
      for (const controller of integrations.values()) controller.abort()
      try {
        interrupt()
      } catch (error) {
        failure(error)
      }
    },
  }
}
