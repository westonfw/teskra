import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi, afterEach } from 'vitest'
import { createEventBus } from '@teskra/runtime/events/event-bus'
import { createProcessManager } from '@teskra/runtime/process/process-manager'
import { createWorkspaceRuntime } from '@teskra/runtime/workspace/runtime'
import { approve, deferred, ProviderModelError, ProviderTurnError } from './common'
import { checkCliVersion, ProviderHandshakeError } from './compatibility'
import { claudeLogin, codexLogin, visibleModels } from './diagnostics'
import { openNativeProvider, probeNativeProvider, type NativeProviderInput } from './index'

// Deterministic test CLIs. No model, authentication or external process outside ProcessManager.
const codex = String.raw`
const emit = data => destination.write(JSON.stringify(data)+'\n')
const threadId='thread'
let n=0, turnId, started=false
const event=(method,data,id)=>emit({id,method,params:{threadId,turnId,...data}})
const finish=status=>event('turn/completed',{turn:{id:turnId,status}})
require('node:readline').createInterface({input:source}).on('line',line=>{
 const {method,params,id,result}=JSON.parse(line)
 const reply=result=>emit({id,result})
 switch(method){
 case 'initialize':
   return reply({userAgent:'teskra/'+(process.env.FIXTURE_VERSION||'0.180.0')+' (fixture)',codexHome:process.env.CODEX_HOME})
 case 'account/read':
   if(params.refreshToken!==false)process.exit(7)
   return reply({requiresOpenaiAuth:true,account:process.env.FIXTURE_OUT?null:{type:'chatgpt',email:'private'}})
 case 'model/list':
   if(params.includeHidden!==false)process.exit(7)
   return reply(params.cursor==='next'?{data:[{model:'chosen',displayName:'Selectable'}]}:{
     data:[{model:'secret',hidden:true},{model:'bad model'}],nextCursor:'next'
   })
 case 'thread/resume':
 case 'thread/start':
   if(process.env.FIXTURE_PROBE)process.exit(8)
   return reply({thread:{id:threadId,status:{type:'idle'}},model:process.env.FIXTURE_REJECT_MODEL?'other':params.model,cwd:params.cwd,sandbox:{type:'readOnly',networkAccess:!!process.env.FIXTURE_BAD_POLICY},approvalPolicy:params.approvalPolicy,approvalsReviewer:params.approvalsReviewer})
 case 'turn/start':
   turnId='turn'+(++n)
   reply({turn:{id:turnId,status:'inProgress'}})
   event('item/agentMessage/delta',{delta:'ignored',turnId:'stale'})
   event('item/agentMessage/delta',{delta:'ok'})
   const text=params.input[0].text
   if(text==='exit')process.exit(1)
   if(process.env.FIXTURE_FAILURE)
     return event('turn/completed',{turn:{id:turnId,...JSON.parse(process.env.FIXTURE_FAILURE)}})
   if(text==='wait'){
     setTimeout(()=>{started=true;event('turn/started',{turn:{id:turnId}})},60)
     return
   }
   if(text==='approve') {
     event('item/fileChange/requestApproval',{turnId:'stale',reason:'invalid'},'bad')
     return event('item/commandExecution/requestApproval',{command:'run-test'},'request')
   }
   return finish('completed')
 case 'turn/steer':
   if(!started||params.expectedTurnId!==turnId)process.exit(3)
   return reply({turnId})
 case 'turn/interrupt':
   if(!started||params.turnId!==turnId)process.exit(4)
   reply({})
   return finish('interrupted')
 case undefined:
   if(id==='bad'&&result.decision!=='decline')process.exit(5)
   if(id==='request')finish(result.decision==='accept'?'completed':'failed')
 }
})
`
const claude = String.raw`
const emit=data=>destination.write(JSON.stringify(data)+'\n')
let session_id,uuid,selected
const result=terminal_reason=>emit({type:'result',session_id,subtype:'success',is_error:false,user_message_uuid:uuid,terminal_reason})
require('node:readline').createInterface({input:source}).on('line',line=>{
 const m=JSON.parse(line)
 if(m.type==='control_request'){
   if(process.env.FIXTURE_PROBE&&(!process.argv.includes('--no-session-persistence')||process.argv.includes('--resume')||process.argv.includes('--session-id')))process.exit(8)
   if(m.request.subtype==='set_model'){
     selected=m.request.model
     if(process.env.FIXTURE_REJECT_MODEL)
       return emit({type:'control_response',response:{request_id:m.request_id,subtype:'error',error:'private'}})
   }
   const models=[{value:'alias',resolvedModel:'chosen',displayName:'Selectable',description:'private'},{value:'chosen'},{value:'bad model'}]
   const account=process.env.FIXTURE_OUT?{apiProvider:'firstParty',tokenSource:'none'}:{email:'private'}
   emit({type:'control_response',response:{request_id:m.request_id,subtype:'success',response:{claude_code_version:process.env.FIXTURE_VERSION||'2.1.358',settings_applied:!!m.request.settings&&!process.env.FIXTURE_BAD_POLICY,commands:[],models,account,still_queued:[]}}})
   if(m.request.subtype==='interrupt')result('aborted_streaming')
 }
 if(m.type==='user'){
   if(process.env.FIXTURE_PROBE||selected!==process.env.FIXTURE_MODEL)process.exit(8)
   uuid=m.uuid;session_id=m.session_id
   emit({type:'command_lifecycle',command_uuid:uuid,state:'started',session_id})
   if(process.env.FIXTURE_FAILURE){
     emit({type:'assistant',session_id,user_message_uuid:uuid,error:'unknown',message:{role:'assistant',content:[{type:'text',text:'private'}]}})
     return emit({type:'result',session_id,user_message_uuid:uuid,...JSON.parse(process.env.FIXTURE_FAILURE)})
   }
   if(m.message.content==='plain'){
     emit({type:'assistant',session_id,user_message_uuid:uuid,message:{role:'assistant',content:[{type:'text',text:'authentication_failed'}]}})
     return result('completed')
   }
   emit({type:'stream_event',session_id,event:{type:'content_block_delta',delta:{type:'text_delta',text:'hello'}}})
   emit({type:'assistant',session_id,message:{role:'assistant',content:[{type:'text',text:'hello'}]}})
   if(m.message.content==='wait')return
   if(m.message.content==='approve')return emit({type:'control_request',request_id:'request',request:{subtype:'can_use_tool',tool_name:'Edit',tool_use_id:'tool',input:{file_path:'a.txt'}}})
   result('completed')
 }
 if(m.type==='control_response'){
   if(m.response.request_id!=='request'||m.response.response.behavior!=='allow')process.exit(6)
   result('completed')
 }
})
`
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})
// In network-isolated Linux sandboxes Node may classify a stdio socketpair
// as an unknown handle. Use the actual file descriptors for the test CLI.
const transport = `
const fs=require('node:fs')
const source=process.platform==='win32'?process.stdin:fs.createReadStream(null,{fd:0})
const destination=process.platform==='win32'?process.stdout:fs.createWriteStream(null,{fd:1})
`
function setup(protocol: NativeProviderInput['protocol']) {
  const cwd = mkdtempSync(join(tmpdir(), 'teskra-provider-'))
  const r = createWorkspaceRuntime(
    process.platform === 'win32' ? { kind: 'windows' } : { kind: 'wsl', distro: 'Ubuntu' },
  )
  if (!r.ok) throw new Error('No runtime')
  const processes = createProcessManager({ events: createEventBus() })
  cleanups.push(async () => {
    await processes.disposeAll()
    rmSync(cwd, { recursive: true, force: true })
  })
  return {
    protocol,
    processes,
    runtime: r.data,
    command: process.execPath,
    cwd,
    args: ['-e', transport + (protocol === 'codex' ? codex : claude), '--'],
    env: { HOME: cwd, CLAUDE_CONFIG_DIR: cwd, CODEX_HOME: cwd },
    onDisconnect: vi.fn(),
    onApproval: vi.fn(async () => true),
    onApprovalSettled: vi.fn(),
    onDelta: vi.fn(),
    onPid: vi.fn(),
  } satisfies NativeProviderInput
}

