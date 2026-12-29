import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import {
  lstat,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import type { WebApi, WebGitPreview } from '@teskra/contracts'
import { containsSecretValue } from '@teskra/runtime/redact'
import type { RuntimeServices } from '@teskra/runtime/runtime/compose'
import { requireWeb, WebFault } from './common'
import { git } from './project-files'

const changed = '目录、文件或 Git 状态已变化，请重新预览。'
const failed = 'Git 操作失败，请检查主机上的仓库状态和写入权限后重试。'
const initial = ['init', '--template=', '--initial-branch=main']
const ignoredDirs = [
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  'vendor',
  '.next',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  '.idea',
  '.ssh',
  '.aws',
  '.azure',
  '.docker',
  '.kube',
  '.codex',
  '.claude',
  '.gnupg',
]
const template = [
  ...ignoredDirs.map((name) => name + '/'),
  '*.log',
  '*.pyc',
  '.DS_Store',
  'Thumbs.db',
  '.env',
  '.env.*',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  '*.key',
  '*.pem',
  '*.p12',
  '*.pfx',
  '*.jks',
  '*.keystore',
  'id_rsa*',
  'id_ed25519*',
  'credentials.json',
  'secrets.json',
  '',
].join('\n')
const sensitive =
  /^(?:\.env(?:$|\.)|\.npmrc$|\.netrc$|\.pypirc$|\.git-credentials$|id_(?:rsa|dsa|ecdsa|ed25519)|(?:credentials?|secrets?|private[-_]?key|tokens?)(?:[._-]|$))|\.(?:pem|p12|pfx|key|jks|keystore|log|pyc)$|^(?:\.DS_Store|Thumbs.db)$/i
const reserved = /^(?:\.git|git~\d+|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

type Snapshot = { path: string; mode: string; data: Buffer }
// Never expose bytes through the API. Apply receives the newly recomputed
// preview, so even concurrent file writes cannot change the bytes committed.
const snapshots = new WeakMap<WebGitPreview, Snapshot[]>()

function commands(
  services: RuntimeServices,
  root: string,
  env?: NodeJS.ProcessEnv,
  authorize?: () => void,
) {
  return async (args: string[], message = failed) => {
    authorize?.()
    const result = await git(services, root, ['-c', 'core.splitIndex=false', ...args], 20_000, {
      GIT_ALLOW_PROTOCOL: '',
      GIT_NO_LAZY_FETCH: '1',
      ...env,
    })
    requireWeb(result.exitCode === 0, message)
    return result.stdout
  }
}
type Run = ReturnType<typeof commands>

async function temporary<T>(use: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), 'teskra-git-'))
  try {
    return await use(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function stat(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

async function snapshot(
  root: string,
  path: string,
  remaining: number,
): Promise<Snapshot | undefined> {
  if (
    path.length > 1024 ||
    /[\\:"<>|?*\p{Cc}\p{Cf}\ufffd]/u.test(path) ||
    containsSecretValue(path)
  )
    return
  const parts = path.split('/')
  if (
    parts.some(
      (part) =>
        !part ||
        /[. ]$/.test(part) ||
        reserved.test(part) ||
        sensitive.test(part) ||
        ignoredDirs.includes(part.toLowerCase()),
    )
  )
    return
  let dir = root
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part)
    if (
      !(await stat(dir))?.isDirectory() ||
      (await stat(join(dir, '.git'))) ||
      ((await stat(join(dir, 'HEAD'))) && (await stat(join(dir, 'objects'))))
    )
      return
  }
  const file = join(root, path)
  const before = await stat(file)
  if (
    !before?.isFile() ||
    before.nlink !== 1 ||
    before.size > Math.min(remaining, 4 * 1024 ** 2) ||
    relative(file, await realpath(file)) !== ''
  )
    return
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  )
  try {
    const actual = await handle.stat()
    requireWeb(
      actual.isFile() &&
        actual.nlink === 1 &&
        actual.dev === before.dev &&
        actual.ino === before.ino &&
        actual.ctimeMs === before.ctimeMs &&
        actual.size === before.size,
      changed,
    )
    const data = Buffer.alloc(actual.size)
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset)
      requireWeb(bytesRead > 0, changed)
      offset += bytesRead
    }
    requireWeb((await handle.stat()).ctimeMs === before.ctimeMs, changed)
    const text = data.toString('utf8')
    if (containsSecretValue(text) || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) return
    return { path, mode: actual.mode & 0o100 ? '100755' : '100644', data }
  } finally {
    await handle.close()
  }
}

