import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { FAKE_AGENT } from '@teskra/runtime/agents/definitions/fake'
import { startWebHost } from './host'
import { client, loopbackOrigin } from './test-host-client'

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teskra-projects-')))
  const home = join(root, 'data')
  const parent = join(root, 'my projects')
  await mkdir(parent)
  let host: Awaited<ReturnType<typeof startWebHost>> | undefined
  onTestFinished(async () => {
    await host?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  const open = vi.fn(async () => {
    throw Error('empty sessions must not start a provider')
  })
  async function start(workspaces: string[] = [], projectRoots: string[] = []) {
    await host?.close()
    const origin = await loopbackOrigin()
    host = await startWebHost({
      origin,
      home,
      workspaces,
      projectRoots,
      trust: false,
      assets: root,
      testProvider: {
        agent: {
          agentType: FAKE_AGENT.id,
          name: FAKE_AGENT.name,
          command: process.execPath,
          args: [],
          protocol: 'codex',
          canSteer: false,
        },
        open,
      },
    })
    const post = client(origin)
    const read = client(origin)
    const snapshot = await post('pair', { code: host.pair('control') })
    await read('pair', { code: host.pair('read') })
    return { host, post, read, snapshot }
  }
  return { parent, start, home, open }
}

it('starts empty, restricts browsing and imports a batch atomically after a console grant', async () => {
  const { parent, home, start } = await fixture()
  const { host, post, read, snapshot } = await start()
  expect(snapshot.workspaces).toEqual([])
  expect(snapshot.agents.length).toBeGreaterThan(0)
  expect(await post('projectList', {})).toEqual({ roots: [], projects: [] })
  await expect(post('projectBrowse', { path: parent })).rejects.toThrow()
  await host.allowRoot(parent)
  const a = join(parent, 'one'),
    b = join(parent, 'two')
  await mkdir(a)
  await mkdir(b)
  for (const method of ['projectBrowse', 'projectInspect', 'projectScan'] as const) {
    await expect(read(method, { path: parent })).rejects.toThrow('403')
    await expect(post(method, { path: home })).rejects.toThrow()
  }
  await expect(read('projectAdd', { paths: [a], trust: true })).rejects.toThrow('403')
  await expect(post('projectAdd', { paths: [a, home], trust: true })).rejects.toThrow()
  expect((await post('state', {})).workspaces).toEqual([])
  const saved = await post('projectAdd', { paths: [a, b, a], trust: true })
  expect(saved.map((w) => w.name)).toEqual(['one', 'two'])
  const workspaceId = saved[0]!.id
  const list = await read('projectList', {})
  expect(list.roots).toEqual([])
  expect(list.projects).toHaveLength(2)
  expect(JSON.stringify(list)).not.toContain(parent)
  expect(list.projects[0]).not.toHaveProperty('path')
  await expect(post('projectTrees', { workspaceId })).rejects.toThrow('普通文件夹')
  await expect(post('mailList', { workspaceId })).rejects.toThrow('Git')
  await expect(
    post('create', {
      workspaceId,
      operationId: randomUUID(),
      agentType: FAKE_AGENT.id,
      title: 'test',
    }),
  ).rejects.toThrow()
  const hide = { workspaceId, action: 'hide', confirm: true } as const
  await expect(read('projectChange', hide)).rejects.toThrow('403')
  await post('projectChange', hide)
  expect((await read('projectList', {})).projects).toHaveLength(1)
  const next = await start()
  expect(next.snapshot.workspaces.map((w) => w.name)).toEqual(['two'])
  expect((await next.post('projectList', {})).roots).toEqual([])
  await next.post('projectChange', { ...hide, action: 'restore' })
  const scoped = await start([a])
  expect(scoped.snapshot.workspaces.map((w) => w.id)).toEqual([workspaceId])
  expect((await scoped.post('projectList', {})).projects).toHaveLength(1)
  await expect(
    scoped.post('projectChange', { ...hide, workspaceId: saved[1]!.id }),
  ).rejects.toThrow()
  await scoped.post('projectChange', { ...hide, action: 'remove' })
  expect((await stat(a)).isDirectory()).toBe(true)
  expect((await start()).snapshot.workspaces.map((w) => w.name)).toEqual(['two'])
}, 30000)

it('refuses to follow a replaced project or a replaced browser root', async () => {
  const { parent, start } = await fixture()
  const { post } = await start([], [parent])
  const { id } = await post('projectCreate', { parent, name: 'plain', kind: 'folder', trust: true })
  await rename(parent, parent + '-old')
  await mkdir(parent)
  await mkdir(join(parent, 'plain'))
  await expect(post('projectBrowse', { path: parent })).rejects.toThrow()
  expect((await post('state', {})).workspaces).toEqual([])
  const next = await start()
  expect(next.snapshot.workspaces).toEqual([])
  expect((await next.post('projectList', {})).projects).toMatchObject([{ id, unavailable: true }])
  expect((await next.read('projectList', {})).projects).toEqual([])
  await next.post('projectChange', { workspaceId: id, action: 'remove', confirm: true })
  expect((await stat(join(parent, 'plain'))).isDirectory()).toBe(true)
}, 20000)

it('archives an empty checkout without a provider turn and refuses cross-project operations', async () => {
  const { parent, start, open } = await fixture()
  const { post, read } = await start([], [parent])
  const create = (name: string) => post('projectCreate', { parent, name, kind: 'git', trust: true })
  const a = await create('alpha'),
    b = await create('beta')
  const workspaceId = a.id
  expect((await post('projectScan', { path: parent })).map((p) => p.name).sort()).toEqual([
    'alpha',
    'beta',
  ])
  const session = await post('create', {
    workspaceId,
    operationId: randomUUID(),
    agentType: FAKE_AGENT.id,
    title: 'empty',
    empty: true,
  })
  const tree = { workspaceId, worktreeId: session.worktreeId, archived: true }
  await expect(read('projectArchive', tree)).rejects.toThrow('403')
  await expect(post('projectArchive', { ...tree, workspaceId: b.id })).rejects.toThrow()
  await post('projectArchive', tree)
  expect((await read('state', {})).sessions).toEqual([])
  await expect(read('read', { sessionId: session.id, after: 0 })).rejects.toThrow()
  const next = await start()
  expect(await next.post('projectTrees', { workspaceId })).toMatchObject([
    { sessionId: session.id, archived: true },
  ])
  await next.post('projectArchive', { ...tree, archived: false })
  expect((await next.read('state', {})).sessions).toMatchObject([
    { id: session.id, status: 'idle' },
  ])
  expect(open).not.toHaveBeenCalled()
}, 30000)

it('queues a Web task with its confirmed criteria once, without a desktop client or an Agent run', async () => {
  const { parent, start, open } = await fixture()
  const { post, read } = await start([], [parent])
  const project = (name: string) =>
    post('projectCreate', { parent, name, kind: 'git', trust: true })
  const { id: workspaceId } = await project('mail')
  const other = await project('other')
  const draft = {
    workspaceId,
    operationId: randomUUID(),
    title: 'Update the docs',
    instruction: 'Document the project entry point',
    criteria: ['Explain how to start the service'],
    worker: FAKE_AGENT.id,
    confirm: true as const,
  }
  await expect(read('mailCreate', draft)).rejects.toThrow('403')
  await expect(post('mailCreate', { ...draft, criteria: [] })).rejects.toThrow()
  expect(await read('mailTasks', { workspaceId })).toEqual([])
  const item = await post('mailCreate', draft)
  expect(item.status).toBe('queued')
  expect(await post('mailCreate', draft)).toEqual(item)
  await expect(post('mailCreate', { ...draft, criteria: ['different'] })).rejects.toThrow()
  expect(await read('mailTasks', { workspaceId })).toEqual([
    { id: item.taskId, title: draft.title, confirmed: true },
  ])
  const dispatch = {
    workspaceId,
    taskId: item.taskId,
    prompt: 'Check formatting',
    agentType: draft.worker,
    operationId: randomUUID(),
  }
  await expect(post('mailDispatch', { ...dispatch, workspaceId: other.id })).rejects.toThrow()
  expect((await post('mailDispatch', dispatch)).taskId).toBe(item.taskId)
  expect(await read('projectTrees', { workspaceId })).toEqual([])
  expect(open).not.toHaveBeenCalled()
}, 30000)
