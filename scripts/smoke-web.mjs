import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { createCommandRunner } from '../apps/desktop/out/server/host.mjs'
import { runWebFixture } from './web-fixture.mjs'
import { testWeb } from './test-web.mjs'
const accepted = []
let checkout
const ids = new Set()
const testProvider = {
  agent: {
    agentType: 'fake',
    command: 'test',
    args: [],
    protocol: 'codex',
    name: 'Test Agent',
    canSteer: true,
  },
  async probe() {
    return { login: 'authenticated', models: [{ id: 'test-model', name: 'Test Model' }] }
  },
  async open(input) {
    assert.equal(input.model, 'test-model')
    checkout = input.cwd
    const providerSessionId = input.providerSessionId ?? randomUUID()
    ids.add(providerSessionId)
    let interrupted = false
    return {
      providerSessionId,
      canSteer: true,
      async run(text, confirm) {
        accepted.push(text)
        confirm()
        if (text.includes('审批')) {
          const id = randomUUID()
          const approved = await input.onApproval({ id, text: '查看 README.md' })
          input.onApprovalSettled(id, 'accepted')
          if (!approved) return 'interrupted'
        }
        if (interrupted) return 'interrupted'
        input.onDelta('收到：')
        await delay(90)
        input.onDelta(text)
        return 'completed'
      },
      async interrupt() {
        interrupted = true
      },
      async steer(text) {
        input.onActivity(text)
      },
      async close() {
        interrupted = true
      },
    }
  },
}
await runWebFixture(testProvider, async ({ host, origin, start }) => {
  const commands = createCommandRunner()
  async function git(...args) {
    const result = await commands.run({ command: 'git', cwd: checkout, args, timeoutMs: 10000 })
    assert.ok(result.ok && result.data.exitCode === 0)
    return result.data.stdout.trimEnd()
  }
  await testWeb({
    url: origin,
    code: host.pair('control'),
    pair: (role) => host.pair(role),
    async detachCheckout() {
      const original = await git('branch', '--show-current')
      assert.match(original, /^agent\/web-/)
      await git('checkout', '--detach')
      return () => git('checkout', original)
    },
    revoke: () => host.revoke(host.devices().find((d) => d.role === 'read').id),
    async restart() {
      await host.close()
      host = await start()
      return host.pair('control')
    },
  })
  assert.equal(ids.size, 1)
  assert.equal(accepted.length, 4)
  assert.equal(accepted.filter((text) => text === '恢复后发送一次').length, 1)
  // Exercise the actual host journal after the browser has disconnected.
  // The queue survives host restarts but never bypasses identity or drift checks.
  let cookie = ''
  async function post(method, data) {
    const res = await globalThis.fetch(origin + '/api/' + method, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: origin,
        'Content-Type': 'application/json',
        'X-Teskra-Version': '1',
      },
      body: JSON.stringify(data),
    })
    if (method === 'pair') cookie = res.headers.get('set-cookie').split(';')[0]
    const result = await res.json()
    if (!result.ok) throw new Error(result.error.message)
    return result.data
  }
  const snapshot = await post('pair', { code: host.pair('control') })
  const [s] = snapshot.sessions
  assert.equal(snapshot.defaultAgent, 'fake')
  assert.equal(s.model, 'test-model')
  const selection = { workspaceId: s.workspaceId, agentType: s.agentType }
  await assert.rejects(
    post('create', {
      ...selection,
      title: 'unsupported',
      operationId: randomUUID(),
      model: 'unlisted-model',
    }),
  )
  await assert.rejects(post('inspectAgent', { ...selection, accountProfileId: 'not-ours' }))
  await assert.rejects(post('setDefaultAgent', { agentType: 'unregistered' }))
  assert.equal((await post('state', {})).sessions.length, 1)
  assert.ok(!s.providerSessionId)
  const common = { sessionId: s.id, epoch: s.epoch }
  const waitFor = async (status) => {
    const end = Date.now() + 10000
    while (Date.now() < end) {
      const page = await post('read', { sessionId: s.id, after: 0 })
      if (page.session.status === status && (status !== 'idle' || !page.session.queued)) return page
      await delay(60)
    }
    throw new Error('Expected session status ' + status)
  }
  await writeFile(join(checkout, 'untracked.txt'), 'changed during hibernation')
  const send = { ...common, type: 'send', text: 'new intent', operationId: randomUUID() }
  await Promise.all([post('command', send), post('command', send)])
  assert.equal((await waitFor('paused')).queuedMessages.length, 1)
  assert.equal(accepted.length, 4)
  await post('command', { ...common, type: 'resume', operationId: randomUUID() })
  await waitFor('idle')
  assert.equal(accepted.length, 5)
  assert.equal(ids.size, 1)
  await post('command', { ...send, text: '审批', operationId: randomUUID() })
  const until = Date.now() + 10000
  while (!(await post('read', { sessionId: s.id, after: 0 })).pendingRequestId) {
    if (Date.now() > until) throw new Error('Approval not requested')
    await delay(60)
  }
  await host.close()
  host = await start()
  const restored = await post('pair', { code: host.pair('control') })
  assert.ok(restored.sessions[0].epoch > s.epoch)
  assert.equal((await waitFor('paused')).pendingRequestId, null)
  await assert.rejects(post('command', send))
  assert.equal(accepted.length, 6)
  console.log(
    'Worktree drift, concurrent duplicate sends, shutdown and stale host commands passed.',
  )
})
