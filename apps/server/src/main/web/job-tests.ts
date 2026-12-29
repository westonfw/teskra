import {
  type AgentTestReport,
  type TestStrategy,
  type WebJobSpec,
  type WebJobTest,
  type WorkflowRunDetail,
} from '@teskra/contracts'
import { implementationTestFailure, matchingHandoff } from '@teskra/runtime/workflows/test-strategy'
import { redactSecrets } from '@teskra/runtime/redact'
import type { TeskraRuntime } from '@teskra/runtime/runtime/facade'
import { unwrap } from './common'

// Version 024 records predate the switch and always have a user-supplied command.
export function strategy(spec: WebJobSpec): TestStrategy {
  return spec.testStrategy ?? (spec.testCommand === undefined ? 'auto' : 'command')
}

function clean(text: string, limit = 1024) {
  const safe = String(redactSecrets(text))
  // Commands and failure messages can also include local configuration values.
  if (
    /(?:\bBearer\s+|(?:token|key|password|passwd|secret|authorization|credential)["']?\s*[:= ]\s*\S|:\/\/[^\s/]+:[^\s/]+@)/iu.test(
      safe,
    )
  )
    return '[已隐藏敏感内容]'
  return (
    safe
      .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
      .trim()
      .slice(0, limit) || '[空]'
  )
}

export function evidence(
  round: number,
  report: AgentTestReport | undefined,
  verification:
    { role: 'integration' } | { role: 'implementation'; verdict: unknown; failed: boolean },
  summary?: string,
): WebJobTest {
  const commands = (report?.commands ?? []).map(({ command, exitCode, detail }) => ({
    command: clean(command),
    exitCode,
    detail: clean(detail),
  }))
  const uncovered = (report?.uncovered ?? []).map((line) => clean(line, 500))
  const failed = verification.role === 'implementation' && verification.failed
  if (
    failed ||
    (verification.role === 'implementation' && verification.verdict === 'fail') ||
    commands.some((c) => c.exitCode !== 0)
  ) {
    return {
      round,
      commands,
      uncovered,
      outcome: 'failed',
      summary:
        commands.find((c) => c.exitCode !== 0)?.detail ??
        (failed ? '开发或测试失败。' : summary ? clean(summary) : '评审指出测试未通过。'),
    }
  }
  const reason = !commands.length
    ? '没有本轮可核对的测试命令和结果。'
    : uncovered.length
      ? '还有未覆盖的范围。'
      : verification.role === 'implementation' && verification.verdict !== 'pass'
        ? '评审未能独立核实本轮测试。'
        : undefined
  return {
    round,
    commands,
    uncovered,
    outcome: reason ? 'unverified' : 'passed',
    summary:
      [reason, summary ? clean(summary) : undefined].filter(Boolean).join(' ') ||
      (verification.role === 'integration'
        ? '负责人报告集成测试通过。'
        : '执行者报告测试通过，评审已核实。'),
  }
}

export function collectTests(
  runtime: TeskraRuntime,
  detail: WorkflowRunDetail,
  spec: WebJobSpec,
): WebJobTest[] {
  const mode = strategy(spec)
  const tests: WebJobTest[] = []
  for (const step of detail.steps
    .filter((s) => s.nodeType === 'agent' && s.status !== 'skipped')
    .sort((a, b) => a.iteration - b.iteration)) {
    const round = step.iteration + 1
    const steps = detail.steps.filter(
      (s) => s.iteration === step.iteration && s.status !== 'skipped',
    )
    const empty = { round, commands: [], uncovered: [] }
    if (mode === 'skip') {
      tests.push({ ...empty, outcome: 'skipped', summary: '已按任务设置跳过自动测试。' })
      continue
    }
    if (mode === 'command') {
      const shell = steps.find((s) => s.nodeType === 'shell')
      const code = shell?.result?.['exitCode']
      const ok = shell?.status === 'completed' && code === 0
      const summary = ok
        ? '指定测试命令执行成功。'
        : shell?.result?.['timedOut']
          ? '测试命令执行超时。'
          : typeof code === 'number'
            ? '测试命令执行失败。'
            : '未取得测试命令的退出码。'
      tests.push({
        ...empty,
        outcome: ok ? 'passed' : 'failed',
        summary,
        commands:
          typeof code === 'number' && spec.testCommand
            ? [{ command: clean(spec.testCommand), exitCode: code, detail: summary }]
            : [],
      })
      continue
    }
    // Only the current implementer/fixer can report its round, never a previous
    // successful task or a fallback extracted from a terminal transcript.
    const id = step.result?.['agentRunId']
    const record = typeof id === 'string' ? unwrap(runtime.handoff.get({ runId: id })) : null
    const handoff =
      typeof id === 'string' ? matchingHandoff(record, id, 'implementation') : undefined
    const failure =
      typeof id === 'string' ? implementationTestFailure(record, id) : '未找到本轮运行记录。'
    const review = steps.find(
      (s) => s.nodeType === 'review-panel' && s.status === 'completed',
    )?.result
    const failed = step.status === 'failed' || !!failure
    const test = evidence(
      round,
      handoff?.testReport,
      { role: 'implementation', verdict: review?.['testVerdict'], failed },
      typeof review?.['testReason'] === 'string' ? review['testReason'] : undefined,
    )
    if (failure && !test.commands.some((c) => c.exitCode !== 0)) test.summary = failure
    tests.push(test)
  }
  return tests
}