describe('Claude user model configuration', () => {
  it.each(['model', 'ANTHROPIC_MODEL'])(
    'uses %s for probes and turns without loading user permissions or arbitrary environment',
    async (source) => {
      const input = setup('claude')
      const home = join(input.cwd, 'profile')
      mkdirSync(home)
      mkdirSync(join(input.cwd, '.claude'))
      writeFileSync(
        join(input.cwd, '.claude', 'settings.json'),
        JSON.stringify({
          env: { ANTHROPIC_BASE_URL: 'https://workspace.invalid' },
        }),
      )
      const api = {
        ANTHROPIC_BASE_URL: 'https://example.invalid',
        ANTHROPIC_AUTH_TOKEN: 'private-fixture-value',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'fixture-sonnet',
      }
      writeFileSync(
        join(home, 'settings.json'),
        JSON.stringify({
          model: source === 'model' ? 'fixture-model' : 'fallback',
          env: {
            ...api,
            ...(source === 'ANTHROPIC_MODEL' && { ANTHROPIC_MODEL: 'fixture-model' }),
            CLAUDE_CONFIG_DIR: '/wrong-home',
            NODE_OPTIONS: '--invalid-flag',
            UNRELATED_VALUE: 'forbidden',
          },
          permissions: { defaultMode: 'bypassPermissions' },
          hooks: { SessionStart: ['forbidden'] },
        }),
      )
      const spy = vi.spyOn(input.processes, 'startPipe')
      const env = { ...input.env, CLAUDE_CONFIG_DIR: home, FIXTURE_OUT: '1' }
      const info = await probeNativeProvider({ ...input, env })
      expect(info.login).toBe('unauthenticated')
      expect(JSON.stringify(info)).not.toContain(api.ANTHROPIC_AUTH_TOKEN)
      const provider = await openNativeProvider({ ...input, env })
      expect(await provider.run('next', vi.fn())).toBe('completed')
      await provider.close()
      expect(spy).toHaveBeenCalledTimes(2)
      for (const [request] of spy.mock.calls) {
        expect(request.env).toMatchObject({
          ...api,
          ANTHROPIC_MODEL: 'fixture-model',
          CLAUDE_CONFIG_DIR: home,
        })
        expect(request.env).not.toHaveProperty('NODE_OPTIONS')
        expect(request.env).not.toHaveProperty('UNRELATED_VALUE')
        expect(JSON.stringify(request.args)).not.toContain(api.ANTHROPIC_AUTH_TOKEN)
      }
      await probeNativeProvider(input)
      expect(spy.mock.calls[2]![0].env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN')
      expect(spy.mock.calls[2]![0].env).not.toHaveProperty('ANTHROPIC_BASE_URL')
    },
  )

  it('fails closed without exposing malformed profile content or starting a fallback CLI', async () => {
    const input = setup('claude')
    writeFileSync(join(input.cwd, 'settings.json'), '{"env": hidden-fixture-value}')
    const spy = vi.spyOn(input.processes, 'startPipe')
    expect(await probeNativeProvider(input)).toEqual({
      connected: false,
      login: 'unknown',
      models: [],
    })
    await expect(openNativeProvider(input)).rejects.toThrow(/^Invalid Claude user settings$/)
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('native CLI discovery', () => {
  it('leaves missing or externally managed credentials unknown', () => {
    expect(codexLogin({ account: null, requiresOpenaiAuth: false })).toBe('unknown')
    expect(codexLogin({ requiresOpenaiAuth: true })).toBe('unknown')
    expect(codexLogin({ account: { type: 'gcp' } })).toBe('unknown')
    expect(claudeLogin()).toBe('unknown')
    expect(claudeLogin({ apiProvider: 'firstParty' })).toBe('unknown')
    expect(claudeLogin({ apiProvider: 'bedrock', tokenSource: 'none' })).toBe('unknown')
  })

  it('filters malformed and secret metadata and bounds large provider lists', () => {
    const models = visibleModels('claude', [
      null,
      { value: 'sk-' + 'placeholder' },
      { value: '--flag' },
      { value: 'choice[1m]', displayName: 'private@example.test' },
      ...Array.from({ length: 200 }, (_, i) => ({ value: 'model-' + String(i) })),
    ])
    expect(models).toHaveLength(128)
    expect(models[0]).toEqual({ id: 'choice[1m]', name: 'choice[1m]' })
    expect(visibleModels('codex', {})).toEqual([])
  })
  it.each([
    ['codex', 'codex-cli 0.179.999', '0.179.999', false],
    ['codex', 'codex-cli 0.180.0', '0.180.0', true],
    ['codex', 'codex-cli 0.180.21', '0.180.21', true],
    ['codex', 'codex-cli 0.181.0', '0.181.0', true],
    ['codex', 'codex-cli 1.0.0', '1.0.0', false],
    ['claude', '2.1.357 (Claude Code)', '2.1.357', false],
    ['claude', '2.1.358 (Claude Code)', '2.1.358', true],
    ['claude', '2.1.401 (Claude Code)', '2.1.401', true],
    ['claude', '2.10.0 (Claude Code)', '2.10.0', true],
    ['claude', '3.1.358 (Claude Code)', '3.1.358', false],
  ] as const)('checks %s version %s', (protocol, output, version, compatible) => {
    expect(checkCliVersion(protocol, output)).toEqual({
      minimum: protocol === 'codex' ? '0.180.0' : '2.1.358',
      version,
      compatible,
    })
  })
  it.each([
    ['codex', 'codex-cli 0.181.0-beta.1'],
    ['codex', 'codex-cli 00.180.0'],
    ['codex', 'codex-cli 0.180.0 /private/path'],
    ['claude', undefined],
    ['claude', '2.1.359-beta (Claude Code)'],
    ['claude', '2.1.359 (Other)'],
    ['claude', '2.1.359 (Claude Code)\nsecret'],
  ] as const)('rejects malformed %s output without reflecting it', (protocol, output) => {
    expect(checkCliVersion(protocol, output)).toEqual({
      minimum: protocol === 'codex' ? '0.180.0' : '2.1.358',
      compatible: false,
    })
  })
})

describe.each(['codex', 'claude'] as const)('%s session over a ProcessManager pipe', (protocol) => {
  it.each([true, false])(
    'probes the account and usable models without a turn (logged in: %s)',
    async (authenticated) => {
      const input = setup(protocol)
      const env = { ...input.env, FIXTURE_PROBE: '1', FIXTURE_OUT: authenticated ? '' : '1' }
      const result = await probeNativeProvider({
        ...input,
        env,
        model: 'never',
        providerSessionId: 'never',
      })
      expect(result).toEqual({
        login: authenticated ? 'authenticated' : 'unauthenticated',
        models: [{ id: 'chosen', name: 'Selectable' }],
      })
      expect(input.onApproval).not.toHaveBeenCalled()
      expect(input.onDelta).not.toHaveBeenCalled()
      expect(input.onDisconnect).not.toHaveBeenCalled()
      expect(input.processes.list()).toEqual([])
    },
  )
  it('leaves login unknown on failed initialization and stops its child', async () => {
    const input = setup(protocol)
    const env = { ...input.env, FIXTURE_VERSION: 'unknown' }
    expect(await probeNativeProvider({ ...input, env })).toEqual({
      connected: false,
      login: 'unknown',
      models: [],
    })
    expect(input.processes.list()).toEqual([])
  })
  it('selects the requested model for new and resumed sessions', async () => {
    const input = setup(protocol)
    const env = { ...input.env, FIXTURE_MODEL: 'chosen' }
    const first = await openNativeProvider({ ...input, env, model: 'chosen' })
    expect(await first.run('next', vi.fn())).toBe('completed')
    await first.close()
    const resumed = await openNativeProvider({
      ...input,
      env,
      model: 'chosen',
      providerSessionId: first.providerSessionId,
    })
    expect(await resumed.run('next', vi.fn())).toBe('completed')
    await resumed.close()
  })
  it('rejects unavailable or unconfirmed model selections before sending a prompt', async () => {
    const input = setup(protocol)
    await expect(openNativeProvider({ ...input, model: 'missing' })).rejects.toThrow(
      ProviderModelError,
    )
    const env = { ...input.env, FIXTURE_REJECT_MODEL: '1' }
    await expect(openNativeProvider({ ...input, env, model: 'chosen' })).rejects.toThrow(
      ProviderModelError,
    )
    expect(input.onDelta).not.toHaveBeenCalled()
    expect(input.processes.list()).toEqual([])
  })
  it('allows a newer stable child only when it confirms the session policy', async () => {
    const input = setup(protocol)
    const env = { ...input.env, FIXTURE_VERSION: protocol === 'codex' ? '0.181.0' : '2.2.0' }
    const provider = await openNativeProvider({ ...input, env })
    await expect(provider.run('next', vi.fn())).resolves.toBe('completed')
    await provider.close()
    await expect(
      openNativeProvider({ ...input, env: { ...env, FIXTURE_BAD_POLICY: '1' } }),
    ).rejects.toThrow()
    expect(input.processes.list()).toEqual([])
  })
  it('checks the actual protocol version even after discovery', async () => {
    const input = setup(protocol)
    const env = { ...input.env, FIXTURE_VERSION: protocol === 'codex' ? '1.0.0' : '2.1.359-beta' }
    await expect(openNativeProvider({ ...input, env })).rejects.toThrow(ProviderHandshakeError)
    expect(input.processes.list()).toEqual([])
  })
  it('reuses a single child, binds approvals, filters stale or duplicate output and separates interrupts from completion', async () => {
    const input = setup(protocol)
    const provider = await openNativeProvider(input)
    const accepted = vi.fn()
    expect(await provider.run('approve', accepted)).toBe('completed')
    expect(input.onApproval).toHaveBeenCalledTimes(1)
    expect(input.onApprovalSettled).toHaveBeenCalledWith('request', 'uncertain')
    expect(await provider.run('next', accepted)).toBe('completed')
    expect(input.onDelta.mock.calls).toEqual(
      protocol === 'codex' ? [['ok'], ['ok']] : [['hello'], ['hello']],
    )
    expect(input.onPid).toHaveBeenCalledTimes(1)
    const ready = deferred<void>()
    const pending = provider.run('wait', () => ready.resolve())
    await ready.promise
    await expect(provider.run('no parallel input', accepted)).rejects.toThrow()
    if (provider.canSteer) await provider.steer('urgent')
    else await expect(provider.steer('urgent')).rejects.toThrow()
    await provider.interrupt()
    expect(await pending).toBe('interrupted')
    expect(accepted).toHaveBeenCalledTimes(2)
    await provider.close()
    expect(input.onDisconnect).not.toHaveBeenCalled()
    expect(input.processes.list()).toEqual([])
  })
})

it.each([
  [
    'codex',
    { status: 'failed', error: { codexErrorInfo: 'unauthorized', message: 'private' } },
    'authentication',
  ],
  ['codex', { status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } }, 'limit'],
  [
    'codex',
    {
      status: 'failed',
      error: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } },
    },
    'limit',
  ],
  ['codex', { status: 'failed', error: { message: 'unauthorized private' } }, 'other'],
  [
    'claude',
    { subtype: 'success', is_error: true, api_error_status: 401, result: 'private' },
    'authentication',
  ],
  ['claude', { subtype: 'error_max_budget_usd', is_error: false }, 'limit'],
  [
    'claude',
    { subtype: 'error_during_execution', is_error: true, errors: ['unauthorized private'] },
    'other',
  ],
] as const)(
  'diagnoses a confirmed %s failure without forwarding raw errors',
  async (protocol, failure, reason) => {
    const input = setup(protocol)
    const env = { ...input.env, FIXTURE_FAILURE: JSON.stringify(failure) }
    const provider = await openNativeProvider({ ...input, env })
    const error = await provider.run('test', vi.fn()).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ProviderTurnError)
    expect(error).toMatchObject({ reason, message: new ProviderTurnError(reason).message })
    expect(error).not.toHaveProperty('cause')
    if (protocol === 'claude') expect(input.onDelta).not.toHaveBeenCalled()
    expect(input.onDisconnect).not.toHaveBeenCalled()
    expect(input.processes.list()).toEqual([])
  },
)

it.each([
  ['codex', { status: 'unknown', error: { codexErrorInfo: 'unauthorized' } }],
  ['claude', { subtype: 'error_during_execution', is_error: true, user_message_uuid: null }],
  ['claude', { subtype: 'unknown', is_error: false }],
] as const)(
  'keeps an ambiguous %s result separate from confirmed failures',
  async (protocol, failure) => {
    const input = setup(protocol)
    const env = { ...input.env, FIXTURE_FAILURE: JSON.stringify(failure) }
    const provider = await openNativeProvider({ ...input, env })
    await expect(provider.run('test', vi.fn())).rejects.not.toBeInstanceOf(ProviderTurnError)
    expect(input.onDisconnect).toHaveBeenCalledTimes(1)
  },
)

it('keeps normal Claude text even when it looks like an SDK error', async () => {
  const input = setup('claude')
  const provider = await openNativeProvider(input)
  await expect(provider.run('plain', vi.fn())).resolves.toBe('completed')
  expect(input.onDelta.mock.calls).toEqual([['authentication_failed']])
  await provider.close()
})

it('rejects a lost turn and never retries it on another process', async () => {
  const input = setup('codex')
  const provider = await openNativeProvider(input)
  await expect(provider.run('exit', vi.fn())).rejects.not.toBeInstanceOf(ProviderTurnError)
  await expect(provider.run('again', vi.fn())).rejects.toThrow()
  expect(input.onDisconnect).toHaveBeenCalledTimes(1)
  expect(input.onPid).toHaveBeenCalledTimes(1)
})
it('checks the returned identity before accepting a resume', async () => {
  const input = setup('codex')
  await expect(openNativeProvider({ ...input, providerSessionId: 'other' })).rejects.toThrow(
    'session policy',
  )
  expect(input.processes.list()).toEqual([])
})
it('denies timed out and cancelled approvals', async () => {
  const input = setup('claude')
  input.onApproval.mockImplementation(() => new Promise(() => {}))
  vi.useFakeTimers()
  try {
    const signal = new AbortController()
    const result = approve(input, 'request', 'Edit', signal.signal)
    await vi.advanceTimersByTimeAsync(120_001)
    expect(await result).toBe(false)
    const next = approve(input, 'second', 'Edit', signal.signal)
    signal.abort()
    expect(await next).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})

// Deliberately opt-in: the standard suite never authenticates against an account.
if (process.env['TESKRA_LIVE_PROVIDER_TEST'] === '1') {
  for (const protocol of ['codex', 'claude'] as const) {
    it(
      'probes real ' + protocol + ' without a prompt or persistent session',
      async () => {
        const fixture = setup(protocol)
        const definition =
          protocol === 'codex'
            ? (await import('@teskra/runtime/agents/definitions/codex')).CODEX_AGENT
            : (await import('@teskra/runtime/agents/definitions/claude')).CLAUDE_AGENT
        const target = { ...fixture, command: definition.executable.command, args: [] }
        const loggedOut = await probeNativeProvider(target)
        const current = await probeNativeProvider({ ...target, env: {} })
        expect(loggedOut.login).toBe('unauthenticated')
        expect(current.login).toBe('authenticated')
        expect(current.models.length).toBeGreaterThan(0)
        expect(fixture.onApproval).not.toHaveBeenCalled()
        expect(fixture.onDelta).not.toHaveBeenCalled()
        expect(fixture.processes.list()).toEqual([])
      },
      45000,
    )
  }
}

if (process.env['TESKRA_LIVE_QUOTA_TEST'] === '1') {
  for (const protocol of ['codex', 'claude'] as const) {
    it(
      'checks real ' + protocol + ' quota visibility without starting a model turn',
      async () => {
        const fixture = setup(protocol)
        const definition =
          protocol === 'codex'
            ? (await import('@teskra/runtime/agents/definitions/codex')).CODEX_AGENT
            : (await import('@teskra/runtime/agents/definitions/claude')).CLAUDE_AGENT
        const provider = await openNativeProvider({
          ...fixture,
          command: definition.executable.command,
          args: [],
          env: {},
          onApproval: async () => false,
        })
        try {
          const result = await provider.quotaStatus?.()
          expect(['available', 'limited']).toContain(result)
        } finally {
          await provider.close()
        }
      },
      45000,
    )
  }
}
