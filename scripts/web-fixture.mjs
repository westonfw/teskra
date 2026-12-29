import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { createServer } from 'node:net'
import { once } from 'node:events'

import assert from 'node:assert/strict'
import { startWebHost, createCommandRunner } from '../apps/desktop/out/server/host.mjs'

export async function runWebFixture(testProvider, test, secure = false) {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const origin = (secure ? 'https://127.0.0.1:' : 'http://127.0.0.1:') + socket.address().port
  socket.close()
  await once(socket, 'close')
  const root = await mkdtemp(join(tmpdir(), 'teskra-browser-'))
  const repo = join(root, 'repo')
  const projects = join(root, 'projects')
  const commands = createCommandRunner()
  const options = {
    origin,
    trust: true,
    workspaces: [repo],
    projectRoots: [projects],
    home: join(root, 'home'),
    assets: resolve('apps/desktop/out/web'),
    testProvider,
  }
  let host
  try {
    if (secure) {
      const result = await commands.run({
        command: 'openssl',
        cwd: root,
        args: [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-days',
          '1',
          '-subj',
          '/CN=127.0.0.1',
          '-addext',
          'subjectAltName=IP:127.0.0.1',
          '-keyout',
          'test.key',
          '-out',
          'test.pem',
        ],
        timeoutMs: 15000,
      })
      assert.ok(result.ok && result.data.exitCode === 0, 'The TLS smoke test requires OpenSSL.')
      options.tls = {
        cert: await readFile(join(root, 'test.pem')),
        key: await readFile(join(root, 'test.key')),
      }
    }
    await mkdir(projects)
    await mkdir(repo)
    await writeFile(join(repo, 'README.md'), '# Web fixture\nExample text\n')
    for (const args of [
      ['init', '-b', 'main'],
      ['add', 'README.md'],
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-m',
        'fixture',
      ],
    ]) {
      const result = await commands.run({ command: 'git', cwd: repo, args, timeoutMs: 10000 })
      assert.ok(result.ok && result.data.exitCode === 0)
    }
    const start = async () => {
      host = await startWebHost(options)
      return host
    }
    await test({ origin, host: await start(), start, root, ca: options.tls?.cert })
  } finally {
    await host?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  }
}
