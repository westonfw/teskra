import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  agentTestReportSchema,
  workerHandoffSchema,
  type AgentTestReport,
  type Workspace,
} from '@teskra/contracts'
import { fingerprint } from '../native/resources'
import { createTeskraPaths } from '@teskra/runtime/paths'
import { redactSecrets } from '@teskra/runtime/redact'
import type { RuntimeServices } from '@teskra/runtime/runtime/compose'
import type { TeskraRuntime } from '@teskra/runtime/runtime/facade'
import { requireWeb, unwrap } from './common'

interface IntegrationInput {
  taskId: string
  leader: string
  goal: string
  criteria: string[]
  baseBranch: string
  heads: string[]
  prepareOnly?: boolean
  signal: AbortSignal
}

const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u
const cancelled = '团队集成测试已取消。'
const changed = '集成工作树或目标分支发生变化，不能交付，请在主机核对。'

function testPrompt(input: IntegrationInput, runId: string, path: string) {
  return [
    '你是团队负责人，当前独立工作树包含所有已验收子任务。根据目标、验收标准和合并的变更，设计并执行跨模块集成测试，核对接口、边界和回归风险。',
    JSON.stringify({ goal: input.goal, criteria: input.criteria, commits: input.heads }),
    '只在当前工作树运行项目测试，禁止编辑项目文件、提交、切换分支、发布、绕过审批或执行高风险命令。若权限或环境不允许执行，将原因和未验证范围写入 uncovered，禁止假设测试成功。',
    '只在指定交付文件写入 JSON，不包含敏感信息。summary 简述集成结论。testReport.commands 逐条填写实际测试命令 command、整数退出码 exitCode 和结果摘要 detail（含失败原因），未执行则为空数组。最多 16 条命令，每个 command 和 detail 最多 1024 字。testReport.uncovered 为未测试范围的字符串数组，最多 12 条，每条最多 500 字。',
    'TESKRA_HANDOFF_PATH = ' + JSON.stringify(path),
    JSON.stringify({
      runId,
      type: 'test',
      summary: '<集成结论>',
      testReport: { commands: [], uncovered: ['<未覆盖的场景和原因>'] },
    }),
  ].join('\n\n')
}

