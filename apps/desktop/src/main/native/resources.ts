import { createHash } from 'node:crypto'
import { realpath, lstat, readFile, readlink } from 'node:fs/promises'
import { hostname, homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { NativeSession, WebAgentCheck, Workspace, Worktree } from '@teskra/contracts'
import type { RuntimeServices } from '../runtime/compose'
import { requireWeb, unwrap, WebFault } from '../web/common'
import { hasRunCapacity } from '../agents/agent-manager'
import { checkCliVersion } from './providers/compatibility'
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

export async function discoverAgents(
  services: {
    registry: Pick<RuntimeServices['registry'], 'list'>
    agentDetector: Pick<RuntimeServices['agentDetector'], 'detect'>
  },
  workspace: Pick<Workspace, 'runtime'>,
  refresh = false,
) {
  const targets: AgentTarget[] = []
  const checks: WebAgentCheck[] = []
  const definitions = services.registry.list()
  const results = await Promise.all(
    definitions.map(({ id }) =>
      services.agentDetector.detect({ agentId: id, runtime: workspace.runtime, refresh }),
    ),
  )
  for (const [index, def] of definitions.entries()) {
    const result = results[index]!
    const check: WebAgentCheck = {
      agentType: def.id,
      name: def.name,
      status: 'check-failed',
      native: !!def.capabilities.nativeProtocol,
      headless: false,
    }
    checks.push(check)
    if (!result.ok) continue
    if (result.data.overridden) check.overridden = true
    if (!result.data.installed) {
      if (!result.data.executable) check.status = 'not-found'
      continue
    }
    check.headless = def.capabilities.headless
    const protocol = def.capabilities.nativeProtocol
    if (!protocol) {
      check.status = 'no-adapter'
      continue
    }
    const version = checkCliVersion(protocol, result.data.version)
    if (version.version) check.version = version.version
    if (!version.compatible) {
      check.minimum = version.minimum
      check.status = 'unsupported'
      continue
    }
    check.status = 'ready'
    targets.push({
      protocol,
      agentType: def.id,
      name: def.name,
      command: result.data.executable ?? def.executable.command,
      args: def.executable.defaultArgs ?? [],
      canSteer: protocol === 'codex',
    })
  }
  return { targets, checks }
}

function accountError(code: string) {
  switch (code) {
    case 'ACCOUNT_PROFILE_NOT_READY':
      return '账号需要重新登录，请在桌面端的账号设置中登录，或选择其他账号。'
    case 'ACCOUNT_PROFILE_DISABLED':
      return '账号已停用，请选择其他账号或在桌面端更改默认账号。'
    case 'ACCOUNT_PROFILE_INCOMPATIBLE':
    case 'ACCOUNT_PROFILE_MISMATCH':
      return '账号与当前工具或工作区环境不匹配，请切换账号。'
    case 'ACCOUNT_PROFILE_NOT_FOUND':
      return '找不到所选账号，请检查桌面端的默认账号设置。'
    default:
      return '无法读取执行账号，请检查主机上的账号配置。'
  }
}

export async function bindAccount(
  services: {
    runtimeFor: RuntimeServices['runtimeFor']
    accountProfileManager: Pick<RuntimeServices['accountProfileManager'], 'resolve'>
    profileAdapters: Pick<RuntimeServices['profileAdapters'], 'get'>
  },
  workspace: Pick<Workspace, 'id' | 'path' | 'runtime'>,
  target: AgentTarget,
  accountProfileId?: string,
) {
  const runtime = unwrap(services.runtimeFor(workspace.runtime))
  requireWeb(runtime.hostNative)
  const selected = await services.accountProfileManager.resolve(
    target.agentType,
    workspace.runtime,
    accountProfileId,
  )
  if (!selected.ok) throw new WebFault(accountError(selected.error.code))
  const profile = selected.data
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
  // Only inherit the matching CLI's home when no account profile was selected.
  // Never forward arbitrary host variables or silently switch an explicit account.
  const home = profile
    ? env[homeKey]
    : process.env[homeKey] || join(homedir(), target.protocol === 'codex' ? '.codex' : '.claude')
  requireWeb(home && isAbsolute(home), '请在主机上为 CLI 配置绝对路径的账号目录。')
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
