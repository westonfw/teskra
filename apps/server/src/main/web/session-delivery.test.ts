import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { FAKE_AGENT } from '@teskra/runtime/agents/definitions/fake'
import { unwrap } from './common'
import { createCommandRunner, startWebHost } from './host'
import { client, loopbackOrigin } from './test-host-client'

it('pins the Git preview, refuses stale or unprivileged delivery and keeps merged sessions readable', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teskra-delivery-')))
  const parent = join(root, 'projects')
  await mkdir(parent)
  const origin = await loopbackOrigin()
  const host = await startWebHost({
    origin,
    home: join(root, 'data'),
    assets: root,
    workspaces: [],
    projectRoots: [parent],
    trust: false,
    testProvider: {
      agent: {
        agentType: FAKE_AGENT.id,
        name: FAKE_AGENT.name,
        command: process.execPath,
        args: [],
        protocol: 'codex',
        canSteer: false,
      },
      async open() {
        throw Error('empty sessions must not start a provider')
      },
    },
  })
  onTestFinished(async () => {
    await host.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  })
  const post = client(origin)
  const read = client(origin)
  await post('pair', { code: host.pair('control') })
  await read('pair', { code: host.pair('read') })
  const { id: workspaceId } = await post('projectCreate', {
    parent,
    name: 'alpha',
    kind: 'git',
    trust: true,
  })
  const repo = join(parent, 'alpha')
  const session = await post('create', {
    workspaceId,
    operationId: randomUUID(),
    agentType: FAKE_AGENT.id,
    title: 'review',
    empty: true,
  })
  const request = { workspaceId, sessionId: session.id, epoch: session.epoch }
  await expect(read('sessionPreview', request)).rejects.toThrow('403')
  await expect(post('sessionPreview', { ...request, workspaceId: randomUUID() })).rejects.toThrow()
  await expect(post('sessionPreview', request)).rejects.toThrow()
  const commands = createCommandRunner()
  async function git(cwd: string, ...args: string[]) {
    const result = unwrap(await commands.run({ cwd, command: 'git', args, timeoutMs: 15000 }))
    expect(result.exitCode, result.stderr).toBe(0)
    return result.stdout.trim()
  }
  const checkout = (await git(repo, 'worktree', 'list', '--porcelain'))
    .split(/\r?\n/u)
    .filter((line) => line.startsWith('worktree '))[1]!
    .slice(9)
  const commit = async (message: string) => {
    await writeFile(join(checkout, 'visible.txt'), message)
    await git(checkout, 'add', 'visible.txt')
    await git(
      checkout,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-m',
      message,
    )
  }
  await commit('first')
  const preview = await post('sessionPreview', request)
  expect(preview.patch).toContain('+first')
  const confirm = { ...request, token: preview.token, confirm: true } as const
  await expect(read('sessionMerge', confirm)).rejects.toThrow('403')
  await commit('second')
  await expect(post('sessionMerge', confirm)).rejects.toThrow()
  expect(await git(repo, 'rev-parse', 'HEAD')).toBe(preview.base)
  const latest = await post('sessionPreview', request)
  const delivery = { ...confirm, token: latest.token }
  await post('sessionMerge', delivery)
  expect(await git(repo, 'rev-parse', 'HEAD')).toBe(latest.revision)
  await expect(post('sessionMerge', delivery)).rejects.toThrow()
  expect((await read('read', { sessionId: session.id, after: 0 })).session.merged).toBe(true)
}, 60000)
