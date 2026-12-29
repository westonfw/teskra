import type { Stats } from 'node:fs'
import { lstat, mkdir, opendir, realpath, rmdir } from 'node:fs/promises'
import { devNull } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

import { IPC_PATH_MAX, type WebProjectCandidate, type WebProjectDirectory } from '@teskra/contracts'
import { containsSecretValue } from '@teskra/runtime/redact'
import type { RuntimeServices } from '@teskra/runtime/runtime/compose'
import { hostWorkspaceRef } from '@teskra/runtime/workspace/runtime'
import { requireWeb, unwrap, WebFault } from './common'

const reserved =
  /^(?:con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|git~[0-9]+) *(?:\.|$)/i
const blocked = /^(?:\$recycle\.bin|system volume information|ntuser\.dat|appdata)$/i
const skipScan = /^(?:node_modules|vendor|dist|build|target|coverage|out|__pycache__)$/i
const unavailable = '请在主机授权范围内选择可访问的真实目录，不支持链接或隐藏目录。'
const changed = '目录已变化，请刷新后重试。'

function permitted(name: string) {
  return (
    !!name &&
    !name.startsWith('.') &&
    !/[. ]$/u.test(name) &&
    !/[\\/:"<>|?*\p{Cc}\p{Cf}]/u.test(name) &&
    !reserved.test(name) &&
    !blocked.test(name)
  )
}

function under(root: string, path: string) {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

// Check the original components before resolve() can erase a traversal. Reject
// Windows drive-relative paths, device paths, alternate streams and UNC shares.
function absolute(input: string) {
  const { root } = parse(input)
  requireWeb(
    input.length <= IPC_PATH_MAX &&
      isAbsolute(input) &&
      (root === '/' || /^[a-z]:[\\/]$/i.test(root)) &&
      !input.startsWith('//'),
    unavailable,
  )
  const parts = input
    .slice(root.length)
    .split(sep === '/' ? '/' : /[\\/]/u)
    .filter(Boolean)
  const path = resolve(input)
  requireWeb(
    path !== dirname(path) &&
      !/^\/(?:dev|proc|sys|boot|etc|run)(?:\/|$)/u.test(path) &&
      !/^\/mnt(?:$|\/[a-z](?:$|\/(?:windows|programdata|program files(?: \(x86\))?)(?:\/|$)))/i.test(
        path,
      ) &&
      !/^[a-z]:\\(?:windows|programdata|program files(?: \(x86\))?)(?:\\|$)/i.test(path),
    unavailable,
  )
  for (const [index, name] of parts.entries()) {
    // Windows' default temp directory is underneath AppData.
    const temp = /^appdata$/i.test(name) && /^local\/temp\//i.test(parts.slice(index + 1).join('/'))
    requireWeb(temp || permitted(name), unavailable)
  }
  return path
}

async function filesystem<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof WebFault) throw error
    throw new WebFault(unavailable)
  }
}

export async function projectRoot(input: string): Promise<string> {
  const path = absolute(input)
  return filesystem(async () => {
    const { root } = parse(path)
    let current = root
    for (const part of path.slice(root.length).split(sep)) {
      current = join(current, part)
      requireWeb((await lstat(current)).isDirectory(), unavailable)
    }
    const canonical = await realpath(path)
    requireWeb(relative(path, canonical) === '', unavailable)
    return canonical
  })
}

async function marker(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new WebFault(unavailable)
  }
}

async function gitMarker(path: string) {
  const git = await marker(join(path, '.git'))
  requireWeb(
    git || !((await marker(join(path, 'HEAD'))) && (await marker(join(path, 'objects')))),
    '不支持将裸仓库作为项目。',
  )
  return git
}

async function containingRepository(selected: string) {
  let path = selected
  for (;;) {
    const metadata = await gitMarker(path)
    // A sandbox may reserve an empty .git directory in a shared ancestor.
    // A gitfile, a link, or any actual metadata always blocks direct mode.
    const emptyAncestor =
      metadata?.isDirectory() &&
      path !== selected &&
      (await filesystem(async () => {
        const dir = await opendir(join(path, '.git'))
        try {
          return (await dir.read()) === null
        } finally {
          await dir.close()
        }
      }))
    if (metadata && !emptyAncestor) return path
    const parent = dirname(path)
    if (parent === path) return
    path = parent
  }
}

// Recheck even previously accepted folders before launching a direct session.
export async function verifyProjectFolder(input: string): Promise<void> {
  requireWeb(
    !(await containingRepository(await projectRoot(input))),
    '此目录位于 Git 仓库中，请选择仓库根目录。',
  )
}

