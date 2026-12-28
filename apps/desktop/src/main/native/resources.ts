import { createHash } from 'node:crypto'
import { realpath, lstat, readFile, readlink } from 'node:fs/promises'
import { hostname, homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { NativeSession, Workspace, Worktree } from '@teskra/contracts'
import type { RuntimeServices } from '../runtime/compose'
import { requireWeb, unwrap } from '../web/common'
import { hasRunCapacity } from '../agents/agent-manager'
import { CODEX_AGENT } from '../agents/definitions/codex'
import { CLAUDE_AGENT } from '../agents/definitions/claude'
import type { NativeProviderInput } from './providers'
import type { createSessionStore } from './session-store'

export type AgentTarget = {
  protocol: NativeProviderInput['protocol']
  agentType: string
  name: string
  command: string
  args: readonly string[]
  canSteer: boolean
}

export async function discoverAgents(services: RuntimeServices, workspace: Workspace) {
  const targets: AgentTarget[] = []
  for (const [id, protocol, version] of [
    [CODEX_AGENT.id, 'codex', /^codex-cli 0\.180\.0$/],
    [CLAUDE_AGENT.id, 'claude', /^2\.1\.358 \(Claude Code\)$/],
  ] as const) {
    const def = services.registry.get(id)
    if (!def) continue
    const result = await services.agentDetector.detect({ agentId: id, runtime: workspace.runtime })
    if (!result.ok || !result.data.installed || !version.test(result.data.version ?? '')) continue
    targets.push({
      protocol,
      agentType: id,
      name: def.name,
      command: result.data.executable ?? def.executable.command,
      args: def.executable.defaultArgs ?? [],
      canSteer: protocol === 'codex',
    })
  }
  return targets
}

export async function bindAccount(
  services: RuntimeServices,
  workspace: Workspace,
  target: AgentTarget,
  accountProfileId?: string,
) {
  const runtime = unwrap(services.runtimeFor(workspace.runtime))
  requireWeb(runtime.hostNative)
  const profile = unwrap(
    await services.accountProfileManager.resolve(
      target.agentType,
      workspace.runtime,
      accountProfileId,
    ),
  )
  const env: Record<string, string> = {}
  if (profile) {
    const adapter = services.profileAdapters.get(target.agentType)
    requireWeb(
      adapter && profile.enabled && ['ready', 'unknown'].includes(profile.status),
      '账号不可用，请在桌面检查登录状态和额度。',
    )
    Object.assign(env, unwrap(adapter.buildRuntimeProjection(profile, runtime)).env)
  }
  const homeKey = target.protocol === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'
  const home = env[homeKey] ?? join(homedir(), target.protocol === 'codex' ? '.codex' : '.claude')
  env[homeKey] = home
  const canonical = await realpath(home).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return resolve(home)
    throw error
  })
  const identity = JSON.stringify([
    hostname(),
    workspace.id,
    workspace.runtime,
    workspace.path,
    target.agentType,
    profile?.id,
    home,
    canonical,
  ])
  return { runtime, env, identity, profile }
}

export function hasCapacity(
  services: RuntimeServices,
  session: NativeSession,
  active: NativeSession[],
  accountLimit?: number,
) {
  const policy = unwrap(services.config.resolve({ workspaceId: session.workspaceId })).config
    .concurrency
  const runs = unwrap(services.repositories.agentRuns.listActive())
  return (
    !runs.some((r) => r.worktreeId === session.worktreeId) &&
    hasRunCapacity(
      [...runs.filter((r) => r.status !== 'queued'), ...active],
      session,
      policy,
      accountLimit,
    )
  )
}

const guard = z.strictObject({
  terminal: z.boolean().optional(),
  pid: z.int().positive().optional(),
  fingerprint: z.string(),
})

/** Include untracked bytes as well as staged and unstaged changes. Fail closed
 * on a large/ambiguous checkout instead of resuming on a partial comparison. */
export async function fingerprint(services: RuntimeServices, workspace: Workspace, tree: Worktree) {
  const runtime = unwrap(services.runtimeFor(workspace.runtime))
  const cwd = tree.path
  requireWeb((await realpath(cwd)) === resolve(cwd))
  async function git(...args: string[]) {
    const result = unwrap(
      await services.commands.run({ command: 'git', runtime, cwd, args, timeoutMs: 12000 }),
    )
    requireWeb(result.exitCode === 0, '无法核实工作树状态。')
    return result.stdout
  }
  const hash = createHash('sha256')
  const metadata = (
    await git(
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--git-common-dir',
      '--abbrev-ref',
      'HEAD',
    )
  )
    .trimEnd()
    .split(/\r?\n/)
  const [top, common, branch] = metadata
  const expected = unwrap(
    await services.commands.run({
      command: 'git',
      runtime,
      cwd: workspace.path,
      args: ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      timeoutMs: 12000,
    }),
  )
  requireWeb(
    top &&
      common &&
      branch === tree.branch &&
      expected.exitCode === 0 &&
      (await realpath(top)) === (await realpath(cwd)) &&
      (await realpath(common)) === (await realpath(expected.stdout.trimEnd())),
    '工作树或分支已变化，请先在主机核对。',
  )
  hash.update(JSON.stringify(metadata))
  hash.update(await git('rev-parse', '--verify', 'HEAD'))
  hash.update(await git('status', '--porcelain=v1', '-z', '--untracked-files=all'))
  hash.update(await git('diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--'))
  hash.update(await git('diff', '--no-ext-diff', '--no-textconv', '--cached', '--binary', '--'))
  let budget = 32 * 1024 * 1024
  const files = (await git('ls-files', '--others', '--exclude-standard', '-z'))
    .split('\0')
    .filter(Boolean)
  requireWeb(files.length <= 4096)
  for (const relative of files) {
    const path = resolve(cwd, relative)
    requireWeb(path.startsWith(cwd + sep))
    const stat = await lstat(path)
    budget -= stat.size
    requireWeb(budget >= 0)
    if (stat.isSymbolicLink()) hash.update(await readlink(path))
    else {
      requireWeb(stat.isFile() && (await realpath(path)) === path)
      hash.update(
        createHash('sha256')
          .update(await readFile(path))
          .digest(),
      )
    }
  }
  return hash.digest('hex')
}

export async function checkGuard(
  services: RuntimeServices,
  store: ReturnType<typeof createSessionStore>,
  session: NativeSession,
  workspace: Workspace,
  tree: Worktree,
  confirmChange = false,
) {
  const raw = store.guard(session.id)
  const previous = raw ? guard.parse(JSON.parse(raw)) : null
  if (previous?.pid)
    requireWeb(
      !unwrap(await services.hostProcesses.probe(previous.pid)),
      '原进程可能仍在运行，请先在主机核实。',
    )
  const current = await fingerprint(services, workspace, tree)
  requireWeb(
    confirmChange || !previous || previous.fingerprint === current,
    '工作树在休眠期间发生变化，请先检查改动，再确认恢复。',
  )
  return current
}
