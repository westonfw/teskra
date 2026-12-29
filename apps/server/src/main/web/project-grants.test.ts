import { lstatSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'

import { createTeskraPaths } from '@teskra/runtime/paths'
import { createProjectGrants } from './project-grants'

const authorize = () => undefined
const allow = (path: string, remember = true) =>
  ({ action: 'allow', path, remember, confirm: true }) as const
const revoke = (path: string) => ({ action: 'revoke', path, confirm: true }) as const

async function fixture() {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'teskra-web-grants-')))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
  const paths = createTeskraPaths({ TESKRA_HOME: home })
  const file = paths.webProjectGrants()
  const first = join(home, '项目 A')
  const second = join(home, '项目 AB')
  await mkdir(first)
  await mkdir(second)
  function identity(path: string) {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    return stat?.isDirectory() ? String(stat.ino) : undefined
  }
  const start = (scope: string[] = []) =>
    createProjectGrants({ paths, identity, local: true, scope })
  return { file, first, second, paths, identity, start }
}

it('keeps the shared roots array live across concurrent changes, remembers only explicit grants', async () => {
  const { first, second, start, file } = await fixture()
  const active = await start()
  const roots = active.roots
  await Promise.all([
    active.change(allow(first), authorize),
    active.change(allow(second), authorize),
    active.change(revoke(first), authorize),
    active.allow(first),
  ])
  expect(roots).toEqual([second, first])
  expect(active.valid(first)).toBe(true)
  expect(active.list()).toEqual([
    { path: second, remembered: true, state: 'active' },
    { path: first, remembered: false, state: 'active' },
  ])
  if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
  const next = await start()
  expect(next.roots).toEqual([second])
  await next.change(allow(second, false), authorize)
  expect(next.valid(second)).toBe(true)
  expect((await start()).list()).toEqual([])
})

it('does not restore outside an explicit scope, even with a shared path prefix', async () => {
  const { first, second, start } = await fixture()
  const active = await start()
  await active.change(allow(second), authorize)
  const scoped = await start([first])
  expect(scoped.list()).toEqual([{ path: second, remembered: true, state: 'inactive' }])
  expect(scoped.roots).toEqual([])
  expect(scoped.valid(second)).toBe(false)
  await scoped.change(allow(second), authorize)
  expect(scoped.valid(second)).toBe(true)
})

it('invalidates a replaced directory at runtime and restart until explicit reauthorization', async () => {
  const { first, start } = await fixture()
  const active = await start()
  await active.change(allow(first), authorize)
  await rename(first, first + '-old')
  await mkdir(first)
  expect(active.valid(first)).toBe(false)
  const next = await start()
  expect(next.roots).toEqual([])
  expect(next.list()).toEqual([{ path: first, remembered: true, state: 'changed' }])
  await next.allow(first)
  expect(next.list()).toEqual([{ path: first, remembered: false, state: 'active' }])
  expect((await start()).roots).toEqual([])
  await next.change(allow(first), authorize)
  expect((await start()).valid(first)).toBe(true)
  await rm(first, { recursive: true })
  await next.change(revoke(first), authorize)
  expect((await start()).list()).toEqual([])
})

it('rechecks the device after path validation before writing or publishing', async () => {
  const { first, second, start, file } = await fixture()
  const active = await start()
  let checks = 0
  await expect(
    active.change(allow(first), () => {
      if (++checks > 1) throw new Error('revoked')
    }),
  ).rejects.toThrow('revoked')
  expect(active.roots).toEqual([])
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
  await active.change(allow(second), authorize)
  expect((await start()).roots).toEqual([second])
})

it('does not read, expose, or modify local grants on a remote server', async () => {
  const { first, second, paths, start, identity } = await fixture()
  await (await start()).change(allow(first), authorize)
  const read = vi.spyOn(paths, 'webProjectGrants')
  const remote = await createProjectGrants({ paths, identity, local: false, scope: [] })
  expect(remote.list()).toEqual([])
  await expect(remote.change(allow(second), authorize)).rejects.toThrow()
  await expect(remote.change(revoke(first), authorize)).rejects.toThrow()
  await remote.allow(second)
  expect(remote.roots).toEqual([second])
  expect(read).not.toHaveBeenCalled()
  read.mockRestore()
  expect((await start()).roots).toEqual([first])
})

it('preserves other runtimes and does not import their roots', async () => {
  const { first, second, start, file } = await fixture()
  const other = {
    runtime: { kind: 'wsl', distro: 'other-test-distro' },
    path: first,
    identity: 'unavailable',
  }
  await writeFile(file, JSON.stringify({ version: 1, grants: [other] }))
  const active = await start()
  expect(active.list()).toEqual([])
  await active.change(allow(second), authorize)
  expect(JSON.parse(await readFile(file, 'utf8')).grants).toContainEqual(other)
  expect((await start()).roots).toEqual([second])
})

it('refuses to overwrite malformed or externally changed files without blocking temporary grants', async () => {
  const { first, second, start, file } = await fixture()
  const active = await start()
  await writeFile(file, '{invalid')
  await expect(active.change(allow(first), authorize)).rejects.toThrow()
  expect(active.roots).toEqual([])
  const next = await start()
  expect(next.warning).toBeTruthy()
  await expect(next.change(allow(first), authorize)).rejects.toThrow()
  await next.change(allow(second, false), authorize)
  expect(next.roots).toEqual([second])
  expect(await readFile(file, 'utf8')).toBe('{invalid')
})