function cloneUrl(input: string) {
  const message = '仅支持不含凭据、查询参数或片段的 HTTPS 仓库地址。'
  requireWeb(
    input.length <= 2048 &&
      /^https:\/\/[^/]/i.test(input) &&
      !/[@?#%\\\s\p{Cc}]/u.test(input) &&
      !containsSecretValue(input),
    message,
  )
  const url = URL.parse(input)
  requireWeb(
    url?.protocol === 'https:' &&
      url.hostname &&
      url.pathname !== '/' &&
      !url.username &&
      !url.password,
    message,
  )
  return url.href
}

// Git 2.28 predates GIT_CONFIG_GLOBAL. Isolate HOME and XDG as well to avoid
// host URL rewrites, credential helpers, hooks, filters and inherited GIT_*.
export function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull,
    HOME: devNull,
    XDG_CONFIG_HOME: devNull,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'Never',
    GIT_ALLOW_PROTOCOL: 'https',
  }
  for (const key of [
    'PATH',
    'PATHEXT',
    'SystemRoot',
    'WINDIR',
    'ComSpec',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
  ]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return env
}

type ProjectServices = Pick<RuntimeServices, 'commands' | 'runtimeFor'>

export async function git(
  services: ProjectServices,
  cwd: string,
  args: string[],
  timeoutMs = 10_000,
  env?: NodeJS.ProcessEnv,
) {
  const runtime = unwrap(services.runtimeFor(hostWorkspaceRef()))
  requireWeb(runtime.hostNative)
  const result = await services.commands.run({
    command: 'git',
    runtime,
    cwd,
    env: { ...gitEnvironment(), ...env },
    timeoutMs,
    args: ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
  })
  requireWeb(result.ok, 'Git 操作失败或超时，请检查执行主机的 Git 和网络。')
  return result.data
}

async function gitAvailable(services: ProjectServices, path: string) {
  try {
    return (await git(services, path, ['--version'], 5_000)).exitCode === 0
  } catch (error) {
    if (!(error instanceof WebFault)) throw error
    return false
  }
}

// Only for an exact, canonical host selection. Explicit --workspace also
// supports linked worktrees and paths with hidden ancestors.
export async function inspectSelectedGit(
  services: ProjectServices,
  path: string,
): Promise<WebProjectCandidate> {
  requireWeb(
    isAbsolute(path) && dirname(path) !== path && !!(await gitMarker(path)),
    '请选择 Git 仓库根目录。',
  )
  const project = { path, name: basename(path), kind: 'git' as const }
  const top = await git(services, path, ['rev-parse', '--show-toplevel']).catch(async (error) => {
    if (!(await gitAvailable(services, path))) return null
    throw error
  })
  if (!top) return { ...project, ready: false, gitState: 'missing' }
  requireWeb(
    top.exitCode === 0 && relative(path, top.stdout.trimEnd()) === '',
    '无法确认 Git 仓库根目录，请在主机检查仓库。',
  )
  const head = await git(services, path, ['rev-parse', '--verify', '--abbrev-ref', 'HEAD'])
  if (head.exitCode !== 0) return { ...project, ready: false, gitState: 'unborn' }
  if (head.stdout.trim() === 'HEAD') return { ...project, ready: false, gitState: 'detached' }
  return { ...project, ready: true }
}

