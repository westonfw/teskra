import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { IpcResult, WebApi } from '@teskra/contracts'
import { CODEX_AGENT } from '@teskra/runtime/agents/definitions/codex'
import { createConfigService } from '@teskra/runtime/config/config-service'
import { openDatabase } from '@teskra/runtime/db'
import { migrateDatabase } from '@teskra/runtime/db/migrations'
import { createAccountProfileRepository } from '@teskra/runtime/db/repositories/account-profile-repository'
import { createTeskraPaths } from '@teskra/runtime/paths'
import { hostWorkspaceRef } from '@teskra/runtime/workspace/runtime'
import { unwrap } from './common'
import { createCommandRunner, startWebHost } from './host'

const agentType = CODEX_AGENT.id
type TestProvider = NonNullable<Parameters<typeof startWebHost>[0]['testProvider']>

function seedAccounts(home: string) {
  const paths = createTeskraPaths({ TESKRA_HOME: home })
  const db = unwrap(openDatabase(paths))
  try {
    unwrap(migrateDatabase(db.connection))
    const profiles = createAccountProfileRepository(db.connection)
    function add(id: string) {
      const configHome = unwrap(paths.resolveAgentProfileHome(agentType, id))
      unwrap(
        profiles.create({
          id,
          name: id,
          agentId: agentType,
          authType: 'subscription',
          runtime: hostWorkspaceRef(),
          configHome,
          status: 'ready',
        }),
      )
      unwrap(paths.createAgentProfileHome(configHome))
      return configHome
    }
    const personal = add('personal')
    const work = add('work')
    unwrap(
      createConfigService({ paths }).updateGlobal({
        agents: { defaultAgent: agentType, defaultAccountProfiles: { [agentType]: 'personal' } },
      }),
    )
    return { personal, work }
  } finally {
    unwrap(db.close())
  }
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
    if (!result.ok) throw new Error(result.error.message)
    return result.data
  }
}

it('binds Web model discovery and execution to the selected CLI home', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teskra-tools-')))
  const repo = join(root, 'repo')
  const home = join(root, 'home')
  let host: Awaited<ReturnType<typeof startWebHost>> | undefined
  try {
    vi.stubEnv('HOME', root)
    vi.stubEnv('USERPROFILE', root)
    vi.stubEnv('CODEX_HOME', join(root, 'unused-host-account'))
    vi.stubEnv('TESKRA_HOME', home)
    await mkdir(repo)
    const commands = createCommandRunner()
    async function git(...args: string[]) {
      const result = unwrap(
        await commands.run({ command: 'git', cwd: repo, args, timeoutMs: 10000 }),
      )
      expect(result.exitCode).toBe(0)
      return result.stdout
    }
    await git('init', '-b', 'main')
    await git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'fixture',
    )
    const homes = seedAccounts(home)
    const personal = [{ id: 'model-a', name: 'Personal' }]
    const work = [
      { id: 'model-b', name: 'Work' },
      { id: 'model-c', name: 'Work alternative' },
    ]
    const probe = vi.fn<NonNullable<TestProvider['probe']>>(async ({ env }) => {
      const cliHome = env['CODEX_HOME']
      if (cliHome === homes.personal) return { login: 'authenticated', models: personal }
      // A provider without an official login can still advertise valid models.
      if (cliHome === homes.work) return { login: 'unauthenticated', models: work }
      throw new Error('Unexpected CLI home')
    })
    const open = vi.fn<TestProvider['open']>(async (input) => ({
      providerSessionId: 'fixture-thread',
      canSteer: false,
      async run(text, accept) {
        accept()
        input.onDelta(text)
        return 'completed'
      },
      async close() {},
      async steer() {},
      async interrupt() {},
    }))
    const origin = await loopbackOrigin()
    host = await startWebHost({
      origin,
      home,
      workspaces: [repo],
      trust: true,
      assets: join(root, 'assets'),
      testProvider: {
        agent: {
          agentType,
          name: CODEX_AGENT.name,
          protocol: 'codex',
          command: 'fixture-cli',
          args: [],
          canSteer: false,
        },
        probe,
        open,
      },
    })
    const post = client(origin)
    const snapshot = await post('pair', { code: host.pair('control') })
    expect(snapshot.defaultAgent).toBe(agentType)
    expect(snapshot.profiles).toHaveLength(2)
    expect(snapshot.profiles).toEqual(
      expect.arrayContaining([
        { id: 'personal', name: 'personal', agentType, isDefault: true, available: true },
        { id: 'work', name: 'work', agentType, isDefault: false, available: true },
      ]),
    )
    const selection = { workspaceId: snapshot.workspaces[0]!.id, agentType }
    const selected = { ...selection, accountProfileId: 'work' }
    expect((await post('inspectAgent', selection)).models).toEqual(personal)
    expect(await post('inspectAgent', selected)).toEqual({
      connected: true,
      login: 'unauthenticated',
      models: work,
    })
    expect((await post('inspectAgent', selection)).models).toEqual(personal)
    expect(probe).toHaveBeenCalledTimes(2)

    const request = { ...selected, title: 'hello', operationId: 'create-work', model: 'model-b' }
    await expect(post('create', { ...request, model: 'model-a' })).rejects.toThrow('当前账号')
    expect((await post('state', {})).sessions).toEqual([])
    expect((await git('worktree', 'list', '--porcelain')).match(/^worktree /gm)).toHaveLength(1)
    expect(open).not.toHaveBeenCalled()

    const session = await post('create', request)
    expect(session).toMatchObject({ accountProfileId: 'work', model: 'model-b' })
    expect((await post('create', request)).id).toBe(session.id)
    // This model is available to the same account, but the original intent is immutable.
    await expect(post('create', { ...request, model: 'model-c' })).rejects.toThrow()
    await vi.waitFor(
      async () => {
        const page = await post('read', { sessionId: session.id, after: 0 })
        expect(page.session).toMatchObject({
          accountProfileId: 'work',
          model: 'model-b',
          status: 'idle',
          queued: 0,
        })
        expect(page.events.filter((e) => e.kind === 'completed')).toHaveLength(1)
      },
      { timeout: 10000 },
    )
    expect(open).toHaveBeenCalledTimes(1)
    expect(open.mock.calls[0]![0]).toMatchObject({
      env: { CODEX_HOME: homes.work },
      model: 'model-b',
    })
    expect((await post('state', {})).sessions).toHaveLength(1)
  } finally {
    try {
      await host?.close()
    } finally {
      vi.unstubAllEnvs()
      await rm(root, { recursive: true, force: true, maxRetries: 4 })
    }
  }
}, 30000)
