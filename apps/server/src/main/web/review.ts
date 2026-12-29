import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { IPC_TEXT_MAX, type WebApi } from '@teskra/contracts'
import { directoryFingerprint, type SessionDirectory } from '../native/resources'
import { redactSecrets } from '@teskra/runtime/redact'
import type { RuntimeServices } from '@teskra/runtime/runtime/compose'
import type { TeskraRuntime } from '@teskra/runtime/runtime/facade'
import { requireWeb, unwrap, WebFault } from './common'

const MAX_FILE = 512 * 1024
const MAX_ENTRIES = 1024
const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|git~[0-9]+)(?:\.|$)/i
function permitted(part: string): boolean {
  return (
    !!part &&
    !part.startsWith('.') &&
    !part.endsWith('.') &&
    !part.endsWith(' ') &&
    !/[\\/:\p{Cc}]/u.test(part) &&
    !reserved.test(part) &&
    !/\.(pem|p12|pfx|key)$/i.test(part)
  )
}
function under(root: string, path: string) {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

// Resolve every component, including Windows junctions. A host-native root is
// supplied by the authorized session, never by a client-provided absolute path.
async function locate(root: string, path: string) {
  let current = root
  if (path) {
    for (const part of path.split('/')) {
      requireWeb(permitted(part))
      current = join(current, part)
      requireWeb(!(await lstat(current)).isSymbolicLink())
    }
  }
  const canonical = await realpath(current)
  requireWeb(under(root, canonical) && relative(current, canonical) === '')
  return canonical
}

async function preview(
  tree: SessionDirectory,
  root: string,
  path: string,
): Promise<WebApi['files']['response']> {
  const target = await locate(root, path)
  const stat = await lstat(target)
  if (stat.isDirectory()) {
    const entries: WebApi['files']['response']['entries'] = []
    const dir = await opendir(target)
    let count = 0
    for await (const item of dir) {
      requireWeb(++count <= MAX_ENTRIES, '目录较大，请在本机查看。')
      if (!permitted(item.name) || (!item.isDirectory() && !item.isFile())) continue
      entries.push({ name: item.name, directory: item.isDirectory() })
    }
    const final = await lstat(await locate(root, path))
    requireWeb(final.dev === stat.dev && final.ino === stat.ino)
    entries.sort(
      (a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name),
    )
    return { entries }
  }
  requireWeb(
    stat.isFile() && stat.nlink === 1 && stat.size <= MAX_FILE,
    '仅预览 512 KiB 内的普通文本文件。',
  )
  const handle = await open(
    target,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  )
  try {
    const before = await handle.stat()
    requireWeb(
      before.dev === stat.dev &&
        before.ino === stat.ino &&
        before.isFile() &&
        before.nlink === 1 &&
        before.size <= MAX_FILE,
    )
    const buffer = Buffer.alloc(before.size)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      requireWeb(bytesRead > 0, '文件已变化，请刷新。')
      offset += bytesRead
    }
    const after = await lstat(await locate(root, path))
    requireWeb(
      after.dev === before.dev &&
        after.ino === before.ino &&
        after.nlink === 1 &&
        before.size === after.size &&
        before.ctimeMs === after.ctimeMs,
      '文件已变化，请刷新。',
    )
    requireWeb(!buffer.includes(0), '无法预览二进制文件。')
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    } catch {
      throw new WebFault('仅支持 UTF-8 文件。')
    }
    const version = createHash('sha256')
      .update(JSON.stringify([tree.workspaceId, tree.id, path]))
      .update(buffer)
      .digest('hex')
    return { entries: [], text: String(redactSecrets(text)), version }
  } finally {
    await handle.close()
  }
}

type ReviewRuntime = { worktree: Pick<TeskraRuntime['worktree'], 'preflight'> }
type ReviewServices = Pick<RuntimeServices, 'commands' | 'runtimeFor'> & {
  repositories: { workspaces: Pick<RuntimeServices['repositories']['workspaces'], 'getById'> }
}

