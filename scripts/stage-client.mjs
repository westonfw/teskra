import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'
import { manifest, readJson, root, service } from './release-index.mjs'

// Build natively. The companion uses this Node executable and its ABI even
// when Electron embeds a different version of Node.
const { platform, arch } = process
if (
  !process.versions.node.startsWith('22.') ||
  process.config.variables.node_shared ||
  !['linux', 'win32'].includes(platform) ||
  !['x64', 'arm64'].includes(arch)
) {
  throw new Error('Build natively on Windows or Linux using the official Node 22 distribution')
}
const client = await readJson(join(root, 'apps/client/package.json'))
const staged = await readJson(join(service, 'package.json'))
if (
  staged.name !== '@teskra/server-release' ||
  client.version !== manifest.version ||
  staged.version !== manifest.version
) {
  throw new Error('Client and staged server must use the release version in package.json')
}

const bin = join(service, 'bin')
const executable = platform === 'win32' ? 'node.exe' : 'node'
const licensePath =
  process.env.TESKRA_NODE_LICENSE ||
  join(dirname(process.execPath), platform === 'win32' ? '.' : '..', 'LICENSE')
const license = await readFile(licensePath, 'utf8')
if (!license.includes('Node.js contributors'))
  throw new Error('Set TESKRA_NODE_LICENSE to the matching Node.js LICENSE')
await mkdir(bin, { recursive: true })
await writeFile(join(bin, 'LICENSE-node.txt'), license)
await copyFile(process.execPath, join(bin, executable))
if (platform === 'linux') await chmod(join(bin, executable), 0o755)

const modules = join(service, 'node_modules')
const requireService = createRequire(join(service, 'package.json'))
for (const name of Object.keys(staged.dependencies)) {
  if (!requireService.resolve(name).startsWith(modules + sep))
    throw new Error('Missing staged dependency ' + name)
}
// A packaging-time ABI mismatch must fail before generating the installer.
requireService('node-pty')
const Database = requireService('better-sqlite3')
new Database(':memory:').close()
console.log('Embedded Node', process.versions.node, platform, arch)
