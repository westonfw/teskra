import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join, relative, sep } from 'node:path'
import { create } from 'tar'
import {
  indexRelease,
  manifest,
  readJson,
  release,
  root,
  serverName,
  service,
} from './release-index.mjs'

if (!process.versions.node.startsWith('22.')) throw new Error('Release builds require Node 22')
const server = await readJson(join(root, 'apps/server/package.json'))
const lock = await readJson(join(root, 'package-lock.json'))
const { version, engines, license } = manifest
if (lock.lockfileVersion !== 3 || lock.version !== version || server.version !== version)
  throw new Error('Synchronize release versions and npm lockfile first')
const dependencies = Object.fromEntries(
  Object.entries(server.dependencies).filter(([id]) => !id.startsWith('@teskra/')),
)
const name = '@teskra/server-release'
const pkg = {
  name,
  version,
  private: true,
  license,
  type: 'module',
  engines,
  scripts: { start: 'node scripts/web.mjs', web: 'node scripts/web.mjs' },
  dependencies,
}

// Project the npm v3 lock graph, preserving nested dependencies and platform
// specific optional packages. Copying every non-dev record would also pull
// in the Web UI and other workspace packages. Never re-resolve version ranges.
const packages = { '': { name, version, license, dependencies, engines } }
function visit(parent, id, optionalPeer = false) {
  let path
  for (let base = parent; ; base = base.slice(0, Math.max(0, base.lastIndexOf('/node_modules/')))) {
    path = (base ? base + '/' : '') + 'node_modules/' + id
    if (lock.packages[path]) break
    if (!base) {
      if (optionalPeer) return
      throw new Error('Missing locked dependency ' + id + ' from ' + parent)
    }
  }
  const entry = lock.packages[path]
  if (entry.link || entry.dev || !entry.integrity || !entry.resolved)
    throw new Error('Invalid runtime dependency ' + path)
  if (
    !parent &&
    (entry.version !== dependencies[id] || lock.packages['apps/server/node_modules/' + id])
  ) {
    throw new Error(
      'A server dependency needs its exact hoisted version in the root lockfile: ' + id,
    )
  }
  if (packages[path]) return
  packages[path] = entry
  for (const child of Object.keys({ ...entry.dependencies, ...entry.optionalDependencies }))
    visit(path, child)
  for (const peer of Object.keys(entry.peerDependencies ?? {}))
    visit(path, peer, entry.peerDependenciesMeta?.[peer]?.optional)
}
for (const id of Object.keys(dependencies)) visit('', id)
const standaloneLock = { name, version, lockfileVersion: 3, requires: true, packages }

const dist = join(root, 'dist')
await mkdir(dist, { recursive: true })
if (!(await lstat(dist)).isDirectory()) throw new Error('dist must be a local directory')
// Do not merge with a previous build or delete it. Inspect both paths before
// rotating either, and refuse to move unmarked, nonempty directories.
const marker = '.teskra-release'
const signature = 'Teskra generated artifacts v1\n'
const previous = []
const existing = await readdir(dist)
for (const path of [service, release]) {
  if (!existing.includes(basename(path))) continue
  if (!(await lstat(path)).isDirectory()) throw new Error('Expected a local directory at ' + path)
  const files = await readdir(path)
  if (!files.length) continue
  if (!files.includes(marker) || (await readFile(join(path, marker), 'utf8')) !== signature)
    throw new Error('Refusing to move an unrelated directory: ' + path)
  previous.push(path)
}
if (previous.length) {
  const backup = await mkdtemp(join(dist, 'previous-'))
  for (const path of previous) await rename(path, join(backup, basename(path)))
  console.log('Previous release retained at', backup)
}
for (const path of [service, release]) {
  await mkdir(path, { recursive: true })
  await writeFile(join(path, marker), signature, { flag: 'wx' })
}

const out = join(root, 'apps/server/out')
const files = ['package.json', 'package-lock.json', '.npmrc', 'LICENSE', 'scripts/web.mjs']
async function stageFile(source, destination) {
  if (!(await lstat(source)).isFile())
    throw new Error('Expected a regular build file: ' + destination)
  const path = join(service, destination)
  await mkdir(dirname(path), { recursive: true })
  await copyFile(source, path)
}
await stageFile(join(root, 'LICENSE'), 'LICENSE')
await stageFile(join(root, 'scripts/web.mjs'), 'scripts/web.mjs')
for (const directory of ['server', 'web']) {
  for (const item of await readdir(join(out, directory), {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!item.isFile()) continue
    const path = join(item.parentPath, item.name)
    const filename = relative(out, path).split(sep).join('/')
    if (
      !/^(?:server\/(?:host|companion|chunks\/[\w.-]+)\.mjs|web\/(?:web\.html|assets\/[\w.-]+\.(?:js|css|woff2?|png|svg|ico|webp)))$/u.test(
        filename,
      )
    )
      continue
    await stageFile(path, filename)
    files.push(filename)
  }
}
for (const file of ['server/host.mjs', 'server/companion.mjs', 'web/web.html']) {
  if (!files.includes(file)) throw new Error('Missing build output ' + file)
}
await writeFile(join(service, '.npmrc'), 'engine-strict=true\n')
for (const [file, contents] of [
  ['package.json', pkg],
  ['package-lock.json', standaloneLock],
]) {
  await writeFile(join(service, file), JSON.stringify(contents, null, 2) + '\n')
}
await create(
  {
    cwd: service,
    file: join(release, serverName),
    prefix: 'teskra-server',
    gzip: true,
    portable: true,
    noMtime: true,
  },
  files.sort(),
)
await indexRelease({ webOnly: true })
