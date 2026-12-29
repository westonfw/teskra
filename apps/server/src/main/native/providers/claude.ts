import { randomUUID } from 'node:crypto'
import { PassThrough } from 'node:stream'
import type { Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { WebProviderInfo } from '@teskra/contracts'
import type { ManagedPipe } from '@teskra/runtime/process/managed-pipe'
import {
  approve,
  bounded,
  deferred,
  MAX_PENDING,
  object,
  openPipe,
  PROBE_TIMEOUT_MS,
  ProviderModelError,
  ProviderTurnError,
} from './common'
import { ProviderHandshakeError, supportsHandshake } from './compatibility'
import { claudeModelEnv } from './claude-settings'
import { claudeLogin, visibleModels } from './diagnostics'
import type { NativeProvider, NativeProviderInput } from './index'

type Outcome = 'completed' | 'interrupted'
interface ClaudeTurn {
  id: string
  started: boolean
  streaming: boolean
  accept: () => void
  done: ReturnType<typeof deferred<Outcome>>
  signal: AbortController
}

function failedResult(frame: Record<string, unknown>, sessionId: string, turnId: string) {
  const subtype = frame['subtype']
  const knownError =
    subtype === 'error_during_execution' ||
    subtype === 'error_max_turns' ||
    subtype === 'error_max_budget_usd' ||
    subtype === 'error_max_structured_output_retries'
  if (
    frame['session_id'] !== sessionId ||
    frame['user_message_uuid'] !== turnId ||
    (frame['is_error'] !== true && !knownError)
  )
    return new Error('Claude turn failed')
  const startup = frame['startup_failure_reason']
  if (startup === 'gateway_signin_required' || startup === 'org_signin_ended')
    return new ProviderTurnError('authentication')
  const reason = frame['terminal_reason']
  if (
    subtype === 'error_max_budget_usd' ||
    reason === 'budget_exhausted' ||
    reason === 'five_hour_line_reached'
  )
    return new ProviderTurnError('limit')
  return ProviderTurnError.fromHttpStatus(frame['api_error_status'])
}

export function openClaude(input: NativeProviderInput): Promise<NativeProvider>
export function openClaude(input: NativeProviderInput, probe: true): Promise<WebProviderInfo>
export async function openClaude(
  input: NativeProviderInput,
  probe = false,
): Promise<NativeProvider | WebProviderInfo> {
  // Keep the optional server dependency out of the desktop preload and renderer.
  const { query } = await import('@anthropic-ai/claude-agent-sdk')
  const prompt = new PassThrough({ objectMode: true, highWaterMark: MAX_PENDING })
  const sessionId = input.providerSessionId ?? randomUUID()
  const approvals = new Set<string>()
  let active: ClaudeTurn | undefined
  let pipe: ManagedPipe | undefined
  let sdk: Query | undefined
  let closed = false
  let stopping: Promise<void> | undefined
  function close(unexpected = false): Promise<void> {
    if (stopping) return stopping
    closed = true
    active?.signal.abort()
    active?.done.reject(new Error('Claude session disconnected'))
    active = undefined
    prompt.end()
    stopping = pipe ? input.processes.stop(pipe.info.id).then(() => undefined) : Promise.resolve()
    sdk?.close()
    if (unexpected) input.onDisconnect()
    return stopping
  }
  try {
    const modelEnv = await claudeModelEnv(input.env['CLAUDE_CONFIG_DIR'])
    const q = (sdk = query({
      prompt: prompt as AsyncIterable<SDKUserMessage>,
      options: {
        cwd: input.cwd,
        env: { ...input.env },
        pathToClaudeCodeExecutable: input.command,
        ...(probe
          ? { persistSession: false }
          : input.providerSessionId
            ? { resume: sessionId }
            : { sessionId }),
        extraArgs: { print: null, 'replay-user-messages': null },
        permissionMode: 'default',
        settingSources: [],
        settingsDelivery: 'initialize',
        strictMcpConfig: true,
        mcpServers: {},
        tools: probe ? [] : ['Read', 'Glob', 'Grep', 'Write', 'Edit'],
        settings: {
          permissions: {
            ask: ['Write', 'Edit'],
            disableBypassPermissionsMode: 'disable',
            blockReadsOutsideWorkingDirectories: true,
            blockWritesOutsideWorkingDirectories: true,
          },
        },
        includePartialMessages: true,
        spawnClaudeCodeProcess(options) {
          if (
            pipe ||
            closed ||
            options.command !== input.command ||
            (probe && !options.args.includes('--no-session-persistence')) ||
            !options.args.includes('--input-format')
          )
            throw new ProviderHandshakeError('Unsupported Claude invocation')
          const env = { ...input.env, ...modelEnv }
          for (const key of ['CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_AGENT_SDK_VERSION']) {
            const value = options.env[key]
            if (value) env[key] = value
          }
          pipe = openPipe(input, options.args, env)
          pipe.once('exit', () => void close(true))
          options.signal.addEventListener('abort', () => void close(true), { once: true })
          return pipe
        },
        async canUseTool(name, params, context) {
          const turn = active
          const id = context.requestId
          const deny = { behavior: 'deny' as const, message: 'Not approved' }
          if (
            closed ||
            !turn?.started ||
            !['Edit', 'Write'].includes(name) ||
            !id ||
            approvals.has(id) ||
            approvals.size >= MAX_PENDING
          )
            return deny
          approvals.add(id)
          const signal = AbortSignal.any([turn.signal.signal, context.signal])
          try {
            const ok = await approve(input, id, name + ' ' + JSON.stringify(params), signal)
            if (closed || signal.aborted || turn !== active) {
              input.onApprovalSettled?.(id, 'rejected')
              return deny
            }
            // The SDK offers no downstream receipt for this callback.
            input.onApprovalSettled?.(id, 'uncertain')
            return ok ? { behavior: 'allow', updatedInput: params } : deny
          } finally {
            approvals.delete(id)
          }
        },
      },
    }))
    const init = await bounded(q.initializationResult(), probe ? PROBE_TIMEOUT_MS : undefined)
    if (
      !pipe ||
      closed ||
      init.settings_applied !== true ||
      !supportsHandshake('claude', init.claude_code_version)
    )
      throw new ProviderHandshakeError('Unsupported Claude SDK or CLI')
    if (probe) {
      const login = claudeLogin(init.account)
      const models = visibleModels('claude', init.models)
      await close()
      return { login, models }
    }
    if (input.model !== undefined) {
      const models = visibleModels('claude', init.models)
      if (!models.some((entry) => entry.id === input.model)) throw new ProviderModelError()
      // Streaming SDK control requests are acknowledged before any user prompt.
      // Apply on resume too, since a CLI alias may have changed its target.
      await bounded(q.setModel(input.model)).catch(() => {
        throw new ProviderModelError()
      })
    }
    const consume = async () => {
      for await (const message of q) {
        if (closed) break
        const frame = object(message)
        if (frame['session_id'] !== undefined && frame['session_id'] !== sessionId)
          throw new Error('Unexpected Claude session')
        const turn = active
        if (!turn) continue
        // 2.1.358 emits command_lifecycle on the wire before result. The SDK
        // forwards it even though 0.3.357 does not list it in the SDKMessage union.
        if (frame['type'] === 'command_lifecycle' && frame['command_uuid'] === turn.id) {
          if (frame['state'] === 'started' && !turn.started) {
            turn.started = true
            turn.accept()
          } else if (frame['state'] === 'cancelled') {
            active = undefined
            turn.signal.abort()
            turn.done.resolve('interrupted')
          }
          continue
        }
        if (frame['parent_tool_use_id'] || !turn.started) continue
        if (frame['user_message_uuid'] && frame['user_message_uuid'] !== turn.id) continue
        if (message.type === 'stream_event') {
          const event = object(message.event)
          if (event['type'] === 'content_block_delta') {
            const delta = object(event['delta'])
            if (delta['type'] === 'text_delta' && typeof delta['text'] === 'string') {
              turn.streaming = true
              input.onDelta(delta['text'])
            }
          }
        } else if (message.type === 'assistant') {
          // An SDK error frame may include raw diagnostics in its text blocks.
          // Only the bound terminal result can establish a failed turn.
          if (!turn.streaming && !message.error) {
            const content = object(message.message)['content']
            if (Array.isArray(content))
              for (const block of content) {
                const text = object(block)['text']
                if (object(block)['type'] === 'text' && typeof text === 'string')
                  input.onDelta(text)
              }
          }
          turn.streaming = false
        } else if (message.type === 'result') {
          active = undefined
          turn.signal.abort()
          if (
            message.terminal_reason === 'aborted_streaming' ||
            message.terminal_reason === 'aborted_tools'
          )
            turn.done.resolve('interrupted')
          else if (message.is_error || message.subtype !== 'success')
            turn.done.reject(failedResult(frame, sessionId, turn.id))
          else turn.done.resolve('completed')
        }
      }
    }
    void consume().then(
      () => close(true),
      () => close(true),
    )
    return {
      providerSessionId: sessionId,
      canSteer: false,
      async quotaStatus() {
        const status = await bounded(
          q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
        )
        if (!status.rate_limits_available || !status.rate_limits) return 'unknown'
        const used = [status.rate_limits.five_hour, status.rate_limits.seven_day].flatMap((w) =>
          typeof w?.utilization === 'number' ? [w.utilization] : [],
        )
        return !used.length ? 'unknown' : used.some((n) => n >= 100) ? 'limited' : 'available'
      },
      async run(text, onAccepted) {
        if (active || closed) throw new Error('Claude session unavailable')
        const id = randomUUID()
        const done = deferred<Outcome>()
        const accepted = deferred<void>()
        active = {
          id,
          started: false,
          streaming: false,
          signal: new AbortController(),
          done,
          accept: () => {
            onAccepted()
            accepted.resolve()
          },
        }
        try {
          const message: SDKUserMessage = {
            type: 'user',
            uuid: id,
            session_id: sessionId,
            parent_tool_use_id: null,
            message: { role: 'user', content: text },
            client_composed: true,
          }
          prompt.write(message)
          await bounded(Promise.race([accepted.promise, done.promise]))
          return await done.promise
        } catch (error) {
          await close(!(error instanceof ProviderTurnError))
          throw error
        }
      },
      steer() {
        return Promise.reject(new Error('Claude session supports queued input only'))
      },
      async interrupt() {
        const turn = active
        if (!turn?.started) throw new Error('No active Claude turn')
        const reply = await bounded(q.interrupt())
        if (!reply || reply.still_queued.includes(turn.id))
          throw new Error('Claude interrupt not confirmed')
      },
      close: () => close(),
    }
  } catch (error) {
    await close()
    if (error instanceof ProviderHandshakeError || error instanceof ProviderModelError) throw error
    throw new Error('Claude session unavailable', { cause: error })
  }
}
