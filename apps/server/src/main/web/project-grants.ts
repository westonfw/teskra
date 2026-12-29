import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, sep } from 'node:path'
import { z } from 'zod'

import {
  IPC_PATH_MAX,
  ipcPathSchema,
  workspaceRuntimeRefSchema,
  type WebApi,
  type WebProjectGrant,
} from '@teskra/contracts'
import type { TeskraPaths } from '@teskra/runtime/paths'
import { hostWorkspaceRef } from '@teskra/runtime/workspace/runtime'
import { requireWeb, WebFault } from './common'
import { projectRoot } from './project-files'

const limit = 256
const maxBytes = 1024 * 1024
const damaged = '无法读取本机目录授权文件。请检查 web-project-grants.json，修复前仅可使用临时授权。'
const changed = '授权目录已变化，请重新选择。'
const record = z.strictObject({
  runtime: workspaceRuntimeRefSchema,
  path: ipcPathSchema.refine((path) => !/[\p{Cc}]/u.test(path)),
  identity: z
    .string()
    .min(1)
    .max(IPC_PATH_MAX * 3),
})
const format = z.strictObject({ version: z.literal(1), grants: z.array(record).max(1024) })
type Saved = z.infer<typeof record>
type Input = WebApi['projectGrant']['request']

interface Options {
  paths: TeskraPaths
  local: boolean
  scope: readonly string[]
  identity(path: string): string | undefined
}

function within(root: string, path: string) {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

function source(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return
  requireWeb(stat.isFile() && stat.size <= maxBytes, damaged)
  return readFileSync(file, 'utf8')
}

// The host already holds the exclusive data-root lock. Keep this bounded
// commit synchronous so no other queued command can revoke the device between
// the last authorization check, the rename and publication of the new roots.
function replace(file: string, previous: string | undefined, grants: Saved[]) {
  const contents = JSON.stringify({ version: 1, grants }, null, 2) + '\n'
  requireWeb(
    format.safeParse({ version: 1, grants }).success && Buffer.byteLength(contents) <= maxBytes,
    '目录授权记录过多，请先撤销不再使用的目录。',
  )
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    requireWeb(source(file) === previous, '授权文件已在主机上更改，请核对后重启服务。')
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(temp, contents, { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temp, file)
    return contents
  } catch (error) {
    if (error instanceof WebFault) throw error
    rmSync(temp, { force: true })
    throw new WebFault('无法保存目录授权，请检查主机数据目录的写入权限。')
  }
}

export async function createProjectGrants({ paths, local, scope, identity }: Options) {
  const runtime = hostWorkspaceRef()
  const file = local ? paths.webProjectGrants() : undefined
  const roots: string[] = []
  const pins = new Map<string, string>()
  const saved = new Map<string, string>()
  const others: Saved[] = []
  const inScope = (path: string) => !scope.length || scope.some((root) => within(root, path))
  let previous: string | undefined
  let warning: string | undefined

  function activate(path: string, key: string) {
    if (!pins.has(path)) roots.push(path)
    pins.set(path, key)
  }
  function valid(path: string) {
    return pins.has(path) && pins.get(path) === identity(path)
  }
  function list(): WebProjectGrant[] {
    return Array.from(new Set([...roots, ...saved.keys()]), (path) => ({
      path,
      // A CLI grant can intentionally reopen a replaced directory this time.
      // Do not imply that the new directory was remembered without consent.
      remembered: saved.has(path) && (!pins.has(path) || pins.get(path) === saved.get(path)),
      state: pins.has(path)
        ? valid(path)
          ? 'active'
          : 'changed'
        : inScope(path)
          ? 'changed'
          : 'inactive',
    }))
  }

  if (file) {
    try {
      previous = source(file)
      if (previous !== undefined) {
        const data = format.parse(JSON.parse(previous))
        for (const item of data.grants) {
          if (JSON.stringify(item.runtime) !== JSON.stringify(runtime)) {
            others.push(item)
            continue
          }
          requireWeb(
            isAbsolute(item.path) &&
              saved.size < limit &&
              !Array.from(saved.keys()).some((name) => relative(name, item.path) === ''),
            damaged,
          )
          saved.set(item.path, item.identity)
        }
      }
    } catch {
      saved.clear()
      warning = damaged
    }
    for (const [path, key] of saved) {
      // Invalid paths remain visible for explicit removal or re-authorization.
      if (!inScope(path)) continue
      const verified = await projectRoot(path).catch(() => undefined)
      if (verified === path && identity(path) === key) activate(path, key)
    }
  }

  let pending = Promise.resolve()
  function enqueue(action: () => Promise<void>) {
    const result = pending.then(action)
    // Each caller observes its own failure. Leave the next mutation runnable.
    pending = result.catch(() => undefined)
    return result
  }

  function persist(path: string, next: string | undefined) {
    if (saved.get(path) === next) return
    requireWeb(file && !warning, damaged)
    const grants = others.slice()
    for (const [name, key] of saved) {
      if (name !== path) grants.push({ runtime, path: name, identity: key })
    }
    if (next !== undefined) grants.push({ runtime, path, identity: next })
    previous = replace(file, previous, grants)
    if (next !== undefined) saved.set(path, next)
    else saved.delete(path)
  }

  async function grant(input: string, authorize: () => void, remember?: boolean) {
    const requested = await projectRoot(input).catch(() => {
      throw new WebFault(
        '无法授权。请填写本机已存在的文件夹绝对路径，不支持磁盘根目录、隐藏目录或链接。',
      )
    })
    const known = new Set([...roots, ...saved.keys()])
    // Deduplicate drive-letter and casing aliases, but never substitute a
    // different directory on a case-sensitive Windows volume.
    const path = [...known].find((name) => relative(name, requested) === '') ?? requested
    if (path !== requested) {
      requireWeb((await projectRoot(path)) === path, changed)
      const left = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      const right = lstatSync(requested, { bigint: true, throwIfNoEntry: false })
      requireWeb(left?.ino && right && left.ino === right.ino && left.dev === right.dev, changed)
    }
    authorize()
    requireWeb(known.has(path) || known.size < limit, '授权目录已达上限，请先撤销不再使用的目录。')
    const key = identity(path)
    requireWeb(key, changed)
    // Console and startup grants never modify the saved set.
    if (remember !== undefined) persist(path, remember ? key : undefined)
    activate(path, key)
  }

  function change(input: Input, authorize: () => void) {
    return enqueue(async () => {
      requireWeb(local && input.confirm, '仅本机控制设备可管理目录授权。')
      authorize()
      if (input.action === 'allow') return grant(input.path, authorize, input.remember)
      const { path } = input
      requireWeb(pins.has(path) || saved.has(path), '未找到该目录授权，请刷新。')
      // A missing or replaced directory must still be revocable without a stat.
      persist(path, undefined)
      if (pins.delete(path)) roots.splice(roots.indexOf(path), 1)
    })
  }

  function allow(path: string) {
    return enqueue(() => grant(path, () => undefined))
  }

  return { roots, valid, allow, list, change, ...(warning && { warning }) }
}
