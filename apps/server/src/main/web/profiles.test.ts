import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { webRequests } from '@teskra/contracts'
import { CODEX_AGENT } from '@teskra/runtime/agents/definitions/codex'
import { startWebHost } from './host'
import { client, loopbackOrigin } from './test-host-client'

const agentType = CODEX_AGENT.id
const create = { agentType, action: 'create' as const, name: '工作账号' }
it('accepts only a display name for new managed profiles', () => {
  const schema = webRequests.profileChange
  expect(schema.parse(create)).toEqual(create)
  for (const extra of [
    { slug: 'other' },
    { configHome: '/data' },
    { env: {} },
    { token: 'example' },
    { command: 'other' },
    { name: '../unsafe' },
  ]) {
    expect(schema.safeParse({ ...create, ...extra }).success).toBe(false)
  }
})

it('keeps managed homes and login material on the host and restricts account operations to control devices', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teskra-web-profiles-')))
  const home = join(root, 'data')
  let host: Awaited<ReturnType<typeof startWebHost>> | undefined
  try {
    vi.stubEnv('TESKRA_HOME', home)
    const origin = await loopbackOrigin()
    const open = vi.fn(async () => {
      throw Error('Account operations must not start a conversation')
    })
    host = await startWebHost({
      origin,
      home,
      workspaces: [],
      trust: false,
      assets: root,
      testProvider: {
        agent: {
          agentType,
          name: CODEX_AGENT.name,
          protocol: 'codex',
          command: 'fixture-cli',
          args: [],
          canSteer: false,
        },
        open,
      },
    })
    const control = client(origin)
    const read = client(origin)
    await control('pair', { code: host.pair('control') })
    await read('pair', { code: host.pair('read') })
    await expect(read('profileList', { agentType })).rejects.toThrow()
    await expect(read('profileChange', create)).rejects.toThrow()
    await control('profileChange', create)
    await expect(control('profileChange', create)).rejects.toThrow()
    const list = async () => (await control('profileList', { agentType })).profiles
    const result = await list()
    expect(result).toHaveLength(1)
    const profile = result[0]!
    expect(profile).toMatchObject({
      name: create.name,
      enabled: true,
      status: 'login-required',
      isDefault: false,
      setup: { homeVariable: 'CODEX_HOME', launch: 'codex login' },
    })
    const target = { agentType, profileId: profile.id }
    await expect(control('profileChange', { ...target, action: 'setDefault' })).rejects.toThrow()
    const directory = profile.setup!.home
    expect(directory.startsWith(home)).toBe(true)
    await writeFile(join(directory, 'auth.json'), 'fixture-login-material')
    await control('profileChange', { ...target, action: 'detect' })
    await control('profileChange', { ...target, action: 'setDefault' })
    expect((await list())[0]).toMatchObject({ status: 'ready', isDefault: true })
    expect(JSON.stringify(await list())).not.toContain('fixture-login-material')
    expect(JSON.stringify(await read('state', {}))).not.toContain(directory)
    await control('profileChange', { ...target, action: 'clearDefault' })
    await control('profileChange', { ...target, action: 'disable' })
    expect((await list())[0]).toMatchObject({ enabled: false, isDefault: false })
    await control('profileChange', { ...target, action: 'enable' })
    expect((await list())[0]).toMatchObject({ enabled: true, setup: { home: directory } })
    expect(open).not.toHaveBeenCalled()
  } finally {
    try {
      await host?.close()
    } finally {
      vi.unstubAllEnvs()
      await rm(root, { recursive: true, force: true, maxRetries: 4 })
    }
  }
}, 30000)
