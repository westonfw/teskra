import { readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { WebProviderInfo } from '@teskra/contracts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { unwrap } from '../web/common'
import { createWorkspaceRuntime, hostWorkspaceRef } from '@teskra/runtime/workspace/runtime'
import { createAgentInspector } from './inspector'
import type { NativeProviderInput, probeNativeProvider } from './providers'
import { deferred } from './providers/common'
import type { AgentTarget } from './resources'

const target: AgentTarget = {
  protocol: 'codex',
  agentType: 'fixture',
  name: 'Fixture',
  command: 'fixture-cli',
  args: ['--fixture'],
  canSteer: true,
}
const runtime = unwrap(createWorkspaceRuntime(hostWorkspaceRef()))
const account = (identity: string) => ({
  identity,
  env: { CODEX_HOME: 'fixture-' + identity },
  runtime,
  profile: undefined,
})
const ready: WebProviderInfo = {
  connected: true,
  login: 'authenticated',
  models: [{ id: 'model-a', name: 'Model A' }],
}

function setup() {
  const processes: NativeProviderInput['processes'] = { startPipe: vi.fn(), stop: vi.fn() }
  const probe = vi.fn<typeof probeNativeProvider>().mockResolvedValue(ready)
  return { inspect: createAgentInspector(processes, probe), probe, processes }
}

afterEach(() => vi.restoreAllMocks())

describe('native agent inspection', () => {
  it('probes an empty directory, refuses tools and removes all probe files before returning', async () => {
    const { inspect, probe, processes } = setup()
    const bound = account('a')
    probe.mockImplementationOnce(async (input) => {
      expect(input.processes).toBe(processes)
      expect(input.runtime).toBe(runtime)
      expect(input.env).toEqual(bound.env)
      expect(input.command).toBe(target.command)
      expect(input.args).toEqual(target.args)
      expect(input.protocol).toBe(target.protocol)
      expect(input.providerSessionId).toBeUndefined()
      expect(input.model).toBeUndefined()
      expect(await readdir(input.cwd)).toEqual([])
      await writeFile(join(input.cwd, 'probe.tmp'), 'temporary')
      expect(await input.onApproval({ id: 'approval', text: 'Write' })).toBe(false)
      return ready
    })
    expect(await inspect(target, bound)).toEqual(ready)
    await expect(readdir(probe.mock.calls[0]![0].cwd)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('shares an in-flight probe even on refresh, then caches until forced or expired', async () => {
    const { inspect, probe } = setup()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const pending = deferred<WebProviderInfo>()
    probe.mockReturnValueOnce(pending.promise)
    const first = inspect(target, account('a'))
    const second = inspect(target, account('a'), true)
    pending.resolve(ready)
    expect(await Promise.all([first, second])).toEqual([ready, ready])
    clock.mockReturnValue(60999)
    expect(await inspect(target, account('a'))).toEqual(ready)
    expect(probe).toHaveBeenCalledTimes(1)
    clock.mockReturnValue(61000)
    await inspect(target, account('a'))
    expect(probe).toHaveBeenCalledTimes(2)
    await inspect(target, account('a'), true)
    expect(probe).toHaveBeenCalledTimes(3)
  })

  it('keeps accounts and newly discovered targets separate even when the command is unchanged', async () => {
    const { inspect, probe } = setup()
    const other: WebProviderInfo = { connected: true, login: 'unauthenticated', models: [] }
    probe.mockResolvedValueOnce(ready).mockResolvedValueOnce(other).mockResolvedValueOnce(other)
    expect(await inspect(target, account('a'))).toEqual(ready)
    expect(await inspect(target, account('b'))).toEqual(other)
    expect(await inspect({ ...target }, account('a'))).toEqual(other)
    expect(await inspect(target, account('a'))).toEqual(ready)
    expect(probe).toHaveBeenCalledTimes(3)
  })

  it('removes a failed probe directory and allows an immediate retry', async () => {
    const { inspect, probe } = setup()
    probe.mockRejectedValueOnce(new Error('probe failed'))
    await expect(inspect(target, account('a'))).rejects.toThrow('probe failed')
    await expect(readdir(probe.mock.calls[0]![0].cwd)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await inspect(target, account('a'))).toEqual(ready)
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('drops stale login and models on disconnect and retries after five seconds', async () => {
    const { inspect, probe } = setup()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    probe.mockResolvedValueOnce({ ...ready, connected: false })
    const offline = { connected: false, login: 'unknown', models: [] }
    expect(await inspect(target, account('a'))).toEqual(offline)
    clock.mockReturnValue(5999)
    expect(await inspect(target, account('a'))).toEqual(offline)
    clock.mockReturnValue(6000)
    expect(await inspect(target, account('a'))).toEqual(ready)
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('limits simultaneous probes while allowing shared requests and freeing slots on completion', async () => {
    const { inspect, probe } = setup()
    const gate = deferred<WebProviderInfo>()
    probe.mockReturnValue(gate.promise)
    const checks = ['a', 'b', 'c', 'd', 'a'].map((name) => inspect(target, account(name)))
    const extra = inspect({ ...target }, account('e'))
    gate.resolve(ready)
    await Promise.all([...checks, expect(extra).rejects.toThrow('稍后重试')])
    expect(probe).toHaveBeenCalledTimes(4)
    expect(await inspect(target, account('e'))).toEqual(ready)
    expect(probe).toHaveBeenCalledTimes(5)
  })

  it('only returns a bounded, deduplicated model list with safe labels', async () => {
    const { inspect, probe } = setup()
    const additional = Array.from({ length: 130 }, (_, i) => ({
      id: 'extra-' + String(i),
      name: 'Extra',
    }))
    const raw = {
      ...ready,
      privateDiagnostic: 'private',
      models: [
        { id: 'invalid model', name: 'invalid' },
        { id: 'sk-fixture', name: 'secret' },
        { id: 'a', name: ' A  model ' },
        { id: 'a', name: ' A  model ' },
        { id: 'b', name: 'ghp_fixture' },
        { id: 'c', name: 'x'.repeat(121) },
        ...additional,
      ],
    }
    probe.mockResolvedValueOnce(raw)
    expect(await inspect(target, account('a'))).toEqual({
      ...ready,
      models: [
        { id: 'a', name: 'A model' },
        { id: 'b', name: 'b' },
        { id: 'c', name: 'c' },
        ...additional.slice(0, 125),
      ],
    })
  })
})
