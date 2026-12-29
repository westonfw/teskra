// Only index the exact file names listed
// below. Builder diagnostics and unpacked applications must stay local.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve, sep } from 'node:path'

export const root = resolve(import.meta.dirname, '..')
export const service = join(root, 'dist', 'service')
export const release = join(root, 'dist', 'release')
export const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'))
export const manifest = await readJson(join(root, 'package.json'))
const { version } = manifest

if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))
  throw new Error('Invalid root package version')
export const serverName = 'Teskra-Server-' + version + '.tar.gz'
function clientName(platform, arch) {
  // electron-builder uses the AppImage architecture spelling on Linux.
  const cpu = platform === 'linux' && arch === 'x64' ? 'x86_64' : arch
  return (
    'Teskra-Client-' +
    version +
    '-' +
    platform +
    '-' +
    cpu +
    (platform === 'win' ? '.exe' : '.AppImage')
  )
}

async function digest(name) {
  const source = join(release, name)
  const metadata = await lstat(source)
  if (!metadata.isFile() || !metadata.size) throw new Error('Invalid artifact ' + name)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(source)) hash.update(chunk)
  return { name, size: metadata.size, sha256: hash.digest('hex') }
}

// Do not load code from an unsigned download during --verify. During a local
// build, check the actual post-filter resources before indexing an installer.
async function checkPackagedClient(files) {
  const windows = process.platform === 'win32'
  const prefix = windows ? 'win' : 'linux'
  const directory = [...files].find(
    (file) => file.startsWith(prefix + '-') && file.endsWith('-unpacked'),
  )
  if (!directory) throw new Error('Missing unpacked client resources')
  const base = join(release, directory, 'resources', 'service')
  const pkg = await readJson(join(base, 'package.json'))
  if (pkg.name !== '@teskra/server-release' || pkg.version !== version)
    throw new Error('Missing or mismatched packaged server')
  const resolveService = createRequire(join(base, 'package.json')).resolve
  for (const name of Object.keys(pkg.dependencies)) {
    if (!resolveService(name).startsWith(join(base, 'node_modules') + sep))
      throw new Error('Missing packaged dependency ' + name)
  }
  const target = process.platform + '-' + process.arch
  const required = [
    'bin/LICENSE-node.txt',
    windows ? 'bin/node.exe' : 'bin/node',
    'server/companion.mjs',
    'server/host.mjs',
    'web/web.html',
    'node_modules/better-sqlite3/prebuilds/' + target + '.node',
    windows
      ? 'node_modules/node-pty/prebuilds/' + target + '/conpty.node'
      : 'node_modules/node-pty/build/Release/pty.node',
  ]
  for (const path of required) {
    if (!(await lstat(join(base, path))).isFile())
      throw new Error('Invalid packaged resource ' + path)
  }
}

export async function indexRelease({ verify = false, webOnly = false } = {}) {
  const artifacts = [await digest(serverName)]
  if (!webOnly) {
    const files = new Set(await readdir(release))
    for (const platform of ['win', 'linux'])
      for (const arch of ['x64', 'arm64']) {
        const name = clientName(platform, arch)
        if (files.has(name)) artifacts.push(await digest(name))
      }
    if (
      !verify &&
      !artifacts.some(
        (entry) =>
          entry.name === clientName(process.platform === 'win32' ? 'win' : 'linux', process.arch),
      )
    ) {
      throw new Error(
        'Missing client for this platform. Use --web-only for a standalone Web release.',
      )
    }
    if (!verify) await checkPackagedClient(files)
  }
  artifacts.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const json = JSON.stringify({ version, node: manifest.engines.node, artifacts }, null, 2) + '\n'
  const hashes = [
    ...artifacts,
    { name: 'release.json', sha256: createHash('sha256').update(json).digest('hex') },
  ]
  const sums = hashes.map(({ name, sha256 }) => sha256 + '  ' + name + '\n').join('')
  for (const [name, contents] of [
    ['release.json', json],
    ['SHA256SUMS.txt', sums],
  ]) {
    const path = join(release, name)
    if (verify) {
      if ((await readFile(path, 'utf8')) !== contents)
        throw new Error(name + ' does not match the release files')
    } else await writeFile(path, contents)
  }
  console.log(
    verify ? 'Verified release' : 'Indexed release',
    version,
    artifacts.map((a) => a.name).join(', '),
  )
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const args = process.argv.slice(2)
  if (args.some((arg) => !['--web-only', '--verify'].includes(arg)))
    throw new Error('Expected --web-only or --verify')
  await indexRelease({ verify: args.includes('--verify'), webOnly: args.includes('--web-only') })
}
