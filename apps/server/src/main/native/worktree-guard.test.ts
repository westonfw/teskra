import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createCommandRunner, type CommandRunner } from '@teskra/runtime/process/command-runner'
import { unwrap } from '../web/common'
import { createWorkspaceRuntime, hostWorkspaceRef } from '@teskra/runtime/workspace/runtime'
import { fingerprint } from './resources'

describe('native session worktree guard', () => {
  const runtime = hostWorkspaceRef()
  const commands = createCommandRunner()
  const branch = 'agent/web-fixture'
  let root: string
  let repo: string
  let checkout: string

  async function git(cwd: string, ...args: string[]) {
    const result = unwrap(await commands.run({ command: 'git', cwd, args, timeoutMs: 10000 }))
    expect(result.exitCode).toBe(0)
    return result.stdout.trimEnd()
  }
  function inspect(runner = commands, project = repo, path = checkout) {
    return fingerprint(
      { commands: runner, runtimeFor: createWorkspaceRuntime },
      { path: project, runtime },
      { path, branch },
    )
  }
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'teskra-guard-')))
    repo = join(root, '项目 repo')
    checkout = join(root, '数据', 'session tree')
    await mkdir(repo)
    await git(repo, 'init', '-b', 'main')
    await git(
      repo,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'base',
    )
    await git(repo, 'worktree', 'add', '-b', branch, checkout, 'main')
  })
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 4 })
  })

  it('resolves relative Git paths from each cwd and preserves the existing clean fingerprint', async () => {
    const top = await git(checkout, 'rev-parse', '--show-toplevel')
    const common = join(repo, '.git')
    const previous = createHash('sha256')
      .update(JSON.stringify([top, common.split(sep).join('/'), branch]))
      .update((await git(checkout, 'rev-parse', '--verify', 'HEAD')) + '\n')
      .digest('hex')
    expect(await inspect()).toBe(previous)
    const legacy: CommandRunner = {
      async run(request) {
        const { cwd, args } = request
        // Git 2.28 echoes an unknown rev-parse option with exit code zero.
        if (args?.[0] === 'rev-parse' && args.includes('--git-common-dir')) {
          const lines = args.slice(1).map((arg) => {
            if (arg === '--git-common-dir') return relative(cwd!, common).split(sep).join('/')
            if (arg === '--show-toplevel') return cwd!.split(sep).join('/')
            return arg
          })
          return {
            ok: true,
            data: { exitCode: 0, stdout: lines.join('\r\n') + '\r\n', stderr: '' },
          }
        }
        return commands.run(request)
      },
    }
    expect(await inspect(legacy)).toBe(previous)
  })

  it('allows a same-named tag but rejects a real branch switch and detached HEAD', async () => {
    const original = await inspect()
    await git(repo, 'tag', branch, 'main')
    expect(await inspect()).toBe(original)
    await git(checkout, 'checkout', '-b', 'other')
    await expect(inspect()).rejects.toThrow('原分支 ' + branch)
    await git(checkout, 'checkout', '--detach')
    await expect(inspect()).rejects.toThrow('原分支 ' + branch)
  })

  it('rejects a different Git common directory or a subdirectory of the checkout', async () => {
    const other = join(root, 'other')
    await mkdir(other)
    await git(other, 'init', '-b', 'main')
    await expect(inspect(commands, other)).rejects.toThrow('不属于同一个 Git 仓库')
    const nested = join(checkout, 'nested')
    await mkdir(nested)
    await expect(inspect(commands, repo, nested)).rejects.toThrow('工作树目录')
  })
})