export function createWebReview(runtime: ReviewRuntime, services: ReviewServices) {
  async function context(tree: SessionDirectory) {
    const ws = unwrap(services.repositories.workspaces.getById(tree.workspaceId))
    requireWeb(ws && ws.id === tree.workspaceId)
    const host = unwrap(services.runtimeFor(ws.runtime))
    requireWeb(host.hostNative && isAbsolute(tree.path))
    if (tree.isolation === 'direct') await directoryFingerprint(services, ws, tree)
    else requireWeb(tree.isolation === 'worktree')
    const root = await realpath(tree.path)
    requireWeb(relative(resolve(tree.path), root) === '' && (await lstat(tree.path)).isDirectory())
    return { host, root }
  }
  async function files(tree: SessionDirectory, path: string) {
    const { root } = await context(tree)
    const result = await preview(tree, root, path)
    if (tree.isolation === 'direct') await context(tree)
    return result
  }
  return {
    files,
    async feedback(tree: SessionDirectory, input: WebApi['feedback']['request']) {
      requireWeb(tree.isolation !== 'direct', '普通文件夹不支持 Git 审查反馈，请直接在会话中说明。')
      const { text, version } = await files(tree, input.path)
      requireWeb(
        text !== undefined && version === input.version,
        '文件已变化，请重新加载后再反馈。',
      )
      const lines = text.split('\n')
      const last = lines.length - Number(lines.at(-1) === '')
      requireWeb(
        Number.isSafeInteger(input.line) && input.line >= 1 && input.line <= last,
        '行号超出范围。',
      )
      const message =
        '代码审查 ' +
        JSON.stringify(input.path) +
        ' 第 ' +
        String(input.line) +
        ' 行，文件版本 ' +
        version +
        '\n' +
        input.text
      requireWeb(message.length <= IPC_TEXT_MAX, '反馈内容过长。')
      return message
    },
    async diff(
      tree: SessionDirectory,
      commits?: { from: string; to: string },
    ): Promise<WebApi['diff']['response']> {
      requireWeb(tree.isolation !== 'direct', '普通文件夹不支持 Git 变更对比。')
      const { host, root } = await context(tree)
      const git = async (args: string[]) => {
        const result = unwrap(
          await services.commands.run({
            runtime: host,
            cwd: root,
            command: 'git',
            args: ['--no-pager', '-c', 'core.fsmonitor=false', ...args],
            timeoutMs: 15000,
            maxBuffer: MAX_FILE,
          }),
        )
        requireWeb(result.exitCode === 0, '无法读取 Git 变更。')
        return result.stdout
      }
      const top = (await git(['rev-parse', '--show-toplevel'])).trimEnd()
      requireWeb(isAbsolute(top) && relative(root, await realpath(top)) === '')
      const base = (await git(['merge-base', 'HEAD', 'refs/heads/' + tree.baseBranch])).trim()
      requireWeb(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(base))
      const paths = [
        '--',
        '.',
        ':(exclude,glob)**/.*/**',
        ':(exclude,glob)**/.*',
        ...['pem', 'p12', 'pfx', 'key'].map((ext) => ':(exclude,glob,icase)**/*.' + ext),
      ]
      const diff = [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--no-renames',
        '--ignore-submodules=all',
      ]
      // Integration previews compare immutable, host-pinned commits. Never
      // include the mutable checkout or load files named by either commit.
      if (commits) {
        requireWeb(
          [commits.from, commits.to].every((ref) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(ref)),
        )
        const patch = await git([...diff, commits.from, commits.to, ...paths])
        return { text: String(redactSecrets(patch)), preflight: [] }
      }
      // A modified tracked file may have been replaced by a link since
      // checkout. Apply the same containment checks as the file viewer. A
      // deleted path has no working copy to read, only the original Git blob.
      const checkChanges = async () => {
        const changed = await git([...diff, '--name-only', '-z', '--diff-filter=d', base, ...paths])
        const files = changed.split('\0').filter(Boolean)
        requireWeb(files.length <= MAX_ENTRIES, '变更较多，请在本机查看。')
        const stamps = []
        for (const path of files) {
          const stat = await lstat(await locate(root, path))
          requireWeb(stat.isFile() && stat.nlink === 1, '无法预览含链接的变更。')
          stamps.push([path, stat.dev, stat.ino, stat.ctimeMs, stat.size])
        }
        return JSON.stringify(stamps)
      }
      const before = await checkChanges()
      const patch = await git([...diff, base, ...paths])
      requireWeb(before === (await checkChanges()), '文件已变化，请刷新。')
      const names = await git(['ls-files', '--others', '--exclude-standard', '-z', ...paths])
      const untracked = names.split('\0').filter((p) => p && p.split('/').every(permitted))
      const extra = untracked.map((p) => '未跟踪文件 ' + JSON.stringify(p)).join('\n')
      const status = unwrap(await runtime.worktree.preflight({ worktreeId: tree.id }))
      requireWeb(status.worktreeId === tree.id)
      return {
        text: String(redactSecrets([patch, extra].filter(Boolean).join('\n'))),
        preflight: status.checks.map(
          (c) => c.label + ' · ' + { pass: '通过', failed: '未通过', skipped: '已跳过' }[c.outcome],
        ),
      }
    },
  }
}
