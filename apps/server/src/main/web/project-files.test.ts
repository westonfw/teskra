import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse, sep } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCommandRunner, type CommandRunner } from '@teskra/runtime/process/command-runner'
import { createWorkspaceRuntime, hostWorkspaceRef } from '@teskra/runtime/workspace/runtime'
import { unwrap, WebFault } from './common'
import {
  createProjectFiles,
  inspectSelectedGit,
  projectRoot,
  verifyProjectFolder,
} from './project-files'

const commands = createCommandRunner()
const runtime = unwrap(createWorkspaceRuntime(hostWorkspaceRef()))
const services = { commands, runtimeFor: createWorkspaceRuntime }
const authorize = () => undefined
let sandbox: string
let root: string
let projects: ReturnType<typeof createProjectFiles>

beforeEach(async () => {
  sandbox = await realpath(await mkdtemp(join(tmpdir(), 'teskra-web-projects-')))
  root = join(sandbox, '授权 目录')
  await mkdir(root)
  projects = createProjectFiles(services, [root])
})
afterEach(async () => {
  await rm(sandbox, { recursive: true, force: true, maxRetries: 5 })
})

async function git(cwd: string, ...args: string[]) {
  const result = unwrap(
    await commands.run({
      command: 'git',
      runtime,
      args,
      cwd,
      timeoutMs: 10_000,
    }),
  )
  expect(result.exitCode).toBe(0)
  return result.stdout.trim()
}

describe('host directory authorization', () => {
  it('rechecks the identity of the grant before returning results', async () => {
    let checks = 0
    const files = createProjectFiles(services, [root], (grant) => grant === root && ++checks <= 2)
    await expect(files.browse(root)).rejects.toThrow(WebFault)
  })

  it('bounds directory listings and limits a scan to a single import batch', async () => {
    const names = Array.from({ length: 514 }, (_, index) => join(root, 'project-' + String(index)))
    await Promise.all(names.map((path) => mkdir(join(path, '.git'), { recursive: true })))
    const listing = await projects.browse(root)
    expect(listing.truncated).toBe(true)
    expect(listing.entries).toHaveLength(512)
    const files = createProjectFiles(
      {
        ...services,
        commands: {
          run(request) {
            const stdout = request.args?.includes('--show-toplevel') ? request.cwd! : 'main'
            return Promise.resolve({ ok: true, data: { exitCode: 0, stdout, stderr: '' } })
          },
        },
      },
      [root],
    )
    expect(await files.scan(root)).toHaveLength(50)
  })

  it('lists real directories, rechecks changing roots and never offers a parent above them', async () => {
    const child = join(root, 'project')
    const sibling = root + '-outside'
    await mkdir(child)
    await mkdir(sibling)
    await mkdir(join(root, '.ssh'))
    await writeFile(join(root, 'note'), 'private')
    await symlink(sibling, join(root, 'outside'), 'junction')
    await symlink(child, join(root, 'alias'), 'junction')
    const roots: string[] = []
    const files = createProjectFiles(services, roots)
    await expect(files.browse(root)).rejects.toThrow(WebFault)
    roots.push(await projectRoot(root))
    expect(await files.browse(root)).toEqual({
      path: root,
      entries: [{ name: 'project', path: child }],
      truncated: false,
    })
    expect(await files.browse(child)).toMatchObject({ parent: root, entries: [] })
    for (const path of [
      sibling,
      root + sep + '..' + sep + parse(root).base,
      join(root, '.ssh'),
      join(root, 'note'),
      join(root, 'alias'),
      join(root, 'outside'),
    ]) {
      await expect(files.inspect(path)).rejects.toThrow(WebFault)
      await expect(files.browse(path)).rejects.toThrow(WebFault)
      await expect(files.scan(path)).rejects.toThrow(WebFault)
    }
    roots.length = 0
    await expect(files.inspect(child)).rejects.toThrow(WebFault)
  })

  it('rejects disk roots, hidden paths, device namespaces and linked ancestors', async () => {
    await mkdir(join(sandbox, '.teskra'))
    await mkdir(join(root, 'inner'))
    await symlink(root, join(sandbox, 'link'), 'junction')
    for (const path of [
      parse(root).root,
      '/mnt',
      '/mnt/c',
      '/mnt/c/Windows',
      '',
      '.',
      '../',
      'C:',
      'C:relative',
      'C:\\',
      '\\\\server\\share',
      '\\\\?\\C:\\foo',
      '\\\\.\\C:\\foo',
      '//server/share',
      join(sandbox, '.teskra'),
      join(sandbox, 'link', 'inner'),
    ])
      await expect(projectRoot(path)).rejects.toThrow(WebFault)
  })

  it('rejects path components that could escape or alias a directory on Windows', async () => {
    const check = vi.fn()
    for (const name of [
      '',
      '.',
      '..',
      '.git',
      '.ssh',
      'AppData',
      'A/B',
      'A\\B',
      'foo:stream',
      'NUL',
      'COM1.xyz',
      'lpt²',
      'CONOUT$',
      'git~1',
      'dir.',
      'dir ',
      'name\n',
      'A|B',
      'C:relative',
      '../x',
    ]) {
      await expect(projects.create({ parent: root, name, kind: 'folder' }, check)).rejects.toThrow(
        WebFault,
      )
    }
    expect(check).not.toHaveBeenCalled()
    expect((await projects.browse(root)).entries).toEqual([])
  })

  it('creates only new directories and never overwrites existing data or a symlink', async () => {
    const folder = { parent: root, name: 'scratch', kind: 'folder' as const }
    await expect(
      projects.create(folder, () => {
        throw new WebFault('过期')
      }),
    ).rejects.toThrow('过期')
    const path = join(root, folder.name)
    expect(existsSync(path)).toBe(false)
    expect(await projects.create(folder, authorize)).toEqual({
      path,
      name: folder.name,
      kind: 'folder',
      ready: false,
    })
    await writeFile(join(path, 'keep'), 'user data')
    await expect(projects.create({ ...folder, kind: 'git' }, authorize)).rejects.toThrow(WebFault)
    await symlink(path, join(root, 'alias'), 'junction')
    await expect(
      projects.create({ ...folder, name: 'alias', kind: 'git' }, authorize),
    ).rejects.toThrow(WebFault)
    expect(await readFile(join(path, 'keep'), 'utf8')).toBe('user data')
    expect(existsSync(join(path, '.git'))).toBe(false)
  })
})