export function createProjectFiles(
  services: ProjectServices,
  roots: readonly string[],
  validateRoot?: (root: string) => boolean,
) {
  const allowed = (path: string) =>
    roots.some((root) => under(root, path) && (!validateRoot || validateRoot(root)))

  async function locate(input: string, expected?: Stats) {
    requireWeb(allowed(absolute(input)), unavailable)
    const path = await projectRoot(input)
    const stat = await filesystem(() => lstat(path))
    requireWeb(
      allowed(path) &&
        stat.isDirectory() &&
        (!expected || (stat.dev === expected.dev && stat.ino === expected.ino)),
      changed,
    )
    return { path, stat }
  }

  async function browse(input: string): Promise<WebProjectDirectory> {
    const { path, stat } = await locate(input)
    const parent = dirname(path)
    const entries: WebProjectDirectory['entries'] = []
    let truncated = false
    await filesystem(async () => {
      let count = 0
      for await (const item of await opendir(path)) {
        if (++count > 2048 || entries.length >= 512) {
          truncated = true
          break
        }
        if (!item.isDirectory() || !permitted(item.name)) continue
        const child = join(path, item.name)
        if (child.length <= IPC_PATH_MAX) entries.push({ name: item.name, path: child })
      }
    })
    await locate(path, stat)
    entries.sort((a, b) => a.name.localeCompare(b.name))
    return { path, ...(allowed(parent) ? { parent } : {}), entries, truncated }
  }

  async function inspect(
    input: string,
    suggestParent = false,
  ): Promise<WebProjectCandidate & { containing?: true }> {
    const { path, stat } = await locate(input)
    const metadata = await gitMarker(path)
    const name = basename(path)
    if (!metadata) {
      const parent = await containingRepository(path)
      if (parent) {
        requireWeb(suggestParent && parent !== path, '此目录位于 Git 仓库中，请选择仓库根目录。')
        requireWeb(
          allowed(parent),
          '此目录位于 Git 仓库中，请先授权所属仓库根目录，然后打开该仓库。',
        )
        const repository = await inspect(parent)
        await locate(path, stat)
        requireWeb(repository.kind === 'git', changed)
        return { ...repository, containing: true }
      }
      const available = await gitAvailable(services, path)
      await locate(path, stat)
      return {
        path,
        name,
        kind: 'folder',
        ready: false,
        ...(!available && { gitState: 'missing' as const }),
      }
    }
    requireWeb(
      metadata.isDirectory() && !(await marker(join(path, '.git', 'commondir'))),
      '关联工作树或子模块请由主机通过 --workspace 单独授权。',
    )
    const candidate = await inspectSelectedGit(services, path)
    await locate(path, stat)
    return candidate
  }

  async function scan(input: string): Promise<WebProjectCandidate[]> {
    const { path, stat } = await locate(input)
    const found: WebProjectCandidate[] = []
    const queue = [{ path, depth: 0 }]
    for (const dir of queue) {
      if (found.length >= 50) break
      try {
        const current = await locate(dir.path)
        if (await gitMarker(current.path)) {
          found.push(await inspect(current.path))
        } else if (dir.depth < 3 && queue.length < 256) {
          for (const entry of (await browse(current.path)).entries) {
            if (queue.length >= 256) break
            if (!skipScan.test(entry.name)) queue.push({ path: entry.path, depth: dir.depth + 1 })
          }
        }
      } catch (error) {
        // A single unreadable or linked child must not hide its siblings.
        if (!(error instanceof WebFault) || dir.depth === 0) throw error
      }
    }
    await locate(path, stat)
    return found
  }

  async function create(
    input: {
      parent: string
      name: string
      kind: 'git' | 'folder'
      url?: string | undefined
    },
    authorize: () => void,
  ): Promise<WebProjectCandidate> {
    const { path: parent, stat } = await locate(input.parent)
    requireWeb(
      permitted(input.name) && input.name.length <= 128 && input.name.trim() === input.name,
      '请输入有效的单个目录名。',
    )
    requireWeb(input.kind === 'git' || (input.kind === 'folder' && input.url === undefined))
    const url = input.url === undefined ? undefined : cloneUrl(input.url)
    const path = absolute(join(parent, input.name))
    await verifyProjectFolder(parent)
    await locate(parent, stat)
    authorize()
    try {
      await mkdir(path)
    } catch {
      throw new WebFault('无法创建目录，请检查写入权限或使用未占用的名称。')
    }
    const created = await locate(path)
    try {
      if (input.kind === 'git') {
        authorize()
        if (url) {
          const clone = await git(
            services,
            path,
            [
              '-c',
              'credential.helper=',
              '-c',
              'http.followRedirects=false',
              'clone',
              '--template=',
              '--no-recurse-submodules',
              '--',
              url,
              '.',
            ],
            120_000,
          )
          requireWeb(clone.exitCode === 0, '克隆失败，请检查 HTTPS 地址、网络和仓库公开访问权限。')
        } else {
          const init = await git(services, path, ['init', '--template=', '--initial-branch=main'])
          requireWeb(init.exitCode === 0, '无法初始化 Git 仓库。')
          await locate(path, created.stat)
          authorize()
          const commit = await git(services, path, [
            '-c',
            'user.name=Teskra',
            '-c',
            'user.email=teskra@localhost',
            'commit',
            '--allow-empty',
            '--no-gpg-sign',
            '-m',
            'Initial commit',
          ])
          requireWeb(commit.exitCode === 0, '新仓库已创建，初始提交失败，请在主机核对。')
        }
      }
      const project = await inspect(path)
      await locate(path, created.stat)
      authorize()
      requireWeb(project.kind === input.kind, changed)
      return project
    } catch (error) {
      // Never recursively remove files left by Git or another process.
      await locate(path, created.stat)
        .then(() => rmdir(path))
        .catch(() => undefined)
      throw error
    }
  }

  return { browse, scan, inspect, create }
}
