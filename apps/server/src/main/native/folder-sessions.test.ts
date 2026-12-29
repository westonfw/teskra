import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { NativeSession, Workspace } from '@teskra/contracts'
import { CODEX_AGENT } from '@teskra/runtime/agents/definitions/codex'
import { createTeskraPaths } from '@teskra/runtime/paths'
import { composeTeskraRuntime, type RuntimeServices } from '@teskra/runtime/runtime/compose'
import type { TeskraRuntime } from '@teskra/runtime/runtime/facade'
import { unwrap } from '../web/common'
import { createWebReview } from '../web/review'
import { createWebTerminals } from '../web/terminal'
import { hostWorkspaceRef } from '@teskra/runtime/workspace/runtime'
import { createNativeController } from './controller'
import type { openNativeProvider } from './providers'
import type { AgentTarget } from './resources'

const agent: AgentTarget = {
  agentType: CODEX_AGENT.id,
  name: CODEX_AGENT.name,
  protocol: 'codex',
  command: 'fixture-cli',
  args: [],
  canSteer: false,
}
const authorize = () => {}
let root: string
let path: string
let runtime: TeskraRuntime
let services: RuntimeServices
let sessions: ReturnType<typeof createNativeController>
let workspaceId: string
let valid: boolean
const open = vi.fn<typeof openNativeProvider>(async (input) => ({
  providerSessionId: input.providerSessionId ?? randomUUID(),
  canSteer: false,
  async run(text, accept) {
    accept()
    if (text === 'approval') {
      const approved = await input.onApproval({ id: 'request', text: 'confirm' })
      input.onApprovalSettled?.('request', 'accepted')
      if (!approved) return 'interrupted'
    }
    input.onDelta(text)
    return 'completed'
  },
  async steer() {},
  async interrupt() {},
  async close() {},
}))

beforeEach(async () => {
  valid = true
  open.mockClear()
  root = await realpath(await mkdtemp(join(tmpdir(), 'teskra-direct-')))
  path = join(root, '项目')
  await mkdir(path)
  vi.stubEnv('CODEX_HOME', join(root, 'account'))
  vi.stubEnv('TESKRA_HOME', join(root, 'home'))
  runtime = unwrap(
    await composeTeskraRuntime({
      paths: createTeskraPaths(process.env),
      initializeLogs: false,
      onServices: (value) => {
        services = value
      },
    }),
  )
})
afterEach(async () => {
  await sessions?.dispose()
  await runtime?.dispose()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true, maxRetries: 4 })
})

function trust(directory: string, git = false) {
  const opened = unwrap(
    runtime.workspace.open({
      runtime: hostWorkspaceRef(),
      path: directory,
      ...(git && { gitRoot: directory }),
    }),
  )
  return unwrap(runtime.workspace.updateTrust({ id: opened.id, trustLevel: 'trusted' }))
}
function start(git = false, others: Workspace[] = []) {
  const workspace = trust(path, git)
  workspaceId = workspace.id
  sessions = createNativeController(
    services,
    runtime,
    [workspace, ...others],
    () => [agent],
    () => {},
    open,
    undefined,
    () => valid,
  )
  return { workspaceId, agentType: agent.agentType, title: 'first', operationId: 'create' }
}
function send(session: NativeSession) {
  return sessions.command(
    {
      sessionId: session.id,
      epoch: session.epoch,
      operationId: 'next',
      type: 'send',
      text: 'next',
    },
    authorize,
  )
}
async function idle(id = workspaceId) {
  await vi.waitFor(() => expect(sessions.busy(id)).toBe(false), { timeout: 5000 })
}

it('requires explicit folder consent and rechecks project authorization before admission', async () => {
  const input = start()
  await expect(sessions.create(input, authorize)).rejects.toThrow('直接修改主工作区')
  await expect(sessions.create({ ...input, empty: true }, authorize)).rejects.toThrow()
  const pending = sessions.create({ ...input, direct: true }, authorize)
  expect(sessions.busy(workspaceId)).toBe(true)
  valid = false
  await expect(pending).rejects.toThrow('项目目录已变化')
  expect(sessions.busy(workspaceId)).toBe(false)
  expect(sessions.list()).toEqual([])
  expect(open).not.toHaveBeenCalled()
})