/** Test pinned child commits together without checking them out in the user's workspace. */
export async function runTeamIntegration(
  runtime: TeskraRuntime,
  services: RuntimeServices,
  root: Workspace,
  input: IntegrationInput,
): Promise<{
  baseHead: string
  stages: string[]
  runId: string
  summary: string
  report: AgentTestReport | undefined
}> {
  const { signal, baseBranch, heads, taskId, leader } = input
  const runId = randomUUID()
  const host = unwrap(services.runtimeFor(root.runtime))
  function checkAccess() {
    requireWeb(!signal.aborted, cancelled)
    const current = unwrap(services.repositories.workspaces.getById(root.id))
    requireWeb(current?.trustLevel === 'trusted' && current.path === root.path)
    requireWeb(unwrap(runtime.task.get({ id: taskId }))?.workspaceId === root.id)
    requireWeb(services.registry.get(leader)?.capabilities.headless)
  }

  async function git(cwd: string, args: string[], issue = changed) {
    requireWeb(!signal.aborted, cancelled)
    const res = await services.commands.run({
      command: 'git',
      args,
      cwd,
      runtime: host,
      timeoutMs: 60000,
      signal,
    })
    requireWeb(!signal.aborted, cancelled)
    requireWeb(res.ok && res.data.exitCode === 0, issue)
    return res.data.stdout.trim()
  }
  checkAccess()
  requireWeb(heads.length >= 1 && heads.length <= 4 && heads.every((h) => commit.test(h)), changed)
  requireWeb(baseBranch && !baseBranch.startsWith('-') && !baseBranch.includes('\0'), changed)
  const baseRef = 'refs/heads/' + baseBranch
  await git(root.path, ['check-ref-format', baseRef])
  const baseHead = await git(root.path, ['rev-parse', '--verify', baseRef])
  requireWeb(commit.test(baseHead), changed)
  const paths = createTeskraPaths({ TESKRA_HOME: unwrap(runtime.system.paths()).dataDirectory })
  const handoffPath = unwrap(paths.runFiles(runId)).handoff
  const tree = unwrap(
    await runtime.worktree.create({
      workspaceId: root.id,
      runId,
      taskId,
      agentId: leader,
      baseBranch,
      isolation: 'disposable-snapshot',
    }),
  )
  requireWeb(
    tree.workspaceId === root.id &&
      tree.runId === runId &&
      tree.isolation === 'disposable-snapshot' &&
      tree.path !== root.path &&
      tree.baseBranch === baseBranch &&
      tree.branch !== baseBranch,
    changed,
  )
  const worktreeId = tree.id
  let active = false
  let owned = false
  try {
    await fingerprint(services, root, tree)
    owned = true
    requireWeb((await git(tree.path, ['rev-parse', '--verify', 'HEAD'])) === baseHead, changed)
    const stages: string[] = []
    for (const head of heads) {
      requireWeb(
        (await git(tree.path, ['rev-parse', '--verify', head + '^{commit}'])) === head,
        changed,
      )
      // Never interpolate branch names, the goal or model-proposed commands into a shell.
      await git(
        tree.path,
        ['merge', '--no-edit', '--no-gpg-sign', '--', head],
        '子任务无法合并到集成工作树，请检查冲突。原工作区与子任务分支未合并。',
      )
      await git(tree.path, ['merge-base', '--is-ancestor', head, 'HEAD'])
      const stage = await git(tree.path, ['rev-parse', '--verify', 'HEAD'])
      requireWeb(commit.test(stage), changed)
      stages.push(stage)
    }
    requireWeb(unwrap(await runtime.worktree.validate({ worktreeId })).state === 'ready', changed)
    if (input.prepareOnly) {
      requireWeb((await git(root.path, ['rev-parse', '--verify', baseRef])) === baseHead, changed)
      return { baseHead, stages, runId, summary: '集成提交已准备。', report: undefined }
    }
    const before = await fingerprint(services, root, tree)
    checkAccess()
    const started = unwrap(
      await runtime.agent.start({
        workspaceId: root.id,
        runId,
        taskId,
        agentType: leader,
        role: 'tester',
        mode: 'exec',
        worktreeId,
        executionMode: 'orchestrated',
        approvalMode: 'manual',
        prompt: testPrompt(input, runId, handoffPath),
      }),
    )
    requireWeb(started.id === runId)
    active = true
    for (;;) {
      requireWeb(!signal.aborted, cancelled)
      const run = unwrap(runtime.agent.get({ runId }))
      requireWeb(
        run &&
          run.id === runId &&
          run.workspaceId === root.id &&
          run.taskId === taskId &&
          run.worktreeId === worktreeId &&
          run.role === 'tester' &&
          run.agentType === leader,
      )
      if (['completed', 'failed', 'interrupted', 'cancelled'].includes(run.status)) {
        active = false
        requireWeb(
          run.status === 'completed' && run.exitCode === 0,
          '负责人未能完成集成测试，请检查执行记录。',
        )
        break
      }
      await delay(150)
    }
    await services.autoCommit.waitForRun(runId)
    requireWeb(
      before === (await fingerprint(services, root, tree)) &&
        (await git(root.path, ['rev-parse', '--verify', baseRef])) === baseHead,
      changed,
    )
    checkAccess()
    const record = unwrap(runtime.handoff.get({ runId }))
    const handoff = workerHandoffSchema.safeParse(record?.payload)
    // A malformed structured result could contain an explicit failure. Never
    // downgrade that to a missing report that can be acknowledged manually.
    requireWeb(
      record?.parseStatus !== 'degraded' || !record.payload,
      '集成测试交付记录格式或运行标识无效，请在主机核对。',
    )
    if (record?.parseStatus !== 'ok' || !handoff.success) {
      return {
        baseHead,
        stages,
        runId,
        summary: '负责人未提供有效集成测试报告，请人工核实。',
        report: undefined,
      }
    }
    requireWeb(
      handoff.data.type !== 'blocker' &&
        !handoff.data.blockers?.length &&
        !handoff.data.tests?.some((t) => !t.passed) &&
        !handoff.data.commandsRun?.some((c) => c.exitCode !== 0) &&
        handoff.data.testVerification?.verdict !== 'fail',
      '负责人报告集成测试失败或存在阻塞，请在主机核对。',
    )
    requireWeb(
      record.runId === runId && handoff.data.runId === runId && handoff.data.type === 'test',
      '集成测试交付记录与负责人运行不匹配。',
    )
    const parsed = agentTestReportSchema.safeParse(redactSecrets(handoff.data.testReport))
    requireWeb(
      !handoff.data.testReport || parsed.success,
      '无法安全展示集成测试报告，请在主机核对。',
    )
    return {
      baseHead,
      stages,
      runId,
      summary: String(redactSecrets(handoff.data.summary)).slice(0, 1024),
      report: parsed.success ? parsed.data : undefined,
    }
  } finally {
    if (active) unwrap(await runtime.agent.cancel({ runId }))
    if (owned) {
      await services.autoCommit.waitForRun(runId)
      // Only the disposable checkout is removed. As with reviewer snapshots,
      // WorktreeManager retains the branch and never deletes unmerged commits.
      await fingerprint(services, root, tree)
      const removed = await runtime.worktree.discard({ worktreeId, confirm: true })
      requireWeb(removed.ok, '清理集成工作树失败，请在主机检查。')
    }
  }
}
