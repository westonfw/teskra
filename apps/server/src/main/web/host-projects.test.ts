import { randomUUID } from 'node:crypto'
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { FAKE_AGENT } from '@teskra/runtime/agents/definitions/fake'
import { unwrap } from './common'
import { createCommandRunner, startWebHost } from './host'
import { gitEnvironment } from './project-files'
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
    return { host, origin, post, read, snapshot }
  }
  return { parent, start, home, open }
}

async function git(cwd: string, ...args: string[]) {
  const result = unwrap(
    await createCommandRunner().run({
      command: 'git',
      args,
      cwd,
      env: gitEnvironment(),
      timeoutMs: 10_000,
    }),
  )
  expect(result.exitCode, result.stderr).toBe(0)
  return result.stdout.trim()
}

it('Git setup previews without writing and commits only confirmed files under the same project ID', async () => {
  const { parent, start, open } = await fixture()
  const { post, read } = await start([], [parent])
  const path = join(parent, 'demo')
  await mkdir(join(path, 'node_modules'), { recursive: true })
  await writeFile(join(path, 'node_modules', 'ignored.js'), 'dependency')
  await mkdir(join(path, 'nested'))
  await git(join(path, 'nested'), 'init', '--template=')
  await writeFile(join(path, 'nested', 'private.txt'), 'another project')
  const sibling = join(parent, 'sibling')
  await mkdir(sibling)
  await writeFile(join(sibling, 'outside.txt'), 'outside')
  await symlink(sibling, join(path, 'link'), 'junction')
  await writeFile(join(path, '.env'), 'PRIVATE=local')
  await writeFile(join(path, 'draft.txt'), 'keep local')
  await writeFile(join(path, 'app file.ts'), 'export default 1')
  const [project] = await post('projectAdd', { paths: [path], trust: true })
  const workspaceId = project!.id
  await expect(read('projectGitPreview', { workspaceId })).rejects.toThrow(/^403 /)
  const preview = await post('projectGitPreview', { workspaceId })
  expect(preview.state).toBe('folder')
  expect(preview.ignoreTemplate).toContain('node_modules')
  const names = preview.files.map((file) => file.path)
  expect(names.sort()).toEqual(['app file.ts', 'draft.txt'])
  const apply = {
    workspaceId,
    token: preview.token,
    confirm: true as const,
    selected: [preview.files.findIndex((f) => f.path === 'app file.ts')],
    createIgnore: true,
  }
  await expect(read('projectGitApply', apply)).rejects.toThrow(/^403 /)
  await expect(post('projectGitApply', { ...apply, confirm: false } as never)).rejects.toThrow(
    /^400 /,
  )
  await expect(stat(join(path, '.git'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(join(path, '.gitignore'))).rejects.toMatchObject({ code: 'ENOENT' })
  await post('projectGitApply', apply)
  expect(await git(path, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
  expect(await git(path, 'ls-tree', '-r', '--name-only', 'HEAD')).toBe('.gitignore\napp file.ts')
  expect(await git(path, 'show', 'HEAD:app file.ts')).toBe('export default 1')
  expect(await git(path, 'diff', '--cached', '--name-only')).toBe('')
  expect(await readFile(join(path, 'draft.txt'), 'utf8')).toBe('keep local')
  expect(await readFile(join(path, '.gitignore'), 'utf8')).toBe(preview.ignoreTemplate)
  const ready = [{ id: workspaceId, kind: 'git', ready: true }]
  expect((await read('state', {})).workspaces).toMatchObject(ready)
  const next = await start()
  expect(next.snapshot.workspaces).toMatchObject(ready)
  const session = await next.post('create', {
    workspaceId,
    agentType: FAKE_AGENT.id,
    operationId: randomUUID(),
    title: 'isolated',
    empty: true,
  })
  expect(await next.post('projectTrees', { workspaceId })).toMatchObject([
    { sessionId: session.id, baseBranch: 'main' },
  ])
  expect(open).not.toHaveBeenCalled()
}, 30000)

it('Git setup rejects stale content, invalid selections, hidden projects and replaced directories', async () => {
  const { parent, start } = await fixture()
  const { post } = await start([], [parent])
  const path = join(parent, 'plain')
  const { id: workspaceId } = await post('projectCreate', {
    parent,
    name: 'plain',
    kind: 'folder',
    trust: true,
  })
  await writeFile(join(path, 'file.txt'), 'old')
  const { token } = await post('projectGitPreview', { workspaceId })
  const apply = { workspaceId, token, confirm: true as const, selected: [0], createIgnore: false }
  await expect(post('projectGitApply', { ...apply, selected: [1] })).rejects.toThrow()
  const current = await post('projectGitPreview', { workspaceId })
  await writeFile(join(path, 'file.txt'), 'new')
  await expect(post('projectGitApply', { ...apply, token: current.token })).rejects.toThrow()
  await expect(stat(join(path, '.git'))).rejects.toMatchObject({ code: 'ENOENT' })
  await post('projectChange', { workspaceId, action: 'hide', confirm: true })
  await expect(post('projectGitPreview', { workspaceId })).rejects.toThrow()
  await post('projectChange', { workspaceId, action: 'restore', confirm: true })
  const refreshed = await post('projectGitPreview', { workspaceId })
  await rename(path, path + '-old')
  await mkdir(path)
  await writeFile(join(path, 'file.txt'), 'new')
  await expect(post('projectGitApply', { ...apply, token: refreshed.token })).rejects.toThrow()
  await expect(stat(join(path, '.git'))).rejects.toMatchObject({ code: 'ENOENT' })
}, 30000)

it('Git setup binds confirmation to the previewing controller and serializes simultaneous requests', async () => {
  const { parent, start } = await fixture()
  const { host, origin, post } = await start([], [parent])
  const path = join(parent, '共享目录')
  await mkdir(path)
  await writeFile(join(path, '入口.ts'), 'export default 2')
  const [project] = await post('projectAdd', { paths: [path], trust: true })
  const workspaceId = project!.id
  const second = client(origin)
  await second('pair', { code: host.pair('control') })
  const { token } = await post('projectGitPreview', { workspaceId })
  const apply = { workspaceId, token, confirm: true as const, selected: [0], createIgnore: false }
  await expect(second('projectGitApply', apply)).rejects.toThrow()
  const { token: other } = await second('projectGitPreview', { workspaceId })
  const results = await Promise.allSettled([
    post('projectGitApply', apply),
    second('projectGitApply', { ...apply, token: other }),
  ])
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  expect(await git(path, 'rev-list', '--count', 'HEAD')).toBe('1')
  expect(await git(path, 'show', 'HEAD:入口.ts')).toBe('export default 2')
  await expect(post('projectGitApply', apply)).rejects.toThrow()
}, 30000)

it('Git setup respects existing ignore rules, the unborn branch and staged work', async () => {
  const { parent, start } = await fixture()
  const path = join(parent, 'unborn')
  await mkdir(path)
  await git(path, 'init', '--template=', '-b', 'trunk')
  await writeFile(join(path, '.gitignore'), 'local.txt\n')
  await writeFile(join(path, 'local.txt'), 'local')
  const { post } = await start([], [parent])
  const [project] = await post('projectAdd', { paths: [path], trust: true })
  const workspaceId = project!.id
  const preview = await post('projectGitPreview', { workspaceId })
  expect(preview).toMatchObject({
    state: 'unborn',
    branch: 'trunk',
    files: [{ path: '.gitignore' }],
  })
  expect(preview.ignoreTemplate).toBeUndefined()
  const apply = {
    workspaceId,
    token: preview.token,
    confirm: true as const,
    selected: [],
    createIgnore: false,
  }
  await git(path, 'add', '--', '.gitignore')
  await expect(post('projectGitApply', apply)).rejects.toThrow()
  await expect(post('projectGitPreview', { workspaceId })).rejects.toThrow('暂存')
  expect(await git(path, 'show', ':.gitignore')).toBe('local.txt')
  await git(path, 'rm', '--cached', '--', '.gitignore')
  const { token } = await post('projectGitPreview', { workspaceId })
  await post('projectGitApply', { ...apply, token })
  expect(await git(path, 'symbolic-ref', '--short', 'HEAD')).toBe('trunk')
  expect(await git(path, 'ls-tree', '--name-only', 'HEAD')).toBe('')
  expect(await readFile(join(path, '.gitignore'), 'utf8')).toBe('local.txt\n')
}, 30000)

it('Git setup recovers detached HEAD without a new commit and suggests only authorized repository roots', async () => {
  const { parent, start } = await fixture()
  const { post } = await start([], [parent])
  const { id: workspaceId } = await post('projectCreate', {
    parent,
    name: 'repo',
    kind: 'git',
    trust: true,
  })
  const path = join(parent, 'repo')
  const child = join(path, 'src')
  await mkdir(child)
  expect(await post('projectInspect', { path: child })).toMatchObject({
    containing: true,
    path,
    kind: 'git',
  })
  await expect(post('projectAdd', { paths: [child], trust: true })).rejects.toThrow()
  const head = await git(path, 'rev-parse', 'HEAD')
  for (const branch of ['recovered', 'main']) {
    await git(path, 'checkout', '--detach', 'HEAD')
    expect((await post('projectList', { workspaceId })).projects).toMatchObject([
      { id: workspaceId, gitState: 'detached', ready: false },
    ])
    const preview = await post('projectGitPreview', { workspaceId })
    expect(preview.state).toBe('detached')
    expect(preview.branches).toContain('main')
    await post('projectGitApply', {
      workspaceId,
      token: preview.token,
      confirm: true,
      selected: [],
      createIgnore: false,
      branch,
    })
    expect(await git(path, 'symbolic-ref', '--short', 'HEAD')).toBe(branch)
    expect(await git(path, 'rev-parse', 'HEAD')).toBe(head)
    expect((await post('state', {})).workspaces).toMatchObject([{ id: workspaceId, ready: true }])
  }
  const restricted = await start([], [child])
  await expect(restricted.post('projectInspect', { path: child })).rejects.toThrow()
}, 30000)

it('starts empty, restricts browsing and imports a batch atomically after a console grant', async () => {
  const { parent, home, start } = await fixture()
  const { host, post, read, snapshot } = await start()
  expect(snapshot.workspaces).toEqual([])
  expect(snapshot.agents.length).toBeGreaterThan(0)
  expect(await post('projectList', {})).toMatchObject({ roots: [], projects: [], grants: [] })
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

it('requires a confirmed controller grant and expires temporary access on restart', async () => {
  const { parent, start } = await fixture()
  const { post, read } = await start()
  const allow = { action: 'allow', path: parent, remember: false, confirm: true } as const
  await expect(read('projectGrant', allow)).rejects.toThrow(/^403 /)
  await expect(post('projectGrant', { ...allow, confirm: false } as never)).rejects.toThrow(/^400 /)
  await expect(post('projectBrowse', { path: parent })).rejects.toThrow()
  await post('projectGrant', allow)
  expect(await post('projectList', {})).toMatchObject({
    roots: [parent],
    grants: [{ path: parent, remembered: false, state: 'active' }],
  })
  await expect(
    read('projectGrant', { action: 'revoke', path: parent, confirm: true }),
  ).rejects.toThrow(/^403 /)
  expect(await read('projectList', {})).not.toHaveProperty('grants')
  expect((await post('projectBrowse', { path: parent })).path).toBe(parent)
  const next = await start()
  expect(await next.post('projectList', {})).toMatchObject({ roots: [], grants: [] })
  await expect(next.post('projectBrowse', { path: parent })).rejects.toThrow()
}, 30000)

it('honors explicit scope and revokes remembered browsing without removing registered projects', async () => {
  const { parent, start } = await fixture()
  const { post } = await start()
  await post('projectGrant', { action: 'allow', path: parent, remember: true, confirm: true })
  const path = join(parent, 'project')
  await mkdir(path)
  const [saved] = await post('projectAdd', { paths: [path], trust: true })
  const scoped = await start([path])
  expect(await scoped.post('projectList', {})).toMatchObject({
    roots: [],
    grants: [{ path: parent, remembered: true, state: 'inactive' }],
  })
  await expect(scoped.post('projectBrowse', { path: parent })).rejects.toThrow()
  const next = await start()
  expect((await next.post('projectBrowse', { path: parent })).entries).toContainEqual({
    name: 'project',
    path,
  })
  await next.post('projectGrant', { action: 'revoke', path: parent, confirm: true })
  await expect(next.post('projectBrowse', { path })).rejects.toThrow()
  const final = await start()
  expect(await final.post('projectList', {})).toMatchObject({
    roots: [],
    grants: [],
    projects: [{ id: saved!.id, path }],
  })
  expect((await stat(path)).isDirectory()).toBe(true)
}, 30000)

it('keeps a replaced remembered root inaccessible until explicitly reviewed', async () => {
  const { parent, start } = await fixture()
  const { post } = await start()
  await post('projectGrant', { action: 'allow', path: parent, remember: true, confirm: true })
  await rename(parent, parent + '-old')
  await mkdir(parent)
  const next = await start()
  expect(await next.post('projectList', {})).toMatchObject({
    roots: [],
    grants: [{ path: parent, remembered: true, state: 'changed' }],
  })
  await expect(next.post('projectBrowse', { path: parent })).rejects.toThrow()
  await next.post('projectGrant', { action: 'revoke', path: parent, confirm: true })
  expect(await next.post('projectList', {})).toMatchObject({ roots: [], grants: [] })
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