async function emptyBranch(run: Run, root: string) {
  requireWeb(
    (await stat(join(root, '.git')))?.isDirectory(),
    '关联工作树请在执行主机完成首次提交。',
  )
  const index = await stat(join(root, '.git', 'index'))
  requireWeb(!index || (index.isFile() && index.nlink === 1), changed)
  const ref = (await run(['symbolic-ref', 'HEAD'], changed)).trimEnd()
  requireWeb(ref.startsWith('refs/heads/'), changed)
  requireWeb(
    !(await run(['ls-files', '--cached', '-z'])),
    '仓库已有暂存文件，请在执行主机完成首次提交或处理暂存区后重试。',
  )
  return ref.slice('refs/heads/'.length)
}

export async function previewGit(
  services: RuntimeServices,
  path: string,
  state: WebGitPreview['state'],
): Promise<WebGitPreview> {
  const run = commands(services, path)
  const preview: WebGitPreview = { path, state, token: '', files: [], skipped: 0, branches: [] }
  const digest = createHash('sha256')
  if (state === 'detached') {
    const head = (await run(['rev-parse', '--verify', 'HEAD'])).trim()
    requireWeb(oid.test(head), changed)
    preview.head = head
    preview.branches = (
      await run([
        'for-each-ref',
        '--points-at=' + head,
        '--format=%(refname:lstrip=2)',
        'refs/heads/',
      ])
    )
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(0, 512)
  } else if (state === 'folder' || state === 'unborn') {
    preview.branch = state === 'folder' ? 'main' : await emptyBranch(run, path)
    if (!(await stat(join(path, '.gitignore')))) preview.ignoreTemplate = template
    const list = [
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
      ...ignoredDirs.map((name) => '--exclude=' + name + '/'),
    ]
    // Respect nested .gitignore files before Git exists, with no writes to the project.
    const raw =
      state === 'unborn'
        ? await run(list)
        : await temporary(async (dir) => {
            await commands(services, dir)(initial)
            return run(['--git-dir=' + join(dir, '.git'), '--work-tree=' + path, ...list])
          })
    const names = raw.split('\0').filter(Boolean)
    const files: Snapshot[] = []
    let remaining = 32 * 1024 ** 2
    for (const name of names.slice(0, 4096)) {
      if (files.length >= 512 || !remaining) break
      const item = await snapshot(path, name, remaining)
      if (!item) continue
      remaining -= item.data.length
      files.push(item)
      preview.files.push({ path: name, size: item.data.length })
      digest.update(item.mode).update(item.data)
    }
    preview.skipped = names.length - files.length
    snapshots.set(preview, files)
  }
  preview.token = digest.update(JSON.stringify([path, preview])).digest('hex')
  return preview
}

// Hash immutable snapshots without invoking project-defined clean filters.
// Batch names and cache entries to stay under the Windows command line limit.
async function makeCommit(run: Run, scratch: string, files: Snapshot[]) {
  await run(['read-tree', '--empty'])
  const entries = new Set<string>()
  for (let start = 0; start < files.length; start += 20) {
    const batch = files.slice(start, start + 20)
    const names = await Promise.all(
      batch.map(async (item, i) => {
        const name = join(scratch, String(start + i))
        await writeFile(name, item.data, { flag: 'wx', mode: 0o600 })
        return name
      }),
    )
    const ids = (await run(['hash-object', '-w', '--no-filters', '--', ...names]))
      .trim()
      .split(/\r?\n/)
    requireWeb(ids.length === batch.length && ids.every((id) => oid.test(id)), failed)
    await run([
      'update-index',
      '--add',
      ...batch.flatMap(({ mode, path }, i) => {
        entries.add(mode + ' ' + ids[i] + ' 0\t' + path)
        return ['--cacheinfo', [mode, ids[i], path].join(',')]
      }),
    ])
  }
  const actual = (await run(['ls-files', '--stage', '-z'])).split('\0').filter(Boolean)
  requireWeb(actual.length === files.length && actual.every((entry) => entries.has(entry)), failed)
  const tree = (await run(['write-tree'])).trim()
  requireWeb(oid.test(tree), failed)
  const commit = (
    await run([
      '-c',
      'user.name=Teskra',
      '-c',
      'user.email=teskra@localhost',
      '-c',
      'commit.gpgSign=false',
      'commit-tree',
      tree,
      '-m',
      'Initial commit',
    ])
  ).trim()
  requireWeb(oid.test(commit), failed)
  return commit
}

