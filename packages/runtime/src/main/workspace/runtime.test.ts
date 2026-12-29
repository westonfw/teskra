import { describe, expect, it } from 'vitest'

import type { TeskraPaths } from '../paths'
import {
  createWorkspaceRuntime,
  quoteShellArg,
  resolveExecutableLookup,
  resolveRuntimePath,
  resolveSpawnEnv,
  supportsCdFlag,
  type WorkspaceRuntimeDeps,
} from './runtime'

const HOST_HOME = '/host-home/.teskra'

/** Host-side paths stub: only home() matters for the runtime. */
function stubPaths(): TeskraPaths {
  return {
    home: () => HOST_HOME,
    db: () => ({ ok: true, data: `${HOST_HOME}/db/teskra.sqlite` }),
    logs: () => ({ ok: true, data: `${HOST_HOME}/logs` }),
    runDir: (runId) => ({ ok: true, data: `${HOST_HOME}/runs/${runId}` }),
    runLogFiles: (runDirectory) => ({
      events: `${runDirectory}/events.jsonl`,
      terminal: `${runDirectory}/terminal.log`,
      progress: `${runDirectory}/progress.jsonl`,
    }),
    runFiles: (runId) => ({
      ok: true,
      data: {
        directory: `${HOST_HOME}/runs/${runId}`,
        manifest: `${HOST_HOME}/runs/${runId}/run.json`,
        events: `${HOST_HOME}/runs/${runId}/events.jsonl`,
        terminal: `${HOST_HOME}/runs/${runId}/terminal.log`,
        handoff: `${HOST_HOME}/runs/${runId}/handoff.json`,
        diff: `${HOST_HOME}/runs/${runId}/diff.patch`,
        artifacts: `${HOST_HOME}/runs/${runId}/artifacts`,
        progress: `${HOST_HOME}/runs/${runId}/progress.jsonl`,
      },
    }),
    config: () => `${HOST_HOME}/config.json`,
    credentials: () => `${HOST_HOME}/credentials.json`,
    webProjectGrants: () => `${HOST_HOME}/web-project-grants.json`,
    repoConfig: (repoRoot) => `${repoRoot}/.teskra/config.json`,
    repoPromptsDir: (repoRoot) => `${repoRoot}/.teskra/prompts`,
    repoWorkflowsDir: (repoRoot) => `${repoRoot}/.teskra/workflows`,
    repoMemoryDir: (repoRoot) => `${repoRoot}/.teskra/memory`,
    agentProfilesRoot: () => `${HOST_HOME}/agent-profiles`,
    resolveAgentProfileHome: (agentId, slug) => ({
      ok: true,
      data: `${HOST_HOME}/agent-profiles/${agentId}/${slug}`,
    }),
    createAgentProfileHome: () => ({ ok: true, data: undefined }),
  }
}

function deps(overrides: Partial<WorkspaceRuntimeDeps> = {}): WorkspaceRuntimeDeps {
  return { hostPlatform: 'win32', paths: stubPaths(), ...overrides }
}

describe('supportsCdFlag', () => {
  it('accepts WSL 0.51 and newer, including 1.x/2.x store versions', () => {
    expect(supportsCdFlag('0.51.0')).toBe(true)
    expect(supportsCdFlag('0.72.0')).toBe(true)
    expect(supportsCdFlag('1.0.0')).toBe(true)
    expect(supportsCdFlag('2.4.11.0')).toBe(true)
  })

  it('rejects older and unknown versions (conservative fallback)', () => {
    expect(supportsCdFlag('0.50.2')).toBe(false)
    expect(supportsCdFlag(undefined)).toBe(false)
    expect(supportsCdFlag('not-a-version')).toBe(false)
  })
})

