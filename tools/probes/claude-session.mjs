// Offline test only. Copy into the disposable directory as documented in docs/v3-claude-probe.md.
import assert from 'node:assert/strict'
import { log } from 'node:console'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:net'
import { resolve } from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { getSessionMessages, query } from '@anthropic-ai/claude-agent-sdk'

assert.match(process.cwd(), /^\/tmp\/teskra-claude-[\w.-]+\/work$/)
assert.equal(process.env.HOME, resolve('../home'))
assert.equal(process.env.CLAUDE_CONFIG_DIR, resolve('../config'))
assert.equal(process.env.ANTHROPIC_API_KEY, 'local-probe-key')
assert.equal(process.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:1')
await assert.rejects(
  new Promise((ok, fail) => {
    const server = createServer()
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => server.close(ok))
  }),
  { code: 'EPERM' },
)

const pathToClaudeCodeExecutable = resolve('../claude-pipe')
async function run(resume) {
  const prompt = new PassThrough({ objectMode: true })
  const q = query({
    prompt,
    options: {
      pathToClaudeCodeExecutable,
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: {},
      tools: [],
      extraArgs: { bare: null, print: null, 'replay-user-messages': null },
      includePartialMessages: true,
      resume,
      canUseTool: async () => ({ behavior: 'deny', message: 'fixture' }),
    },
  })
  const init = await q.initializationResult()
  assert.equal(init.claude_code_version, '2.1.358')
  assert.deepEqual(await q.mcpServerStatus(), [])
  assert.deepEqual(await q.interrupt(), { still_queued: [] })
  log('CLI', init.claude_code_version, 'pid', init.pid)
  const ids = [randomUUID(), randomUUID()]
  let sid,
    results = 0,
    completed = 0
  const states = []
  for (const uuid of ids)
    prompt.write({
      type: 'user',
      uuid,
      session_id: '',
      parent_tool_use_id: null,
      message: { role: 'user', content: '/cost' },
    })
  for await (const m of q) {
    if (m.type === 'command_lifecycle') {
      states.push(ids.indexOf(m.command_uuid) + ' ' + m.state)
      if (m.state === 'completed' && ++completed === ids.length) prompt.end()
    } else if (m.type === 'result') {
      sid ??= m.session_id
      assert.ok(sid)
      assert.equal(sid, m.session_id)
      assert.equal(m.subtype, 'success')
      assert.equal(m.num_turns, 0)
      assert.equal(m.duration_api_ms, 0)
      results++
    }
  }
  log(sid, results, states)
  assert.equal(results, ids.length)
  assert.deepEqual(states, [
    '0 queued',
    '0 started',
    '1 queued',
    '0 completed',
    '1 started',
    '1 completed',
  ])
  return sid
}

// Synthetic CLI endpoint. Only the SDK's callback and response mapping are under test.
async function simulate() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const endpoint = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    killed: false,
    kill() {
      this.killed = true
    },
  })
  const prompt = new PassThrough({ objectMode: true })
  const lines = createInterface({ input: stdin })[Symbol.asyncIterator]()
  const receive = async () => JSON.parse((await lines.next()).value)
  const send = (x) => stdout.write(JSON.stringify(x) + '\n')
  const q = query({
    prompt,
    options: {
      pathToClaudeCodeExecutable,
      spawnClaudeCodeProcess: () => endpoint,
      canUseTool: async (name, input, ctx) => {
        assert.equal(ctx.requestId, 'req-' + name)
        assert.equal(ctx.toolUseID, 'tool-' + name)
        if (name === 'AskUserQuestion')
          return { behavior: 'allow', updatedInput: { ...input, answers: { Pick: 'A' } } }
        return { behavior: 'deny', message: 'test' }
      },
    },
  })
  const ready = q.initializationResult()
  const init = await receive()
  assert.equal(init.request.subtype, 'initialize')
  send({
    type: 'control_response',
    response: {
      request_id: init.request_id,
      subtype: 'success',
      response: { commands: [], models: [] },
    },
  })
  await ready
  const question = {
    question: 'Pick',
    header: 'Test',
    options: [
      { label: 'A', description: 'Alpha' },
      { label: 'B', description: 'Beta' },
    ],
    multiSelect: false,
  }
  for (const [tool_name, input] of [
    ['AskUserQuestion', { questions: [question] }],
    ['Read', { file_path: 'fixture.txt' }],
  ]) {
    const request_id = 'req-' + tool_name
    send({
      type: 'control_request',
      request_id,
      request: { subtype: 'can_use_tool', tool_name, tool_use_id: 'tool-' + tool_name, input },
    })
    const { response } = await receive()
    assert.equal(response.request_id, request_id)
    assert.equal(response.subtype, 'success')
    assert.equal(response.response.toolUseID, 'tool-' + tool_name)
    assert.equal(response.response.behavior, tool_name === 'AskUserQuestion' ? 'allow' : 'deny')
    if (tool_name === 'AskUserQuestion')
      assert.equal(response.response.updatedInput.answers.Pick, 'A')
    log('fixture', request_id, response.response.behavior)
  }
  prompt.end()
  stdout.end()
  endpoint.exitCode = 0
  endpoint.emit('exit', 0, null)
  q.close()
}

const id = await run()
const history = await getSessionMessages(id, { dir: process.cwd() })
assert.deepEqual(
  history.map((m) => m.type),
  ['user', 'user'],
)
assert.equal(await run(id), id)
await simulate()
log('PASS')
