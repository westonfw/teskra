import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IpcResult } from '@teskra/contracts'
import { FAKE_AGENT } from '../agents/definitions/fake'
import { createTeskraPaths } from '../paths'
import { createCommandRunner } from '../process/command-runner'
import { hostWorkspaceRef } from '../workspace/runtime'
import { composeTeskraRuntime, type RuntimeServices } from './compose'
import type { TeskraRuntime } from './facade'

function unwrap<T>(result: IpcResult<T>): T {
  if (!result.ok) throw new Error(result.error.message)
  return result.data
}
let home: string
let runtime: TeskraRuntime
let services: RuntimeServices
afterEach(async () => {
  await runtime?.dispose()
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

async function fixture() {
  home = mkdtempSync(join(tmpdir(), 'teskra-full-'))
  const repo = join(home, 'repo')
  mkdirSync(repo)
  const commands = createCommandRunner()
  const git = async (cwd: string, ...args: string[]) => {
    const result = unwrap(await commands.run({ command: 'git', cwd, args, timeoutMs: 10000 }))
    expect(result.exitCode, result.stderr).toBe(0)
    return result.stdout.trim()
  }
  await git(repo, 'init', '-b', 'main')
  await git(repo, 'config', 'user.name', 'Workflow Test')
  await git(repo, 'config', 'user.email', 'workflow@example.invalid')
  await git(repo, 'commit', '--allow-empty', '-m', 'base')
  const script = join(home, 'fixture.cjs')
  runtime = unwrap(
    await composeTeskraRuntime({
      paths: createTeskraPaths({ TESKRA_HOME: home }),
      initializeLogs: false,
      includeDevelopmentAgents: true,
      fakeAgentScriptPath: script,
      onServices: (s) => {
        services = s
      },
    }),
  )
  const workspaceId = unwrap(
    runtime.workspace.create({
      name: 'Test',
      runtime: hostWorkspaceRef(),
      path: repo,
      gitRoot: repo,
    }),
  ).id
  unwrap(runtime.workspace.updateTrust({ id: workspaceId, trustLevel: 'trusted' }))
  unwrap(
    runtime.agent.setExecutableOverride({
      agentId: FAKE_AGENT.id,
      runtime: hostWorkspaceRef(),
      path: process.execPath,
    }),
  )
  const taskId = unwrap(
    runtime.task.create({
      workspaceId,
      title: 'Implement a feature',
      description: 'Keep the fixture isolated.',
    }),
  ).id
  const setId = unwrap(runtime.criteria.createSet({ taskId })).set.id
  const criterionId = unwrap(
    runtime.criteria.addCriterion({ setId, description: 'Result contains the fix' }),
  ).id
  unwrap(runtime.criteria.confirmSet({ setId }))
  const request = {
    workspaceId,
    taskId,
    implementer: FAKE_AGENT.id,
    reviewers: [FAKE_AGENT.id],
    testCommand: 'git show HEAD:result.txt',
    policy: { maxTotalRounds: 2, maxRoundsPerCriteriaVersion: 2 },
  }
  return { git, script, criterionId, repo, request }
}

describe('Full workflow through the composed runtime', () => {
  it.each([true, false])(
    'publishes fixes before testing and gates on this round (score supplied %s)',
    async (supplied) => {
      const { git, script, criterionId, repo, request } = await fixture()
      writeFileSync(
        script,
        `
      const fs=require('node:fs')
      const {TESKRA_RUN_ID:runId,TESKRA_HANDOFF_PATH:path,TESKRA_REVIEW_TARGET_RUN_ID:targetRunId}=process.env
      const file='result.txt'
      let handoff
      if (targetRunId) {
        const ok=fs.readFileSync(file,'utf8')==='fixed'
        handoff={runId,targetRunId,type:'review',summary:'Checked result',findings:ok?[]:[{severity:'high',title:'Correct the initial value',file}],
          criterionScores:ok && !${String(supplied)} ? undefined : [{criterionId:${JSON.stringify(criterionId)},result:ok||!${String(supplied)}?'pass':'fail'}]}
      } else {
        const summary=fs.existsSync(file)?'fixed':'initial'
        fs.writeFileSync(file,summary)
        handoff={runId,type:'implementation',summary}
      }
      fs.writeFileSync(path,JSON.stringify(handoff))
    `,
      )
      const result = unwrap(
        await runtime.workflow.startFullWorkflow({
          ...request,
          ...(supplied && { allowWorktreeEdits: true as const }),
        }),
      )
      const summary = unwrap(await runtime.workflow.runSummary({ runId: result.run.id }))
      const agents = unwrap(runtime.agent.list({ taskId: request.taskId }))
      expect(
        result.stopReason,
        JSON.stringify(summary.steps.map((s) => [s.iteration, s.nodeId, s.status, s.result])),
      ).toBe(supplied ? 'passed' : 'max_rounds_per_criteria_version')
      expect(summary.criteriaOutcome).toBe(supplied ? 'pass' : 'unknown')
      expect(result.rounds).toBe(2)
      for (const agent of agents.filter((a) => a.role === 'implementer' || a.role === 'fixer'))
        expect(agent.approvalMode).toBe(supplied ? 'safe-auto' : 'manual')
      for (const agent of agents.filter((a) => a.role === 'reviewer')) {
        expect(agent.approvalMode).not.toBe('safe-auto')
        expect(agent.prompt).toContain(
          JSON.stringify({ runId: agent.id, targetRunId: result.worktree.runId, type: 'review' }),
        )
      }
      expect(agents.find((a) => a.role === 'implementer')?.prompt).toContain(
        'Keep the fixture isolated.',
      )
      expect(agents.find((a) => a.role === 'fixer')?.prompt).toContain('Correct the initial value')
      expect(agents.find((a) => a.role === 'reviewer')?.prompt).toContain(criterionId)
      expect(agents.find((a) => a.role === 'reviewer')?.prompt).toContain(
        'base branch "main" through HEAD',
      )
      expect(agents.some((a) => a.role === 'reviewer' && a.prompt?.includes('fixed'))).toBe(true)
      expect(await git(result.worktree.path, 'show', 'HEAD:result.txt')).toBe('fixed')
      expect(await git(result.worktree.path, 'status', '--porcelain')).toBe('')
      expect(existsSync(join(repo, 'result.txt'))).toBe(false)
    },
    30000,
  )

  it.each([
    'command failure',
    'degraded failure',
    'missing failure',
    'legacy failure',
    'review failure',
    'stale',
    'skip',
  ])(
    'treats reported commands as data and checks only current test evidence (%s)',
    async (scenario) => {
      const { script, criterionId, request, git, repo } = await fixture()
      if (scenario === 'review failure') {
        const prompts = join(repo, '.teskra', 'prompts')
        mkdirSync(prompts, { recursive: true })
        writeFileSync(join(prompts, 'fix.md'), 'Custom fix without handoff placeholder')
        writeFileSync(join(prompts, 'review.md'), 'Custom review without handoff placeholder')
        await git(repo, 'add', '--force', '.teskra/prompts')
        await git(repo, 'commit', '-m', 'Custom templates')
      }
      const testStrategy = scenario === 'skip' ? 'skip' : 'auto'
      writeFileSync(
        script,
        `
        const fs=require('node:fs')
        const {TESKRA_RUN_ID:runId,TESKRA_HANDOFF_PATH:path,TESKRA_REVIEW_TARGET_RUN_ID:targetRunId}=process.env
        const scenario=${JSON.stringify(scenario)}
        const file='owner.txt'
        let handoff
        if(targetRunId){
          const owner=fs.readFileSync(file,'utf8')
          const fail=['review failure','missing failure'].includes(scenario)&&targetRunId===owner
          handoff={runId,targetRunId,type:'review',summary:'Verified changed files',findings:[],
            criterionScores:[{criterionId:${JSON.stringify(criterionId)},result:'pass'}],
            testVerification:{runId:scenario==='stale'?'wrong-run':owner,verdict:fail?'fail':'pass',reason:fail?'wrong test selection':'verified'}}
        }else{
          const first=!fs.existsSync(file)
          fs.writeFileSync(file,runId)
          if(scenario==='missing failure'&&first){
            console.log('PRIVATE_BROKEN_SUMMARY')
            return
          }
          const fail=['command failure','degraded failure'].includes(scenario)&&first
          handoff={runId,type:'implementation',summary:'Implemented',
            tests:scenario==='legacy failure'&&first?[{name:'fixture',passed:false,detail:'legacy validation error'}]:[],
            testReport:{commands:[{command:'git tag never-execute-reported-commands',exitCode:fail?1:0,detail:fail?'failed parsing result':'1 test passed'}],uncovered:[]}}
          if (scenario==='degraded failure'&&first){
            delete handoff.testReport.uncovered
            handoff.summary='PRIVATE_BROKEN_SUMMARY'
          }
        }
        fs.writeFileSync(path,JSON.stringify(handoff))
      `,
      )
      const result = unwrap(
        await runtime.workflow.startFullWorkflow({
          workspaceId: request.workspaceId,
          taskId: request.taskId,
          implementer: request.implementer,
          reviewers: request.reviewers,
          policy: request.policy,
          testStrategy,
        }),
      )
      const summary = unwrap(await runtime.workflow.runSummary({ runId: result.run.id }))
      expect(result.stopReason).toBe('passed')
      const retry = scenario.endsWith('failure')
      expect(result.rounds).toBe(retry ? 2 : 1)
      expect(summary.steps.some((s) => s.nodeType === 'shell')).toBe(false)
      expect(await git(result.worktree.path, 'tag', '--list')).toBe('')
      const agents = unwrap(runtime.agent.list({ taskId: request.taskId }))
      const prompts = agents.filter((a) => a.role === 'reviewer').map((a) => a.prompt)
      const panel = summary.steps.find(
        (s) =>
          s.nodeType === 'review-panel' &&
          s.status === 'completed' &&
          s.iteration === result.rounds - 1,
      )
      if (scenario === 'skip') {
        expect(prompts[0]).toContain('skipped automatic tests')
        expect(panel?.result?.['testVerdict']).toBeUndefined()
        return
      }
      expect(prompts.every((p) => p?.includes('testVerification'))).toBe(true)
      expect(agents.find((a) => a.role === 'implementer')?.prompt).toContain('testReport')
      expect(panel?.result?.['testVerdict']).toBe(scenario === 'stale' ? 'unknown' : 'pass')
      if (retry) {
        const fix = agents.find((a) => a.role === 'fixer')
        expect(fix?.prompt).toContain('testReport')
        expect(fix?.prompt).not.toContain('PRIVATE_BROKEN_SUMMARY')
        expect(prompts.join('')).not.toContain('PRIVATE_BROKEN_SUMMARY')
        if (scenario === 'review failure') {
          expect(fix?.prompt).toContain('Custom fix')
          expect(prompts[0]).toContain('Custom review')
        }
        const reasons: Record<string, string> = {
          'command failure': 'failed parsing result',
          'legacy failure': 'legacy validation error',
          'degraded failure': '重新提交完整报告',
          'review failure': 'wrong test selection',
          'missing failure': 'wrong test selection',
        }
        expect(fix?.prompt).toContain(reasons[scenario])
        expect(prompts.some((p) => p?.includes(fix!.id))).toBe(true)
      }
    },
    30000,
  )

  it('routes cancellation to the engine driving the child process', async () => {
    const { script, request } = await fixture()
    writeFileSync(script, 'setInterval(()=>{},1000)')
    const started = runtime.workflow.startFullWorkflow(request)
    await vi.waitFor(
      () =>
        expect(unwrap(runtime.agent.list({ taskId: request.taskId }))).toContainEqual(
          expect.objectContaining({ status: 'running' }),
        ),
      { timeout: 10000 },
    )
    const runId = unwrap(runtime.workflow.listRuns({ taskId: request.taskId }))[0]!.id
    unwrap(await runtime.workflow.cancelRun({ runId }))
    expect(unwrap(await started).stopReason).toBe('cancelled')
    expect(unwrap(runtime.agent.list({ taskId: request.taskId }))).toMatchObject([
      { status: 'cancelled' },
    ])
  }, 20000)

  it('drains an in-flight worktree creation on repeated web shutdown', async () => {
    const { script, request, repo, git } = await fixture()
    writeFileSync(script, 'setInterval(()=>{},1000)')
    const started = runtime.workflow.startFullWorkflow(request)
    await Promise.all([services.stopWebExecutions(), services.stopWebExecutions()])
    expect(await started).toMatchObject({
      ok: false,
      error: { messageKey: 'errorMessage.shuttingDown' },
    })
    expect(unwrap(runtime.agent.list({ taskId: request.taskId }))).toEqual([])
    expect(await git(repo, 'worktree', 'list', '--porcelain')).not.toContain('refs/heads/agent/')
  }, 20000)

  it('drains a reviewer snapshot still being created during web shutdown', async () => {
    const { script, request, repo, git } = await fixture()
    writeFileSync(
      script,
      `
      if (process.env.TESKRA_REVIEW_TARGET_RUN_ID) setInterval(()=>{},1000)
      else require('node:fs').writeFileSync('result.txt','initial')
    `,
    )
    const panel = new Promise<void>((resolve) => {
      runtime.events.subscribe('review.panel_updated', ({ status }) => {
        if (status === 'running') resolve()
      })
    })
    const started = runtime.workflow.startFullWorkflow(request)
    await panel
    await services.stopWebExecutions()
    expect(unwrap(await started).stopReason).toBe('cancelled')
    expect(unwrap(runtime.agent.list({ taskId: request.taskId }))).toMatchObject([
      { role: 'implementer', status: 'completed' },
    ])
    expect(
      (await git(repo, 'worktree', 'list', '--porcelain')).match(/refs\/heads\/agent\//gu),
    ).toHaveLength(1)
  }, 20000)

  it('sends failed test details to the fixer and skips review when tests fail', async () => {
    const { script, request } = await fixture()
    writeFileSync(script, `require('node:fs').writeFileSync('result.txt','broken')`)
    const result = unwrap(
      await runtime.workflow.startFullWorkflow({
        ...request,
        testCommand: 'git show HEAD:missing-file',
      }),
    )
    const agents = unwrap(runtime.agent.list({ taskId: request.taskId }))
    expect(result.stopReason).toBe('max_rounds_per_criteria_version')
    expect(agents.some((a) => a.role === 'reviewer')).toBe(false)
    expect(agents.find((a) => a.role === 'fixer')?.prompt).toContain('git show HEAD:missing-file')
  }, 20000)
})
