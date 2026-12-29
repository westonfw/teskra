import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { IpcResult, WebApi, WebJob, WebJobPart } from '@teskra/contracts'
import { createCliAgentAdapter } from '../agents/adapters/cli-agent-adapter'
import * as fakeAdapter from '../agents/adapters/fake-agent-adapter'
import { FAKE_AGENT } from '../agents/definitions/fake'
import { unwrap } from './common'
import { createCommandRunner, startWebHost } from './host'

const agent = FAKE_AGENT.id
const script = fileURLToPath(new URL('../../../../../tools/fake-agent.js', import.meta.url))

// Supply scenarios at launch because criterion IDs are allocated by the runtime.
// The real CLI, PTY, handoff collector, Git operations and workflow still run.
function installScenarios(root: string, plan?: WebJobPart[] | 'malformed') {
  vi.spyOn(fakeAdapter, 'createFakeAgentAdapter').mockImplementation((options) =>
    createCliAgentAdapter({
      ...options,
      definition: FAKE_AGENT,
      baseArgs: [script],
      buildLaunch(request) {
        function launch(scenario: unknown) {
          const path = join(root, request.runId + '.json')
          writeFileSync(path, JSON.stringify(scenario))
          return { args: ['--scenario-file', path] }
        }
        if (plan) {
          const proposal = plan
          plan = undefined
          return proposal === 'malformed'
            ? { args: ['--scenario', 'bad-handoff'] }
            : launch({ handoff: { type: 'analysis', summary: JSON.stringify(proposal) } })
        }
        const targetRunId = request.environment?.['TESKRA_REVIEW_TARGET_RUN_ID']
        const scenario = targetRunId
          ? {
              handoff: {
                type: 'review',
                summary: 'Checked result',
                targetRunId,
                findings: [],
                criterionScores: Array.from(
                  (request.prompt ?? '').matchAll(/^- \[([^\]]+)\] /gm),
                  ([, criterionId]) => ({ criterionId, result: 'pass' }),
                ),
              },
            }
          : {
              writeFile: 'result.txt',
              writeContents: 'isolated change\n',
              handoff: { type: 'implementation', summary: 'Created result.txt' },
            }
        return launch(scenario)
      },
    }),
  )
}

async function loopbackOrigin() {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const addr = socket.address()
  socket.close()
  await once(socket, 'close')
  if (!addr || typeof addr === 'string') throw new Error('Missing loopback address')
  return 'http://127.0.0.1:' + String(addr.port)
}

function client(origin: string) {
  let cookie = ''
  return async <K extends keyof WebApi>(method: K, body: WebApi[K]['request']) => {
    const response = await fetch(origin + '/api/' + method, {
      method: 'POST',
      headers: {
        Origin: origin,
        Cookie: cookie,
        'Content-Type': 'application/json',
        'X-Teskra-Version': '1',
      },
      body: JSON.stringify(body),
    })
    if (method === 'pair') cookie = response.headers.get('set-cookie')?.split(';')[0] ?? ''
    const result = (await response.json()) as IpcResult<WebApi[K]['response']>
    if (!result.ok) throw new Error(String(response.status) + ' ' + result.error.message)
    return result.data
  }
}