describe('resolveRuntimePath / resolveSpawnEnv (P0-1)', () => {
  function wslRuntime() {
    const result = createWorkspaceRuntime(
      { kind: 'wsl', distro: 'Ubuntu-24.04' },
      deps({ wsl: { available: true, version: '2.4.11.0' } }),
    )
    if (!result.ok) throw new Error('expected WSL runtime')
    return result.data
  }

  it('maps host drive-letter paths onto the WSL /mnt automount', () => {
    const runtime = wslRuntime()
    expect(resolveRuntimePath(runtime, 'C:\\Users\\u\\.teskra\\runs\\r1\\handoff.json')).toBe(
      '/mnt/c/Users/u/.teskra/runs/r1/handoff.json',
    )
    // Already-runtime-side (or otherwise non-Windows) paths pass through.
    expect(resolveRuntimePath(runtime, '/home/u/.teskra/runs/r1/handoff.json')).toBe(
      '/home/u/.teskra/runs/r1/handoff.json',
    )
  })

  it('passes paths through for host-native runtimes', () => {
    const windows = createWorkspaceRuntime({ kind: 'windows' }, deps())
    if (!windows.ok) throw new Error('expected Windows runtime')
    expect(resolveRuntimePath(windows.data, 'C:\\Users\\u\\.teskra\\runs\\r1')).toBe(
      'C:\\Users\\u\\.teskra\\runs\\r1',
    )
    const native = createWorkspaceRuntime(
      { kind: 'wsl', distro: 'Ubuntu-24.04' },
      deps({ hostPlatform: 'linux' }),
    )
    if (!native.ok) throw new Error('expected native runtime')
    expect(resolveRuntimePath(native.data, '/home/u/.teskra/runs/r1')).toBe(
      '/home/u/.teskra/runs/r1',
    )
  })

  it('declares every env key in WSLENV for WSL-on-Windows', () => {
    const runtime = wslRuntime()
    expect(
      resolveSpawnEnv(runtime, {
        TESKRA_HANDOFF_PATH: '/mnt/c/u/.teskra/runs/r1/handoff.json',
        TESKRA_RUN_ID: 'r1',
      }),
    ).toEqual({
      TESKRA_HANDOFF_PATH: '/mnt/c/u/.teskra/runs/r1/handoff.json',
      TESKRA_RUN_ID: 'r1',
      WSLENV: 'TESKRA_HANDOFF_PATH:TESKRA_RUN_ID',
    })
  })

  it('merges an inherited WSLENV declaration instead of clobbering it', () => {
    const runtime = wslRuntime()
    expect(resolveSpawnEnv(runtime, { TESKRA_RUN_ID: 'r1' }, 'USERPROFILE/p')).toEqual({
      TESKRA_RUN_ID: 'r1',
      WSLENV: 'USERPROFILE/p:TESKRA_RUN_ID',
    })
    // An explicit WSLENV in the request wins over the inherited one and is
    // not re-declared as a value key.
    expect(
      resolveSpawnEnv(runtime, { WSLENV: 'FOO', TESKRA_RUN_ID: 'r1' }, 'USERPROFILE/p'),
    ).toEqual({ WSLENV: 'FOO:TESKRA_RUN_ID', TESKRA_RUN_ID: 'r1' })
  })

  it('leaves env untouched (no WSLENV) for host-native runtimes and empty env', () => {
    const runtime = wslRuntime()
    expect(resolveSpawnEnv(runtime, {})).toEqual({})
    const native = createWorkspaceRuntime(
      { kind: 'wsl', distro: 'Ubuntu-24.04' },
      deps({ hostPlatform: 'linux' }),
    )
    if (!native.ok) throw new Error('expected native runtime')
    expect(resolveSpawnEnv(native.data, { FOO: 'bar' })).toEqual({ FOO: 'bar' })
  })
})