describe('Git project discovery and creation', () => {
  it('reports a missing Git executable without hiding the direct folder option', async () => {
    const missing = createProjectFiles(
      {
        ...services,
        commands: {
          async run() {
            return { ok: false, error: { code: 'UNKNOWN', message: 'ENOENT', retryable: true } }
          },
        },
      },
      [root],
    )
    expect(await missing.inspect(root)).toMatchObject({
      kind: 'folder',
      ready: false,
      gitState: 'missing',
    })
    await git(root, 'init', '--template=')
    expect(await missing.inspect(root)).toMatchObject({
      kind: 'git',
      ready: false,
      gitState: 'missing',
    })
  })

  it('retains explicitly selected linked worktrees under hidden ancestors', async () => {
    const source = await projects.create({ parent: root, name: 'source', kind: 'git' }, authorize)
    const path = join(root, '.hidden', 'worktree')
    await git(source.path, 'worktree', 'add', '-b', 'topic', path)
    await expect(projects.inspect(path)).rejects.toThrow(WebFault)
    expect(await inspectSelectedGit(services, path)).toEqual({
      path,
      name: 'worktree',
      kind: 'git',
      ready: true,
    })
  })

  it('initializes main with an empty commit using a command-local identity', async () => {
    const name = '试验 项目'
    const path = join(root, name)
    expect(await projects.create({ parent: root, kind: 'git', name }, authorize)).toEqual({
      path,
      name,
      kind: 'git',
      ready: true,
    })
    expect(await git(path, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect(await git(path, 'log', '-1', '--format=%an')).toBe('Teskra')
    expect(await git(path, 'ls-files')).toBe('')
    expect(await readFile(join(path, '.git', 'config'), 'utf8')).not.toContain('teskra@localhost')
    await git(path, 'checkout', '--detach', 'HEAD')
    expect(await projects.inspect(path)).toMatchObject({ kind: 'git', ready: false })
  })

  it('identifies unborn repos and prevents folder sessions inside a Git checkout', async () => {
    const child = join(root, 'nested')
    await mkdir(child)
    expect(await projects.inspect(child)).toMatchObject({ kind: 'folder', ready: false })
    await git(root, 'init', '--template=')
    expect(await projects.inspect(root)).toMatchObject({ kind: 'git', ready: false })
    await expect(projects.inspect(child)).rejects.toThrow('仓库根目录')
    await expect(verifyProjectFolder(child)).rejects.toThrow('仓库根目录')
    await expect(
      projects.create({ parent: child, name: 'nested', kind: 'folder' }, authorize),
    ).rejects.toThrow(WebFault)
  })

  it('does not follow linked Git metadata or mistake a bare repository for a folder', async () => {
    const external = join(sandbox, 'external')
    await mkdir(external)
    await git(external, 'init', '--template=')
    for (const name of ['linked', 'symlink', 'bare']) {
      const path = join(root, name)
      await mkdir(path)
      if (name === 'linked')
        await writeFile(join(path, '.git'), 'gitdir: ' + join(external, '.git'))
      if (name === 'symlink') await symlink(join(external, '.git'), join(path, '.git'), 'junction')
      if (name === 'bare') await git(path, 'init', '--template=', '--bare')
      await expect(projects.inspect(path)).rejects.toThrow(WebFault)
      await expect(verifyProjectFolder(path)).rejects.toThrow(WebFault)
    }
    expect(await projects.scan(root)).toEqual([])
  })

  it('stops scanning at repositories, hidden/dependency trees and the depth limit', async () => {
    const visible = join(root, 'one', 'two', 'repo')
    for (const path of [
      visible,
      join(visible, 'child'),
      join(root, 'ignore', 'me', 'too', 'deep'),
      join(root, 'node_modules', 'dep'),
      join(root, '.hidden', 'private'),
    ]) {
      await mkdir(path, { recursive: true })
      await git(path, 'init', '--template=')
    }
    expect(await projects.scan(root)).toEqual([
      { path: visible, name: 'repo', kind: 'git', ready: false, gitState: 'unborn' },
    ])
  })
})

describe('HTTPS clone', () => {
  it('rejects credentials, unsafe protocols, options and unsupported URL components before creation', async () => {
    const check = vi.fn()
    for (const url of [
      '',
      '--upload-pack=bad',
      'http://example.org/a',
      'ssh://example.org/a',
      'file:///tmp/repo',
      'git@host:org/repo.git',
      'https://example.org',
      'https://user:pass@example.org/a',
      'https://example.org/a?token=q',
      'https://example.org/a#ref',
      'https://example.org/a%0d',
      'https://example.org/ghp_example',
      'https://example.org\\@attacker/a',
    ]) {
      await expect(
        projects.create({ parent: root, kind: 'git', name: 'clone', url }, check),
      ).rejects.toThrow(WebFault)
    }
    expect(check).not.toHaveBeenCalled()
    expect(existsSync(join(root, 'clone'))).toBe(false)
  })

  it('uses a noninteractive, credential-free Git process and can clone into a fresh empty directory', async () => {
    const source = await projects.create({ parent: root, name: 'source', kind: 'git' }, authorize)
    const url = 'https://example.org/org/public.git'
    let cloned = false
    const transport: CommandRunner = {
      run(request) {
        if (!request.args?.includes('clone')) return commands.run(request)
        cloned = true
        expect(request.command).toBe('git')
        expect(request.timeoutMs).toBe(120_000)
        expect(request.args.slice(-3)).toEqual(['--', url, '.'])
        expect(request.args).toContain('--no-recurse-submodules')
        expect(request.args).toContain('credential.helper=')
        expect(request.args).toContain('http.followRedirects=false')
        expect(request.env).toMatchObject({
          GIT_ALLOW_PROTOCOL: 'https',
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_NOSYSTEM: '1',
          GCM_INTERACTIVE: 'Never',
        })
        // Exercise Git's real argument parsing and checkout without a network dependency.
        return commands.run({
          ...request,
          args: request.args.map((arg) => (arg === url ? source.path : arg)),
          env: { ...request.env, GIT_ALLOW_PROTOCOL: 'file' },
        })
      },
    }
    const files = createProjectFiles({ ...services, commands: transport }, [root])
    const checkout = await files.create(
      { parent: root, name: 'checkout', kind: 'git', url },
      authorize,
    )
    expect(cloned).toBe(true)
    expect(checkout.ready).toBe(true)
    expect(await git(checkout.path, 'rev-parse', 'HEAD')).toBe(
      await git(source.path, 'rev-parse', 'HEAD'),
    )
  })

  it('preserves concurrent writes on failure and never returns raw Git errors', async () => {
    const target = join(root, 'failed')
    const files = createProjectFiles(
      {
        ...services,
        commands: {
          async run() {
            await writeFile(join(target, 'keep'), 'data')
            return { ok: true, data: { exitCode: 128, stdout: '', stderr: 'private detail' } }
          },
        },
      },
      [root],
    )
    await expect(
      files.create(
        {
          parent: root,
          name: 'failed',
          kind: 'git',
          url: 'https://example.org/repo',
        },
        authorize,
      ),
    ).rejects.toThrow(/^克隆失败[^a-z]*HTTPS[^a-z]*$/u)
    expect(await readFile(join(target, 'keep'), 'utf8')).toBe('data')
  })
})