it.each([false, true])(
  'serializes direct sessions, approvals and terminals across folders (nested = %s)',
  async (nested) => {
    const subdir = join(path, 'subdir')
    await mkdir(subdir)
    const other = nested ? trust(subdir) : undefined
    const input = { ...start(false, other ? [other] : []), direct: true as const }
    const first = await sessions.create({ ...input, title: 'approval' }, authorize)
    expect(first.direct).toBe(true)
    await vi.waitFor(() => expect(sessions.read(first.id, 0).pendingRequestId).toBe('request'))
    const decision = unwrap(
      services.decisionService.list({ workspaceId, kind: 'native_approval' }),
    )[0]
    expect(decision?.workspaceId).toBe(workspaceId)
    expect(decision?.worktreeId).toBeUndefined()
    const second = await sessions.create(
      { ...input, workspaceId: other?.id ?? workspaceId, operationId: 'other' },
      authorize,
    )
    expect(sessions.get(second.id).queued).toBe(1)
    await expect(sessions.lockTerminal(second)).rejects.toThrow('占用')
    expect(open).toHaveBeenCalledTimes(1)
    await sessions.command(
      {
        sessionId: first.id,
        epoch: first.epoch,
        operationId: 'reply',
        type: 'reply',
        turnId: sessions.get(first.id).turnId!,
        requestId: 'request',
        allow: true,
      },
      authorize,
    )
    await idle()
    await idle(second.workspaceId)
    expect(open.mock.calls.map(([input]) => input.cwd)).toEqual([path, other?.path ?? path])
    expect(unwrap(services.repositories.worktrees.listByWorkspace(workspaceId))).toEqual([])
    const tty = createWebTerminals(
      {
        events: services.events,
        runtimeFor: services.runtimeFor,
        processManager: {
          start(request) {
            expect(request.cwd).toBe(path)
            return {
              ok: true,
              data: { id: request.id, pid: 123, startedAt: new Date().toISOString() },
            }
          },
          write: () => ({ ok: true, data: undefined }),
          async stop(processId) {
            const exit = { processId, exitCode: 0 }
            services.events.emit('process.exited', exit)
            return { ok: true, data: { exit, stage: 'interrupt' } }
          },
        },
      },
      sessions,
    )
    const terminal = { sessionId: first.id, clientId: 'tab' }
    try {
      await tty.handle({ ...terminal, action: 'claim' }, 'device')
      expect(sessions.busy(workspaceId)).toBe(true)
      await expect(sessions.lockTerminal(second)).rejects.toThrow('占用')
      await expect(send(second)).rejects.toThrow('终端')
      await tty.handle({ ...terminal, action: 'release' }, 'device')
      await idle()
    } finally {
      await tty.dispose()
    }
  },
)

it('previews files without Git and pins folder identity across restart, edits and explicit resume', async () => {
  const input = start()
  const session = await sessions.create({ ...input, direct: true }, authorize)
  await idle()
  await sessions.dispose()
  start()
  const current = sessions.get(session.id)
  const review = createWebReview(runtime, services)
  const folder = sessions.tree(current)
  await writeFile(join(path, 'readme.txt'), 'preview')
  const file = await review.files(folder, 'readme.txt')
  expect(file.text).toBe('preview')
  await expect(review.files(folder, '../other')).rejects.toThrow()
  await expect(review.diff(folder)).rejects.toThrow('普通文件夹')
  await expect(
    review.feedback(folder, {
      sessionId: current.id,
      epoch: current.epoch,
      operationId: 'reply',
      version: file.version!,
      path: 'readme.txt',
      line: 1,
      text: 'hello',
    }),
  ).rejects.toThrow('普通文件夹')
  await mkdir(join(path, '.git'))
  await expect(send(current)).rejects.toThrow('Git')
  await rename(path, path + '-old')
  await mkdir(path)
  await expect(sessions.lockTerminal(current)).rejects.toThrow('替换')
  await expect(review.files(folder, '')).rejects.toThrow('替换')
  sessions.store.pause(current.id, current.epoch, 'paused')
  await expect(
    sessions.command(
      {
        type: 'resume',
        sessionId: current.id,
        epoch: current.epoch,
        operationId: 'resume',
      },
      authorize,
    ),
  ).rejects.toThrow('替换')
  expect(open).toHaveBeenCalledTimes(1)
})

it('creates an idempotent empty Git checkout, hides it while archived and resumes on restore', async () => {
  for (const args of [
    ['init', '-b', 'main'],
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'base',
    ],
  ]) {
    const git = unwrap(
      await services.commands.run({ command: 'git', cwd: path, args, timeoutMs: 10000 }),
    )
    expect(git.exitCode).toBe(0)
  }
  const input = start(true)
  await expect(sessions.create({ ...input, direct: true }, authorize)).rejects.toThrow('Git')
  const empty = { ...input, empty: true as const }
  const session = await sessions.create(empty, authorize)
  expect(await sessions.create(empty, authorize)).toEqual(session)
  await expect(sessions.create(input, authorize)).rejects.toThrow()
  expect(sessions.read(session.id, 0).events).toEqual([])
  expect(open).not.toHaveBeenCalled()
  const { worktrees } = services.repositories
  expect(unwrap(worktrees.listByWorkspace(workspaceId))).toHaveLength(1)
  unwrap(worktrees.update(session.worktreeId, { archivedAt: new Date().toISOString() }))
  expect(sessions.list()).toEqual([])
  expect(sessions.store.list(workspaceId)).toHaveLength(1)
  await expect(send(session)).rejects.toThrow('已归档')
  await expect(sessions.create(empty, authorize)).rejects.toThrow('已归档')
  unwrap(worktrees.update(session.worktreeId, { archivedAt: null }))
  expect(sessions.list()).toHaveLength(1)
  const pending = send(session)
  expect(sessions.busy(workspaceId, session.worktreeId)).toBe(true)
  await pending
  await idle()
  expect(open).toHaveBeenCalledTimes(1)
  expect(open.mock.calls[0]?.[0].cwd).toBe(sessions.tree(session).path)
  expect(sessions.tree(session).path).not.toBe(path)
})
