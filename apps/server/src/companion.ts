// Private child of the local client. Runs under Node 22 with the same Web
// bundle and data lock as the CLI. No administration endpoint on the network.
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  companionEnvelope,
  companionPrefix,
  localOrigin,
  type CompanionFrame,
} from '@teskra/contracts/companion'
import { startWebHost } from './main/web/host'

function send(frame: CompanionFrame) {
  process.stdout.write(companionPrefix + JSON.stringify(frame) + '\n')
}
async function main() {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  // The selector may exit while the runtime is still starting. Treat a
  // closed pipe as a shutdown request and let the host release the data lock.
  const stop = () => input.close()
  process.stdout.on('error', stop)
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  const lines = input[Symbol.asyncIterator]()
  const host = await startWebHost({
    origin: localOrigin,
    assets: fileURLToPath(new URL('../web/', import.meta.url)),
    workspaces: [],
    trust: false,
  })
  let last = 0
  const timer = setInterval(() => {
    try {
      const count = host.pendingCount()
      if (last !== count) {
        last = count
        send({ type: 'pending', count })
      }
    } catch {
      stop()
    }
  }, 5000)
  try {
    send({ type: 'ready' })
    for (;;) {
      const line = await lines.next()
      if (line.done) break
      if (line.value.length > 32768) break
      const parsed = companionEnvelope.safeParse(JSON.parse(line.value))
      if (!parsed.success) break
      const { id, request } = parsed.data
      if (request.action === 'quit') break
      try {
        if (request.action === 'allow') await host.allowRoot(request.path)
        if (request.action === 'revoke') host.revoke(request.device)
        send({
          type: 'response',
          id,
          ok: true,
          ...(request.action === 'devices' && { devices: host.devices() }),
          ...(request.action === 'pair' && { code: host.pair(request.role) }),
        })
      } catch {
        send({ type: 'response', id, ok: false })
      }
    }
  } finally {
    clearInterval(timer)
    input.close()
    await host.close()
  }
}
void main().catch(() => {
  process.stdin.destroy()
  process.exitCode = 1
})