export async function applyGit(
  services: RuntimeServices,
  path: string,
  preview: WebGitPreview,
  input: WebApi['projectGitApply']['request'],
  authorize: () => void,
  initialize: (init: () => Promise<string>) => Promise<void>,
): Promise<void> {
  const run = commands(services, path)
  const { branch, selected, createIgnore } = input
  if (preview.state === 'detached') {
    requireWeb(branch && preview.head && !selected.length && !createIgnore)
    const invalid = '分支名称无效，请使用有效的 Git 分支名。'
    requireWeb(
      !branch.startsWith('-') && !/^(?:HEAD|@)$/i.test(branch) && !/[\p{Cc}\p{Cf}]/u.test(branch),
      invalid,
    )
    requireWeb(
      (await run(['check-ref-format', '--branch', branch], invalid)).trimEnd() === branch,
      invalid,
    )
    const existing = preview.branches.includes(branch)
    if (existing)
      requireWeb(
        (await run(['rev-parse', '--verify', 'refs/heads/' + branch])).trim() === preview.head,
        changed,
      )
    requireWeb(
      (await run(['rev-parse', '--verify', '--abbrev-ref', 'HEAD'])).trim() === 'HEAD' &&
        (await run(['rev-parse', '--verify', 'HEAD'])).trim() === preview.head,
      changed,
    )
    authorize()
    await run(
      [
        'switch',
        '--no-guess',
        '--no-recurse-submodules',
        ...(existing ? [branch] : ['--no-track', '-c', branch, preview.head]),
      ],
      '切换分支失败，名称可能已占用或仓库正在执行其他操作。请选择新名称或在主机核对。',
    )
    return
  }
  const available = snapshots.get(preview)
  requireWeb(
    available && preview.branch && !branch && (!createIgnore || preview.ignoreTemplate),
    changed,
  )
  const files = selected.map((index) => {
    const item = available[index]
    requireWeb(item, changed)
    return item
  })
  if (createIgnore && preview.ignoreTemplate) {
    files.push({ path: '.gitignore', data: Buffer.from(preview.ignoreTemplate), mode: '100644' })
  }
  const metadata = join(path, '.git')
  if (preview.state === 'folder') {
    await initialize(() => run(initial, '初始化失败，请在执行主机检查 .git 和 Git 版本。'))
  }
  await temporary(async (dir) => {
    const index = join(dir, 'index')
    const commit = await makeCommit(
      commands(services, path, { GIT_INDEX_FILE: index }, authorize),
      dir,
      files,
    )
    const lockPath = join(metadata, 'index.lock')
    authorize()
    const lock = await open(lockPath, 'wx').catch(() => {
      throw new WebFault('暂存区正被使用或无法写入，请稍后重试。')
    })
    const original = await lock.stat()
    const ownsLock = async () => {
      const current = await stat(lockPath)
      return current?.dev === original.dev && current.ino === original.ino
    }
    try {
      try {
        requireWeb((await emptyBranch(run, path)) === preview.branch, changed)
        await lock.writeFile(await readFile(index))
      } finally {
        await lock.close()
      }
      if (createIgnore) {
        authorize()
        await writeFile(join(path, '.gitignore'), template, { flag: 'wx' }).catch(() => {
          throw new WebFault('无法新建 .gitignore，文件可能已存在，请重新预览。')
        })
      }
      requireWeb(await ownsLock(), changed)
      authorize()
      // Only create an absent branch. Never move an existing ref or reset files.
      await run(
        [
          'update-ref',
          '--no-deref',
          'refs/heads/' + preview.branch,
          commit,
          '0'.repeat(commit.length),
        ],
        changed,
      )
      requireWeb(await ownsLock(), '首次提交已完成，但暂存区发生变化，请在执行主机核对。')
      await rename(lockPath, join(metadata, 'index')).catch(() => {
        throw new WebFault('首次提交已完成，但暂存区更新失败，请在执行主机核对。')
      })
    } catch (error) {
      if (await ownsLock()) await unlink(lockPath).catch(() => undefined)
      throw error
    }
  })
}
