import { createHash } from 'node:crypto'
import { realpath, lstat, readFile, readlink } from 'node:fs/promises'
import { hostname, homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { NativeSession, WebAgentCheck, Workspace, Worktree } from '@teskra/contracts'
import type { RuntimeServices } from '@teskra/runtime/runtime/compose'
import { requireWeb, unwrap, WebFault } from '../web/common'
import { verifyProjectFolder } from '../web/project-files'
import { hasRunCapacity } from '@teskra/runtime/agents/agent-manager'
import { checkCliVersion } from './providers/compatibility'
import type { NativeProviderInput } from './providers'
import { folderResource, type createSessionStore } from './session-store'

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
      return '请在「AI 工具设置」检查账号，或直接选用主机 CLI 配置。'
    case 'ACCOUNT_PROFILE_DISABLED':
      return '账号已停用，请在「AI 工具设置」启用或更换账号。'
    case 'ACCOUNT_PROFILE_INCOMPATIBLE':
    case 'ACCOUNT_PROFILE_MISMATCH':
      return '账号与当前工具或工作区环境不匹配，请切换账号。'
    case 'ACCOUNT_PROFILE_NOT_FOUND':
      return '找不到所选账号，请在「AI 工具设置」检查默认账号。'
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
  hostCli = false,
) {
  const runtime = unwrap(services.runtimeFor(workspace.runtime))
  requireWeb(runtime.hostNative)
  // An existing session with no profile was explicitly bound to the host
  // CLI. A later change of default must never redirect that session.
  requireWeb(!hostCli || !accountProfileId, '不能同时指定账号和主机 CLI 配置。')
  const selected = hostCli
    ? undefined
    : await services.accountProfileManager.resolve(
        target.agentType,
        workspace.runtime,
        accountProfileId,
      )
  if (selected && !selected.ok) throw new WebFault(accountError(selected.error.code))
  const profile = selected?.data
  const env: Record<string, string> = {}
  if (profile) {
    const adapter = services.profileAdapters.get(target.agentType)
    requireWeb(
      adapter && profile.enabled && ['ready', 'unknown'].includes(profile.status),
      '账号不可用，请在「AI 工具设置」检查账号状态和额度。',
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

type Folder = Pick<Worktree, 'id' | 'workspaceId' | 'path'> & {
  isolation: 'direct'
  fingerprint: string
}
export type SessionDirectory = Worktree | Folder

export function sessionFolder(
  store: ReturnType<typeof createSessionStore>,
  workspace: Workspace,
  session: NativeSession,
): Folder {
  const raw = store.guard(session.id)
  requireWeb(raw && session.direct && session.workspaceId === workspace.id)
  return {
    isolation: 'direct',
    path: workspace.path,
    id: session.worktreeId,
    workspaceId: workspace.id,
    fingerprint: guard.parse(JSON.parse(raw)).fingerprint,
  }
}

// A direct session follows edits in the folder, never a replacement directory.
// Pin its identity at creation, before admitting a message or a terminal.
export async function folderFingerprint(workspace: Workspace) {
  requireWeb(!workspace.gitRoot && workspace.trustLevel === 'trusted')
  const { path } = workspace
  await verifyProjectFolder(path)
  const stat = await lstat(path, { bigint: true })
  requireWeb(stat.isDirectory() && stat.ino !== 0n)
  return createHash('sha256')
    .update(JSON.stringify([path, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]))
    .digest('hex')
}

export async function directoryFingerprint(
  services: Pick<RuntimeServices, 'commands' | 'runtimeFor'>,
  workspace: Workspace,
  tree: SessionDirectory,
) {
  if (tree.isolation !== 'direct') return fingerprint(services, workspace, tree)
  requireWeb(
    workspace.id === tree.workspaceId &&
      tree.id === folderResource(workspace.id) &&
      tree.path === workspace.path &&
      tree.fingerprint === (await folderFingerprint(workspace)),
    '普通文件夹已移动或替换，请在主机核对并重新添加项目。',
  )
  return tree.fingerprint
}

/** Include untracked bytes as well as staged and unstaged changes. Fail closed
 * on a large/ambiguous checkout instead of resuming on a partial comparison. */
export async function fingerprint(
  services: Pick<RuntimeServices, 'commands' | 'runtimeFor'>,
  workspace: Pick<Workspace, 'path' | 'runtime'>,
  tree: Pick<Worktree, 'path' | 'branch'>,
) {
  const runtime = unwrap(services.runtimeFor(workspace.runtime))
  const cwd = tree.path
  // Before Git 2.31 rev-parse echoes --path-format=absolute as a line of
  // output and exits successfully. Resolve each common dir from its own cwd.
  async function layout(dir: string, issue: string) {
    const root = await realpath(dir).catch(() => null)
    requireWeb(root === resolve(dir), issue)
    const result = await services.commands.run({
      command: 'git',
      runtime,
      cwd: dir,
      args: ['rev-parse', '--show-toplevel', '--git-common-dir'],
      timeoutMs: 12000,
    })
    requireWeb(result.ok && result.data.exitCode === 0, issue)
    const lines = result.data.stdout.replace(/\r?\n$/, '').split(/\r?\n/)
    const [top, common] = lines
    requireWeb(lines.length === 2 && top && isAbsolute(top) && common, issue)
    requireWeb((await realpath(top).catch(() => null)) === root, issue)
    const shared = await realpath(resolve(dir, common)).catch(() => null)
    requireWeb(shared, issue)
    return { top, shared }
  }
  const checkout = await layout(
    cwd,
    '无法核实会话工作树目录，请在主机运行 git worktree list 核对位置。',
  )
  const project = await layout(workspace.path, '无法核实原项目目录，请检查主机上的仓库是否已移动。')
  requireWeb(
    checkout.shared === project.shared,
    '会话工作树与原项目不属于同一个 Git 仓库，请在主机核对后再恢复。',
  )
  // A same-named tag can make --abbrev-ref return heads/<branch>.
  const head = await services.commands.run({
    command: 'git',
    runtime,
    cwd,
    args: ['symbolic-ref', '--quiet', 'HEAD'],
    timeoutMs: 12000,
  })
  requireWeb(head.ok && [0, 1].includes(head.data.exitCode), '无法读取会话工作树的 Git 分支。')
  requireWeb(
    head.data.exitCode === 0 &&
      head.data.stdout.replace(/\r?\n$/, '') === 'refs/heads/' + tree.branch,
    '会话工作树未处于原分支 ' + tree.branch + '。请在主机运行 git worktree list 核对后再恢复。',
  )
  async function git(...args: string[]) {
    const result = unwrap(
      await services.commands.run({ command: 'git', runtime, cwd, args, timeoutMs: 12000 }),
    )
    requireWeb(result.exitCode === 0, '无法核实工作树状态。')
    return result.stdout
  }
  const hash = createHash('sha256')
  // Preserve the existing digest format, including Git's Windows slashes.
  const metadata = [checkout.top, checkout.shared.split(sep).join('/'), tree.branch]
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
  tree: SessionDirectory,
  confirmChange = false,
) {
  const raw = store.guard(session.id)
  const previous = raw ? guard.parse(JSON.parse(raw)) : null
  if (previous?.pid)
    requireWeb(
      !unwrap(await services.hostProcesses.probe(previous.pid)),
      '原进程可能仍在运行，请先在主机核实。',
    )
  const current = await directoryFingerprint(services, workspace, tree)
  requireWeb(
    confirmChange || !previous || previous.fingerprint === current,
    '工作树在休眠期间发生变化，请先检查改动，再确认恢复。',
  )
  return current
}