async function fixture(mode: 'task' | 'team', plan?: WebJobPart[]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teskra-jobs-')))
  let host: Awaited<ReturnType<typeof startWebHost>> | undefined = undefined
  onTestFinished(async () => {
    try {
      await host?.close()
    } finally {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      await rm(root, { recursive: true, force: true, maxRetries: 8 })
    }
  })
  const home = join(root, 'home')
  vi.stubEnv('HOME', root)
  vi.stubEnv('USERPROFILE', root)
  vi.stubEnv('TESKRA_HOME', home)
  installScenarios(root, mode === 'team' ? (plan ?? 'malformed') : undefined)
  const commands = createCommandRunner()
  async function git(cwd: string, ...args: string[]) {
    const result = unwrap(await commands.run({ command: 'git', cwd, args, timeoutMs: 10000 }))
    expect(result.exitCode, result.stderr).toBe(0)
    return result.stdout.trim()
  }
  const repo = join(root, 'repo')
  const workspaces = mode === 'task' ? [repo, join(root, 'other')] : [repo]
  for (const cwd of workspaces) {
    await mkdir(cwd)
    await git(cwd, 'init', '-b', 'main')
    await git(cwd, 'config', 'user.name', 'Fixture')
    await git(cwd, 'config', 'user.email', 'fixture@example.invalid')
    await git(cwd, 'commit', '--allow-empty', '-m', 'base')
  }
  const origin = await loopbackOrigin()
  host = await startWebHost({
    origin,
    home,
    workspaces,
    trust: true,
    assets: join(root, 'assets'),
    agentPaths: { [agent]: process.execPath },
    testProvider: {
      agent: {
        agentType: agent,
        name: FAKE_AGENT.name,
        command: process.execPath,
        args: [],
        protocol: 'codex',
        canSteer: false,
      },
      async open() {
        throw new Error('Web jobs must use the workflow runtime')
      },
    },
  })
  const post = client(origin)
  const read = client(origin)
  const snapshot = await post('pair', { code: host.pair('control') })
  await read('pair', { code: host.pair('read') })
  const workspaceId = snapshot.workspaces[0]!.id
  const request: WebApi['jobCreate']['request'] = {
    workspaceId,
    operationId: 'create-job',
    mode,
    goal: 'Add a result file',
    criteria: ['Result exists'],
    workers: [agent],
    reviewers: [agent],
    ...(mode === 'team' && { leader: agent }),
    testCommand: 'git show HEAD:result.txt',
    maxRounds: 1,
  }
  async function settled(id: string, status: WebJob['status']) {
    const job = await vi.waitUntil(
      async () => {
        const jobs = await post('jobList', { workspaceId })
        expect(jobs).toHaveLength(1)
        const job = jobs[0]!
        expect(job.id).toBe(id)
        if (job.status !== 'planning' && job.status !== 'running') return job
      },
      { timeout: 45000, interval: 150 },
    )
    expect(job.status, JSON.stringify(job)).toBe(status)
    return job
  }
  return { post, read, request, settled, snapshot, main: (...args: string[]) => git(repo, ...args) }
}

it('runs an idempotent isolated job and merges the reviewed diff only after confirmation', async () => {
  const { post, read, request, settled, snapshot, main } = await fixture('task')
  const initial = await main('rev-parse', 'HEAD')
  await expect(read('jobCreate', request)).rejects.toThrow(/^403 /)
  const [first, retry] = await Promise.all([post('jobCreate', request), post('jobCreate', request)])
  expect(retry.id).toBe(first.id)
  await expect(post('jobCreate', { ...request, goal: 'Different intent' })).rejects.toThrow(/^400 /)
  const job = await settled(first.id, 'passed')
  expect(job.parts).toMatchObject([{ status: 'passed', worker: agent }])
  expect(job.parts[0]!.steps.filter((s) => s.status === 'completed').map((s) => s.nodeId)).toEqual(
    expect.arrayContaining(['implement', 'test-implement', 'review-implement', 'gate-implement']),
  )
  const other = { workspaceId: snapshot.workspaces[1]!.id }
  expect(await post('jobList', other)).toEqual([])
  const part = { workspaceId: request.workspaceId, id: job.id, index: 0 }
  await expect(post('jobDetail', { ...part, ...other })).rejects.toThrow(/^400 /)
  const detail = await post('jobDetail', part)
  expect(detail.diff).toContain('+isolated change')
  expect(detail.scores).toMatchObject([{ description: request.criteria[0], result: 'pass' }])
  expect(detail.checks.length).toBeGreaterThan(0)
  expect(detail.checks.some((check) => check.outcome === 'failed')).toBe(false)
  expect(await read('jobList', { workspaceId: job.workspaceId })).toMatchObject([{ id: job.id }])
  expect((await read('jobDetail', part)).diff).toBe(detail.diff)
  expect(detail.token).toBeTruthy()
  const merge = { ...part, version: job.version, token: detail.token!, confirm: true as const }
  await expect(read('jobMerge', merge)).rejects.toThrow(/^403 /)
  await expect(post('jobMerge', { ...merge, ...other })).rejects.toThrow(/^400 /)
  await expect(post('jobMerge', { ...merge, version: job.version + 1 })).rejects.toThrow(/^400 /)
  await expect(post('jobMerge', { ...merge, token: 'unrelated' })).rejects.toThrow(/^400 /)
  expect(await main('rev-parse', 'HEAD')).toBe(initial)
  expect(await main('status', '--porcelain')).toBe('')
  expect(await post('jobMerge', merge)).toMatchObject({
    status: 'merged',
    parts: [{ status: 'merged' }],
  })
  expect(await main('show', 'HEAD:result.txt')).toBe('isolated change')
  expect((await post('jobCreate', request)).id).toBe(first.id)
  await settled(first.id, 'merged')
}, 90000)