describe('WindowsRuntime', () => {
  it('generates a plain Windows command context', () => {
    const result = createWorkspaceRuntime({ kind: 'windows' }, deps())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const runtime = result.data
    expect(runtime.hostNative).toBe(true)
    expect(runtime.resolveCommand('codex', ['--full-auto'], 'C:\\dev\\demo')).toEqual({
      executable: 'codex',
      args: ['--full-auto'],
      cwd: 'C:\\dev\\demo',
    })
    expect(resolveExecutableLookup(runtime, 'codex')).toEqual({
      executable: 'where.exe',
      args: ['codex'],
    })
    expect(runtime.resolveCwd('C:/dev/demo/')).toBe('C:\\dev\\demo\\')
    expect(runtime.resolveHostPath('C:/dev/demo/file.ts')).toEqual({
      ok: true,
      data: 'C:\\dev\\demo\\file.ts',
    })
    expect(runtime.resolveDataRoot()).toBe(HOST_HOME)
    expect(runtime.resolveAgentProfilesRoot()).toBe(`${HOST_HOME}/agent-profiles`)
    expect(runtime.resolveAgentProfileHome('codex', 'work')).toEqual({
      ok: true,
      data: `${HOST_HOME}/agent-profiles/codex/work`,
    })
    expect(runtime.validate()).toEqual({
      ok: true,
      data: { kind: 'windows', hostNative: true },
    })
  })

  it('validates with CAPABILITY_NOT_AVAILABLE off Windows but stays constructible', () => {
    const result = createWorkspaceRuntime({ kind: 'windows' }, deps({ hostPlatform: 'linux' }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data.hostNative).toBe(false)
    const status = result.data.validate()
    expect(status.ok).toBe(false)
    if (!status.ok) expect(status.error.code).toBe('CAPABILITY_NOT_AVAILABLE')
  })
})

describe('WslRuntime (Windows host)', () => {
  const ref = { kind: 'wsl', distro: 'Ubuntu-24.04' } as const

  it('wraps commands with wsl.exe -d <distro> --cd --exec when WSL supports it', () => {
    const result = createWorkspaceRuntime(
      ref,
      deps({ wsl: { available: true, version: '2.4.11.0' } }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const runtime = result.data
    expect(runtime.hostNative).toBe(false)
    expect(runtime.resolveCommand('git', ['status'], '/home/u/demo')).toEqual({
      executable: 'wsl.exe',
      args: ['-d', 'Ubuntu-24.04', '--cd', '/home/u/demo', '--exec', 'git', 'status'],
    })
    expect(runtime.resolveHostPath('/home/u/demo/file.ts')).toEqual({
      ok: true,
      data: '\\\\wsl.localhost\\Ubuntu-24.04\\home\\u\\demo\\file.ts',
    })
    expect(resolveExecutableLookup(runtime, 'claude')).toEqual({
      executable: 'wsl.exe',
      args: ['-d', 'Ubuntu-24.04', '--exec', 'which', 'claude'],
    })
    expect(runtime.validate()).toEqual({
      ok: true,
      data: { kind: 'wsl', hostNative: false, wslCommandStrategy: 'cd-flag' },
    })
  })

  it("falls back to bash -lc 'cd … && exec …' when --cd is unavailable", () => {
    const result = createWorkspaceRuntime(
      ref,
      deps({ wsl: { available: true, version: '0.50.2' } }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data.resolveCommand('codex', ['--ask'], '/home/u/demo')).toEqual({
      executable: 'wsl.exe',
      args: ['-d', 'Ubuntu-24.04', 'bash', '-lc', "cd '/home/u/demo' && exec 'codex' '--ask'"],
    })
    const status = result.data.validate()
    expect(status.ok && status.data.wslCommandStrategy).toBe('bash-lc')
  })

  it('conservatively uses bash -lc when no WSL capability info was injected', () => {
    const result = createWorkspaceRuntime(ref, deps())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data.resolveCommand('bash', [], '/home/u/demo').args).toEqual([
      '-d',
      'Ubuntu-24.04',
      'bash',
      '-lc',
      "cd '/home/u/demo' && exec 'bash'",
    ])
  })

  it('shell-quotes single quotes in bash -lc scripts', () => {
    expect(quoteShellArg("it's")).toBe(`'it'\\''s'`)
    const result = createWorkspaceRuntime(ref, deps({ wsl: { available: true } }))
    if (!result.ok) throw new Error('expected runtime')
    const ctx = result.data.resolveCommand('bash', ['-c', "echo 'hi'"], `/home/u/o'hara`)
    expect(ctx.args[4]).toBe(`cd '/home/u/o'\\''hara' && exec 'bash' '-c' 'echo '\\''hi'\\'''`)
  })

  it('returns WSL_NOT_AVAILABLE (structured, not a crash) when WSL is missing', () => {
    const result = createWorkspaceRuntime(ref, deps({ wsl: { available: false } }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const status = result.data.validate()
    expect(status.ok).toBe(false)
    if (!status.ok) {
      expect(status.error.code).toBe('WSL_NOT_AVAILABLE')
      // PublicAppError must not carry internal details across IPC.
      expect(status.error).not.toHaveProperty('detail')
    }
  })

  it('uses the detected default when the workspace omits a distro', () => {
    const result = createWorkspaceRuntime(
      { kind: 'wsl' },
      deps({
        wsl: {
          available: true,
          version: '2.4.11.0',
          defaultDistro: 'Debian',
          distributions: ['Ubuntu-24.04', 'Debian'],
        },
      }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data.resolveCommand('git', ['status'], '/repo').args).toEqual([
      '-d',
      'Debian',
      '--cd',
      '/repo',
      '--exec',
      'git',
      'status',
    ])
  })

  it('rejects a configured workspace distro that is not installed', () => {
    const result = createWorkspaceRuntime(
      { kind: 'wsl', distro: 'Arch' },
      deps({ wsl: { available: true, distributions: ['Ubuntu-24.04', 'Debian'] } }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const status = result.data.validate()
    expect(status.ok).toBe(false)
    if (!status.ok) expect(status.error.code).toBe('WSL_DISTRO_NOT_FOUND')
  })

  it('resolves the data root on the WSL side, never as a C:\\ path', () => {
    const detected = createWorkspaceRuntime(
      ref,
      deps({
        wsl: {
          available: true,
          version: '2.4.11.0',
          homeDirs: { 'Ubuntu-24.04': '/home/u' },
        },
      }),
    )
    expect(detected.ok && detected.data.resolveDataRoot()).toBe('/home/u/.teskra')

    const unknown = createWorkspaceRuntime(ref, deps())
    expect(unknown.ok && unknown.data.resolveDataRoot()).toBe('~/.teskra')
  })

  it('uses the home directory of the workspace distro, not the default distro', () => {
    const result = createWorkspaceRuntime(
      { kind: 'wsl', distro: 'Debian' },
      deps({
        wsl: {
          available: true,
          version: '2.4.11.0',
          defaultDistro: 'Ubuntu-24.04',
          distributions: ['Ubuntu-24.04', 'Debian'],
          homeDirs: { 'Ubuntu-24.04': '/home/ubuntu', Debian: '/home/debian' },
        },
      }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data.resolveDataRoot()).toBe('/home/debian/.teskra')
  })

  it('resolves agent profile homes on the WSL side (Milestone 24 §9.1)', () => {
    const result = createWorkspaceRuntime(
      ref,
      deps({
        wsl: {
          available: true,
          version: '2.4.11.0',
          homeDirs: { 'Ubuntu-24.04': '/home/u' },
        },
      }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const runtime = result.data
    expect(runtime.resolveAgentProfilesRoot()).toBe('/home/u/.teskra/agent-profiles')
    expect(runtime.resolveAgentProfileHome('codex', 'work')).toEqual({
      ok: true,
      data: '/home/u/.teskra/agent-profiles/codex/work',
    })
    const invalid = runtime.resolveAgentProfileHome('codex', '../escape')
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) expect(invalid.error.code).toBe('VALIDATION_FAILED')
  })
})

describe('NativePosixRuntime (wsl workspace on a Linux/WSL2 dev host)', () => {
  it('runs commands natively and probes the filesystem directly', () => {
    const result = createWorkspaceRuntime(
      { kind: 'wsl', distro: 'Ubuntu' },
      deps({ hostPlatform: 'linux' }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const runtime = result.data
    expect(runtime.hostNative).toBe(true)
    expect(runtime.resolveCommand('git', ['status'], '/home/u/demo')).toEqual({
      executable: 'git',
      args: ['status'],
      cwd: '/home/u/demo',
    })
    expect(resolveExecutableLookup(runtime, 'claude')).toEqual({
      executable: 'which',
      args: ['claude'],
    })
    expect(runtime.resolveHostPath('/home/u/demo/file.ts')).toEqual({
      ok: true,
      data: '/home/u/demo/file.ts',
    })
    expect(runtime.resolveDataRoot()).toBe(HOST_HOME)
    expect(runtime.validate().ok).toBe(true)
  })
})

describe('createWorkspaceRuntime', () => {
  it('rejects unimplemented kinds with CAPABILITY_NOT_AVAILABLE', () => {
    const result = createWorkspaceRuntime({ kind: 'ssh', host: 'builder.example.com' }, deps())
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('CAPABILITY_NOT_AVAILABLE')
  })
})
