import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccountProfile, AgentDetectionResult } from '@teskra/contracts'
import { createCodexAccountProfileAdapter } from '@teskra/runtime/agents/accounts/adapters/codex-account-profile-adapter'
import type { AgentDetector } from '@teskra/runtime/agents/agent-detector'
import { createBuiltInAgentRegistry } from '@teskra/runtime/agents/agent-registry'
import { CODEX_AGENT } from '@teskra/runtime/agents/definitions/codex'
import { createWorkspaceRuntime, hostWorkspaceRef } from '@teskra/runtime/workspace/runtime'
import { unwrap } from '../web/common'
import { bindAccount, discoverAgents, type AgentTarget } from './resources'

const workspace = { id: 'ws', path: process.cwd(), runtime: hostWorkspaceRef() }

describe('Web CLI detection', () => {
  function setup(versions: Record<string, string | undefined>) {
    const registry = unwrap(createBuiltInAgentRegistry())
    const detect = vi.fn<AgentDetector['detect']>(async ({ agentId, runtime }) => {
      const version = versions[agentId]
      const data: AgentDetectionResult = {
        agentId,
        runtime,
        version,
        installed: !!version,
        fromCache: false,
        checkedAt: new Date().toISOString(),
        overridden: false,
        ...(version === undefined
          ? { error: 'private diagnostic' }
          : { executable: '/private/bin/' + agentId }),
      }
      return { ok: true, data }
    })
    return { registry, agentDetector: { detect } }
  }

  it('uses registered protocol capabilities independently of agent names and headless support', async () => {
    const services = setup({
      codex: 'codex-cli 0.179.9',
      claude: '2.1.359 (Claude Code)',
      kimi: 'Kimi Code CLI',
      alternate: 'codex-cli 0.181.0',
    })
    unwrap(
      services.registry.register({
        ...CODEX_AGENT,
        id: 'alternate',
        routing: undefined,
        name: 'Alternate',
        executable: { command: 'wrapper', defaultArgs: ['--flag'] },
      }),
    )
    const { checks, targets } = await discoverAgents(services, workspace)
    expect(checks.map((a) => a.status)).toEqual(['unsupported', 'ready', 'no-adapter', 'ready'])
    expect(checks[0]).toMatchObject({ version: '0.179.9', minimum: '0.180.0', headless: true })
    expect(checks[2]?.headless).toBe(true)
    expect(targets.map((a) => a.agentType)).toEqual(['claude', 'alternate'])
    expect(targets[1]).toMatchObject({
      protocol: 'codex',
      command: '/private/bin/alternate',
      args: ['--flag'],
      canSteer: true,
    })
    expect(JSON.stringify(checks)).not.toContain('private')
  })

  it('isolates detection failures, hides host details and bypasses stale results when asked', async () => {
    const versions = { codex: '', claude: 'private output' }
    const services = setup(versions)
    const initial = await discoverAgents(services, workspace)
    expect(initial.targets).toEqual([])
    expect(initial.checks.map((a) => a.status)).toEqual([
      'check-failed',
      'unsupported',
      'not-found',
    ])
    expect(JSON.stringify(initial.checks)).not.toContain('private')
    versions.codex = 'codex-cli 0.180.1'
    const next = await discoverAgents(services, workspace, true)
    expect(next.targets.map((a) => a.agentType)).toEqual(['codex'])
    expect(services.agentDetector.detect.mock.calls.slice(-3).every(([r]) => r.refresh)).toBe(true)
  })
})

describe('Native CLI account selection', () => {
  afterEach(() => vi.unstubAllEnvs())
  const target: AgentTarget = {
    protocol: 'codex',
    agentType: 'codex',
    name: 'Codex',
    command: 'codex',
    args: [],
    canSteer: true,
  }
  function services(account?: AgentAccountProfile) {
    return {
      runtimeFor: createWorkspaceRuntime,
      accountProfileManager: { resolve: async () => ({ ok: true as const, data: account }) },
      profileAdapters: { get: () => createCodexAccountProfileAdapter() },
    }
  }
  it('binds only the matching host CLI home and rejects relative paths', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', resolve('other-home'))
    vi.stubEnv('CODEX_HOME', resolve('first-home'))
    const first = await bindAccount(services(), workspace, target)
    expect(first.env).toEqual({ CODEX_HOME: resolve('first-home') })
    vi.stubEnv('CODEX_HOME', resolve('second-home'))
    expect((await bindAccount(services(), workspace, target)).identity).not.toBe(first.identity)
    vi.stubEnv('CODEX_HOME', 'relative')
    await expect(bindAccount(services(), workspace, target)).rejects.toThrow('绝对路径')
  })
  it('keeps the selected profile ahead of the host environment', async () => {
    const account: AgentAccountProfile = {
      id: 'profile',
      agentId: target.agentType,
      name: 'Work',
      authType: 'subscription',
      runtime: workspace.runtime,
      configHome: resolve('profile-home'),
      status: 'ready',
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    vi.stubEnv('CODEX_HOME', resolve('default-home'))
    const bound = await bindAccount(services(account), workspace, target, account.id)
    expect(bound.env['CODEX_HOME']).toBe(account.configHome)
  })
})