it('pauses after an invalid leader handoff and runs only the manually confirmed team plan', async () => {
  const { post, read, request, settled, main } = await fixture('team')
  const created = await post('jobCreate', request)
  const draft = await settled(created.id, 'planned')
  expect(draft.parts).toEqual([])
  expect(draft.message).toBeTruthy()
  const part = {
    title: 'Edited task',
    instruction: 'Write result.txt',
    worker: agent,
    criteria: ['Check result.txt'],
  }
  const start = {
    workspaceId: request.workspaceId,
    id: draft.id,
    version: draft.version,
    parts: [part, { ...part, title: 'Second task', criteria: ['Check the second result'] }],
  }
  await expect(read('jobStart', start)).rejects.toThrow(/^403 /)
  await expect(post('jobStart', { ...start, version: draft.version + 1 })).rejects.toThrow(/^400 /)
  await expect(
    post('jobStart', { ...start, parts: [{ ...part, worker: 'unexpected' }] }),
  ).rejects.toThrow(/^400 /)
  await post('jobStart', start)
  await expect(post('jobStart', start)).rejects.toThrow(/^400 /)
  const job = await settled(draft.id, 'passed')
  expect(job.parts).toMatchObject(start.parts.map((p) => ({ ...p, status: 'passed' })))
  for (const key of ['taskId', 'runId', 'branch'] as const) {
    expect(job.parts[0]![key]).toBeTruthy()
    expect(job.parts[1]![key]).toBeTruthy()
    expect(job.parts[0]![key]).not.toBe(job.parts[1]![key])
  }
  expect(await main('log', '-1', '--format=%s')).toBe('base')
}, 90000)

it('waits for plan approval and rejects an old merge token after the base branch advances', async () => {
  const parts = [
    {
      title: 'Proposed task',
      instruction: 'Create result.txt',
      worker: agent,
      criteria: ['File contains the expected result'],
    },
  ]
  const { post, request, settled, main } = await fixture('team', parts)
  const { workspaceId, id } = await post('jobCreate', request)
  const draft = await settled(id, 'planned')
  expect(draft.parts).toMatchObject([{ ...parts[0], status: 'queued' }])
  expect(draft.parts[0]!.taskId).toBeUndefined()
  await post('jobStart', { workspaceId, id, version: draft.version, parts })
  const { version } = await settled(id, 'passed')
  const part = { workspaceId, id, index: 0 }
  const { token } = await post('jobDetail', part)
  expect(token).toBeTruthy()
  await main('commit', '--allow-empty', '-m', 'advance base')
  const head = await main('rev-parse', 'HEAD')
  await expect(
    post('jobMerge', { ...part, version, token: token!, confirm: true }),
  ).rejects.toThrow(/^400 /)
  expect(await main('rev-parse', 'HEAD')).toBe(head)
  expect((await post('jobDetail', part)).token).not.toBe(token)
  await settled(id, 'passed')
}, 90000)

it('rejects command chains and refuses delivery after a failed test', async () => {
  const { post, request, settled } = await fixture('task')
  await expect(
    post('jobCreate', { ...request, testCommand: 'git --version && git status' }),
  ).rejects.toThrow(/^400 /)
  const first = await post('jobCreate', { ...request, testCommand: 'git show HEAD:missing-file' })
  const job = await settled(first.id, 'failed')
  expect(job.parts[0]?.steps).toMatchObject([
    { nodeId: 'implement', status: 'completed' },
    { nodeId: 'test-implement', status: 'failed', note: expect.stringContaining('退出码') },
    { nodeId: 'review-implement', status: 'skipped' },
    { nodeId: 'gate-implement', status: 'skipped' },
  ])
  const part = { workspaceId: request.workspaceId, id: first.id, index: 0 }
  expect((await post('jobDetail', part)).token).toBeUndefined()
  await expect(
    post('jobMerge', { ...part, version: job.version, token: 'invalid', confirm: true }),
  ).rejects.toThrow(/^400 /)
}, 60000)

it('accepts cancellation during startup without letting a late completion overwrite it', async () => {
  const { post, read, request } = await fixture('task')
  const first = await post('jobCreate', request)
  const cancel = { workspaceId: request.workspaceId, id: first.id, version: first.version }
  await expect(read('jobCancel', cancel)).rejects.toThrow(/^403 /)
  expect((await post('jobCancel', cancel)).status).toBe('cancelled')
  await expect(post('jobCancel', cancel)).rejects.toThrow(/^400 /)
  expect((await post('jobCreate', request)).parts[0]?.status).toBe('cancelled')
}, 60000)
