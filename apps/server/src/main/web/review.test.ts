import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type Worktree } from '@teskra/contracts'
import { createCommandRunner } from '@teskra/runtime/process/command-runner'
import { createWorkspaceRuntime } from '@teskra/runtime/workspace/runtime'
import { createWebReview } from './review'

const at = '2026-12-28T00:00:00.000Z'
const workspace = {
  id: 'w',
  name: 'workspace',
  createdAt: at,
  updatedAt: at,
  trustLevel: 'trusted' as const,
  runtime: { kind: 'wsl' as const, distro: 'Ubuntu' },
}
const commands = createCommandRunner()
let root: string
let tree: Worktree
function open(hostPlatform = 'linux') {
  return createWebReview(
    {
      worktree: {
        preflight: ({ worktreeId }) =>
          Promise.resolve({
            ok: true,
            data: {
              worktreeId,
              status: 'blocked',
              checks: [
                { id: 'worktree-clean', label: 'Worktree', outcome: 'failed' },
                { id: 'required-tests', label: 'Tests', outcome: 'skipped' },
              ],
            },
          }),
      },
    },
    {
      repositories: {
        workspaces: { getById: () => ({ ok: true, data: { ...workspace, path: tree.path } }) },
      },
      runtimeFor: (ref) => createWorkspaceRuntime(ref, { hostPlatform }),
      commands,
    },
  )
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'teskra-web-review-'))
  tree = {
    id: 'wt',
    workspaceId: 'w',
    branch: 'agent',
    baseBranch: 'main',
    path: join(root, 'worktree'),
    state: 'dirty',
    isolation: 'worktree',
    createdAt: at,
    updatedAt: at,
  }
  mkdirSync(tree.path)
  writeFileSync(join(tree.path, 'task.ts'), 'first\nsecond\n')
})
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

describe('authorized worktree review', () => {
  it('rejects path aliases, device names, alternate streams, links and nonnative runtimes', async () => {
    const review = open()
    mkdirSync(join(root, 'other'))
    writeFileSync(join(root, 'other', 'foreign'), 'secret')
    symlinkSync(join(root, 'other'), join(tree.path, 'link'), 'junction')
    linkSync(join(root, 'other', 'foreign'), join(tree.path, 'hard'))
    for (const path of [
      '../other/foreign',
      '/tmp/file',
      'C:/private',
      'task.ts:secret',
      'NUL',
      'a\\b',
      'a//b',
      '.git',
      'link/foreign',
      'hard',
    ]) {
      await expect(review.files(tree, path)).rejects.toThrow()
    }
    await expect(open('win32').files(tree, 'task.ts')).rejects.toThrow()
    await expect(
      review.files({ ...tree, isolation: 'shared-readonly' }, 'task.ts'),
    ).rejects.toThrow()
  })
  it('lists visible files, bounds previews, and refuses binary input', async () => {
    const review = open()
    writeFileSync(join(tree.path, '.env'), 'private')
    writeFileSync(join(tree.path, 'secret.pem'), 'private')
    expect((await review.files(tree, '')).entries).toEqual([{ name: 'task.ts', directory: false }])
    writeFileSync(join(tree.path, 'binary'), Buffer.from([0, 33]))
    writeFileSync(join(tree.path, 'large'), 'a'.repeat(512 * 1024 + 1))
    for (const path of ['binary', 'large', '.env', 'secret.pem'])
      await expect(review.files(tree, path)).rejects.toThrow()
  })
  it('binds feedback to exact file bytes, location and an existing line', async () => {
    const review = open()
    const { text, version } = await review.files(tree, 'task.ts')
    expect(text).toBe('first\nsecond\n')
    if (!version) throw Error('missing version')
    const input = {
      sessionId: 's',
      operationId: 'op',
      epoch: 1,
      path: 'task.ts',
      line: 2,
      version,
      text: 'test',
    }
    expect(await review.feedback(tree, input)).toContain('第 2 行')
    await expect(review.feedback(tree, { ...input, line: 3 })).rejects.toThrow()
    writeFileSync(join(tree.path, 'other.ts'), text ?? '')
    await expect(review.feedback(tree, { ...input, path: 'other.ts' })).rejects.toThrow()
    writeFileSync(join(tree.path, 'task.ts'), 'new')
    await expect(review.feedback(tree, input)).rejects.toThrow()
  })
  it('compares committed and pending work with the merge base and includes preflight outcomes', async () => {
    const git = async (...args: string[]) => {
      const res = await commands.run({ command: 'git', args, cwd: tree.path, timeoutMs: 15000 })
      if (!res.ok || res.data.exitCode !== 0) throw Error('fixture git failed')
    }
    const commit = () =>
      git(
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-m',
        'fixture',
      )
    await git('init', '-b', 'main')
    await git('add', 'task.ts')
    await commit()
    await git('checkout', '-b', 'agent')
    writeFileSync(join(tree.path, 'task.ts'), 'new\n')
    writeFileSync(join(tree.path, '.env'), 'private')
    await git('add', 'task.ts', '.env')
    await commit()
    writeFileSync(join(tree.path, 'task.ts'), 'new\nmore\n')
    writeFileSync(join(tree.path, 'notes.txt'), 'untracked')
    const result = await open().diff(tree)
    expect(result.text).toContain('+new')
    expect(result.text).toContain('+more')
    expect(result.text).toContain('notes.txt')
    expect(result.text).not.toContain('private')
    expect(result.preflight).toEqual(['Worktree · 未通过', 'Tests · 已跳过'])
    linkSync(join(tree.path, 'task.ts'), join(root, 'outside'))
    await expect(open().diff(tree)).rejects.toThrow(/含链接/u)
    rmSync(join(tree.path, 'task.ts'))
    expect((await open().diff(tree)).text).toContain('deleted file mode')
  })
})
