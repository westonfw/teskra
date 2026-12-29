import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { FAKE_AGENT } from '@teskra/runtime/agents/definitions/fake'
import { createTeskraPaths } from '@teskra/runtime/paths'
import { createCommandRunner } from '@teskra/runtime/process/command-runner'
import { composeTeskraRuntime, type RuntimeServices } from '@teskra/runtime/runtime/compose'
import { hostWorkspaceRef } from '@teskra/runtime/workspace/runtime'
import { unwrap } from './common'
import { runTeamIntegration } from './job-integration'

async function fixture(conflict = false) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'teskra-integration-')))
  const repo = join(home, 'repo')
  mkdirSync(repo)
  const commands = createCommandRunner()
  const git = async (...args: string[]) => {
    const r = unwrap(await commands.run({ command: 'git', cwd: repo, args, timeoutMs: 10000 }))
    expect(r.exitCode, r.stderr).toBe(0)
    return r.stdout.trim()
  }
  await git('init', '-b', 'main')
  await git('config', 'user.name', 'Integration fixture')
  await git('config', 'user.email', 'test@example.invalid')
  await git('config', 'commit.gpgsign', 'false')
  await git('commit', '--allow-empty', '-m', 'base')
  const baseHead = await git('rev-parse', 'HEAD')
  const heads: string[] = []
  for (const name of ['api', 'client']) {
    await git('checkout', '-b', name, 'main')
    const file = conflict ? 'both' : name
    writeFileSync(join(repo, file), name)
    await git('add', file)
    await git('commit', '-m', name)
    heads.push(await git('rev-parse', 'HEAD'))
  }
  await git('checkout', 'main')
  const script = join(home, 'tester.cjs')
  let services!: RuntimeServices
  const runtime = unwrap(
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
  onTestFinished(async () => {
    await runtime.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 8 })
  })
  const workspaceId = unwrap(
    runtime.workspace.create({
      name: 'Test',
      runtime: hostWorkspaceRef(),
      path: repo,
      gitRoot: repo,
    }),
  ).id
  const root = unwrap(runtime.workspace.updateTrust({ id: workspaceId, trustLevel: 'trusted' }))
  unwrap(
    runtime.agent.setExecutableOverride({
      agentId: FAKE_AGENT.id,
      runtime: hostWorkspaceRef(),
      path: process.execPath,
    }),
  )
  const taskId = unwrap(runtime.task.create({ workspaceId, title: 'Test combined branches' })).id
  const cancel = new AbortController()
  const input = {
    taskId,
    leader: FAKE_AGENT.id,
    goal: 'API and UI must work together',
    criteria: ['Check all files'],
    baseBranch: 'main',
    heads,
    signal: cancel.signal,
  }
  const run = () => runTeamIntegration(runtime, services, root, input)
  const list = () => unwrap(runtime.agent.list({ taskId }))
  const trees = async () => unwrap(await runtime.worktree.list({ workspaceId }))
  return { repo, git, script, input, run, cancel, baseHead, list, trees }
}

it('checks pinned commits together, reads only the handoff, and never applies the reported command', async () => {
  const { repo, git, script, input, run, baseHead, trees } = await fixture()
  writeFileSync(
    script,
    `
    const fs=require('node:fs')
    const {TESKRA_RUN_ID:runId,TESKRA_HANDOFF_PATH:path}=process.env
    const ok=['api','client'].every(name=>fs.readFileSync(name,'utf8')===name)
    console.log(JSON.stringify({runId,type:'test',summary:'ignored'}))
    fs.writeFileSync(path,JSON.stringify({runId,type:'test',summary:'Combined checks',testReport:{
      commands:[{command:'git tag should-not-run',exitCode:ok?0:1,detail:'No secrets ghp_placeholder'}],uncovered:[]
    }}))
  `,
  )
  const result = await run()
  expect(result).toMatchObject({
    baseHead,
    summary: 'Combined checks',
    report: { commands: [{ exitCode: 0, detail: 'No secrets [redacted]' }] },
  })
  expect(await git('tag')).toBe('')
  expect(await git('rev-parse', 'HEAD')).toBe(baseHead)
  expect(await git('status', '--porcelain')).toBe('')
  expect(existsSync(join(repo, 'api'))).toBe(false)
  expect((await git('rev-parse', 'api', 'client')).split(/\r?\n/u)).toEqual(input.heads)
  expect(await trees()).toMatchObject([{ state: 'discarded', runId: result.runId }])
}, 30000)

it('fails closed on conflict and invalid commit inputs without launching a tester', async () => {
  const { git, run, input, list, baseHead, trees } = await fixture(true)
  input.heads.push('--no-verify')
  await expect(run()).rejects.toThrow()
  expect(await trees()).toEqual([])
  input.heads.pop()
  await expect(run()).rejects.toThrow('冲突')
  expect(list()).toEqual([])
  expect(await git('rev-parse', 'HEAD')).toBe(baseHead)
  expect(await trees()).toMatchObject([{ state: 'discarded' }])
}, 30000)

it('never accepts a missing report or a changed integration tree', async () => {
  const { run, script } = await fixture()
  writeFileSync(script, 'console.log("all tests passed")')
  expect((await run()).report).toBeUndefined()
  writeFileSync(script, "require('node:fs').writeFileSync('api','modified')")
  await expect(run()).rejects.toThrow('发生变化')
}, 30000)

it('cancels an active tester and disposes of its isolated checkout', async () => {
  const { run, script, list, trees, cancel } = await fixture()
  writeFileSync(script, 'setInterval(()=>{},1000)')
  const settled = expect(run()).rejects.toThrow('已取消')
  await vi.waitFor(() => expect(list()[0]?.status).toBe('running'), { timeout: 15000 })
  cancel.abort()
  await settled
  expect(list()[0]?.status).toBe('cancelled')
  expect(await trees()).toMatchObject([{ state: 'discarded' }])
}, 30000)

it('blocks explicit failures even if the new report claims success', async () => {
  const { run, script } = await fixture()
  for (const details of [
    { type: 'blocker' },
    { blockers: ['Cannot access service'] },
    { tests: [{ name: 'combined cases', passed: false }] },
    { commandsRun: [{ command: 'npm test', exitCode: 1 }] },
  ]) {
    writeFileSync(
      script,
      `
      const {TESKRA_RUN_ID:runId,TESKRA_HANDOFF_PATH:path}=process.env
      require('node:fs').writeFileSync(path,JSON.stringify({
        runId,type:'test',summary:'done',testReport:{
          commands:[{command:'npm test',exitCode:0,detail:'ok'}],uncovered:[]
        },...${JSON.stringify(details)}
      }))
    `,
    )
    await expect(run()).rejects.toThrow('失败或存在阻塞')
  }
}, 30000)
