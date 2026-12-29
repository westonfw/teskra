import { readdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Workspace, Worktree } from '@teskra/contracts'
import type { RuntimeServices } from '@teskra/runtime/runtime/compose'
import { requireWeb, unwrap } from './common'

const gitOperations = new Set([
  'MERGE_HEAD',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_START',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
  'index.lock',
])

// Both native sessions and reviewed jobs require a named, checked-out base.
// Never switch the user's branch, stash their edits, or move a remote ref.
export async function deliveryHeads(
  services: Pick<RuntimeServices, 'commands' | 'runtimeFor'>,
  root: Workspace,
  tree: Worktree,
) {
  const host = unwrap(services.runtimeFor(root.runtime))
  requireWeb(
    host.hostNative &&
      root.trustLevel === 'trusted' &&
      root.path === root.gitRoot &&
      tree.workspaceId === root.id &&
      tree.isolation === 'worktree' &&
      tree.branch !== tree.baseBranch,
  )
  const stale = '工作树分支已变化，请核对后重新预览。'
  async function cleanHead(cwd: string, branch: string, source: boolean) {
    // A clean index can still be paused between steps of a Git operation.
    // Probe each checkout's own Git directory, including linked worktrees.
    const layout = unwrap(
      await services.commands.run({
        runtime: host,
        cwd,
        command: 'git',
        args: ['rev-parse', '--git-dir', '--symbolic-full-name', 'HEAD'],
        timeoutMs: 12000,
      }),
    )
    const [dir, ref, ...extra] = layout.stdout.trimEnd().split(/\r?\n/u)
    const wrongBranch = source
      ? stale
      : '主工作区未检出目标分支，请在主机核对并切换到 ' + branch + '。'
    requireWeb(
      layout.exitCode === 0 && dir && !extra.length && ref === 'refs/heads/' + branch,
      wrongBranch,
    )
    const entries = await readdir(resolve(cwd, dir))
    requireWeb(
      !entries.some((name) => gitOperations.has(name)),
      'Git 操作尚未结束，请在主机核对后再试。',
    )
    const result = unwrap(
      await services.commands.run({
        runtime: host,
        cwd,
        command: 'git',
        args: [
          '-c',
          'core.fsmonitor=false',
          '--no-optional-locks',
          'status',
          '--porcelain=v2',
          '--branch',
          '--untracked-files=normal',
          '--ignore-submodules=none',
        ],
        timeoutMs: 15000,
      }),
    )
    requireWeb(result.exitCode === 0, '无法核实 Git 分支及提交状态。')
    const lines = result.stdout.split(/\r?\n/u).filter(Boolean)
    requireWeb(
      lines.every((line) => line.startsWith('# ')),
      source
        ? '工作树仍有未提交的改动，请先核对改动并提交，再重新预览。'
        : '主工作区存在未提交的改动，请在主机处理后再试。',
    )
    requireWeb(lines.includes('# branch.head ' + branch), wrongBranch)
    const revision = lines.find((l) => l.startsWith('# branch.oid '))?.slice('# branch.oid '.length)
    requireWeb(revision && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(revision), stale)
    return revision
  }
  const [revision, base] = await Promise.all([
    cleanHead(tree.path, tree.branch, true),
    cleanHead(root.path, tree.baseBranch, false),
  ])

  return { revision, base }
}
