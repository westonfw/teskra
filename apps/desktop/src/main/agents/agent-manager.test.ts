import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  AgentDefinition,
  AgentFailureClassification,
  ConcurrencyConfig,
  IpcResult,
  ObservabilityConfig,
  ProviderSessionRef,
  RetryConfig,
  WorkbenchEvents,
} from '@teskra/contracts'

import { migrateDatabase } from '../db/migrations'
import {
  createAgentEventRepository,
  createAgentRunRepository,
  createCriteriaRepository,
  createHandoffRepository,
  createReviewRepository,
  createTaskRepository,
  createWorkspaceRepository,
  createWorktreeRepository,
} from '../db/repositories'
import { createDecisionRepository } from '../decisions/decision-repository'
import { createDecisionService, type DecisionService } from '../decisions/decision-service'
import { createEventBus, type EventBus } from '../events/event-bus'
import { createTeskraPaths, type TeskraPaths } from '../paths'
import type { HostProcessControl } from '../process/host-processes'
import {
  createCredentialStore,
  workspaceEnvCredentialKey,
  type CredentialCipher,
  type CredentialStore,
} from '../security/credential-store'
import type { CodingAgentAdapter } from './adapters/coding-agent-adapter'
import { createAgentManager, type AgentManager, type AgentManagerDeps } from './agent-manager'
import { createBuiltInAgentRegistry } from './agent-registry'
import { createReviewCollector } from './review-collector'
import { CLAUDE_AGENT } from './definitions/claude'
import { CODEX_AGENT } from './definitions/codex'
import { createRunLogStore } from './run-log-store'

interface TestContext {
  readonly connection: Database.Database
  readonly events: EventBus<WorkbenchEvents>
  readonly manager: AgentManager
  readonly runs: ReturnType<typeof createAgentRunRepository>
  readonly agentEvents: ReturnType<typeof createAgentEventRepository>
  readonly handoffs: ReturnType<typeof createHandoffRepository>
  readonly reviews: ReturnType<typeof createReviewRepository>
  readonly workspaces: ReturnType<typeof createWorkspaceRepository>
  readonly worktrees: ReturnType<typeof createWorktreeRepository>
  readonly tasks: ReturnType<typeof createTaskRepository>
  readonly adapters: Record<'codex' | 'claude', CodingAgentAdapter>
  readonly paths: TeskraPaths
  /** Present iff setup ran with extras.withDecisions (TASK-130). */
  readonly decisions?: DecisionService
}

const contexts: TestContext[] = []
const homes: string[] = []

afterEach(async () => {
  for (const context of contexts.splice(0)) {
    await context.manager.dispose()
    context.connection.close()
  }
  for (const home of homes.splice(0))
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

function mockAdapter(
  definition: AgentDefinition,
  providerSession?: ProviderSessionRef,
  supportsResume = false,
): CodingAgentAdapter {
  const handle = (request: { runId: string }) => ({
    ok: true as const,
    data: {
      runId: request.runId,
      processId: `${definition.id}:${request.runId}`,
      pid: definition.id === 'codex' ? 1001 : 1002,
      startedAt: '2026-09-10T00:00:01.000Z',
      ...(providerSession === undefined ? {} : { providerSession }),
    },
  })
  return {
    definition,
    detect: vi.fn(async ({ runtime }) => ({
      ok: true as const,
      data: {
        agentId: definition.id,
        runtime,
        installed: true,
        executable: definition.executable.command,
        version: 'test',
        overridden: false,
        fromCache: false,
        checkedAt: '2026-09-10T00:00:00.000Z',
      },
    })),
    start: vi.fn(async (request) => handle(request)),
    ...(supportsResume
      ? { resume: vi.fn(async (request: { runId: string }) => handle(request)) }
      : {}),
    send: vi.fn(async () => ({ ok: true as const, data: undefined })),
    cancel: vi.fn(async () => ({ ok: true as const, data: undefined })),
  }
}

function setup(
  concurrency?: ConcurrencyConfig,
  failAgentEventWrites = false,
  credentials?: CredentialStore,
  hostProcesses?: Pick<HostProcessControl, 'probe' | 'identity' | 'terminate'>,
  observability?: ObservabilityConfig,
  extras?: {
    observations?: NonNullable<AgentManagerDeps['observations']>
    permissions?: NonNullable<AgentManagerDeps['permissions']>
    failureClassifiers?: NonNullable<AgentManagerDeps['failureClassifiers']>
    /** TASK-130: wire a real DecisionService (same connection + bus) into the manager. */
    withDecisions?: boolean
    /** TASK-121: retry config group and Workflow membership probe. */
    retry?: RetryConfig
    workflows?: NonNullable<AgentManagerDeps['workflows']>
  },
): TestContext {
  const connection = new Database(':memory:')
  connection.pragma('foreign_keys = ON')
  const migrated = migrateDatabase(connection)
  if (!migrated.ok) throw new Error(migrated.error.message)
  const workspaces = createWorkspaceRepository(connection)
  const tasks = createTaskRepository(connection)
  const runs = createAgentRunRepository(connection)
  const agentEvents = createAgentEventRepository(connection)
  const handoffs = createHandoffRepository(connection)
  const reviews = createReviewRepository(connection)
  const worktrees = createWorktreeRepository(connection)
  const workspace = workspaces.create(
    {
      id: 'workspace-1',
      name: 'Demo',
      runtime: { kind: 'wsl', distro: 'Ubuntu' },
      path: '/repo',
    },
    '2026-09-10T00:00:00.000Z',
  )
  if (!workspace.ok) throw new Error(workspace.error.message)
  const registry = createBuiltInAgentRegistry()
  if (!registry.ok) throw new Error(registry.error.message)
  const events = createEventBus<WorkbenchEvents>()
  const codex = mockAdapter(CODEX_AGENT)
  const claude = mockAdapter(
    CLAUDE_AGENT,
    {
      provider: 'claude',
      sessionId: '550e8400-e29b-41d4-a716-446655440000',
    },
    true,
  )
  const home = mkdtempSync(join(tmpdir(), 'teskra-agent-manager-'))
  homes.push(home)
  let nextRun = 1
  const paths = createTeskraPaths({ TESKRA_HOME: home })
  const persistedEvents = failAgentEventWrites
    ? {
        ...agentEvents,
        append: () => ({
          ok: false as const,
          error: {
            code: 'UNKNOWN' as const,
            message: 'SQLite unavailable.',
            retryable: true,
          },
        }),
      }
    : agentEvents
  const decisions =
    extras?.withDecisions === true
      ? createDecisionService({ decisions: createDecisionRepository(connection), events })
      : undefined
  const manager = createAgentManager({
    registry: registry.data,
    adapters: [codex, claude],
    runs,
    agentEvents: persistedEvents,
    handoffs,
    reviewCollector: createReviewCollector({
      reviews,
      runs,
      criteria: createCriteriaRepository(connection),
    }),
    workspaces,
    tasks,
    worktrees,
    events,
    paths,
    runLogs: createRunLogStore({ paths }),
    createRunId: () => `run-${String(nextRun++)}`,
    now: () => '2026-09-10T00:00:02.000Z',
    ...(credentials === undefined ? {} : { credentials }),
    ...(hostProcesses === undefined ? {} : { hostProcesses }),
    ...(concurrency === undefined
      ? {}
      : { resolveConcurrency: () => ({ ok: true as const, data: concurrency }) }),
    ...(observability === undefined
      ? {}
      : { resolveObservability: () => ({ ok: true as const, data: observability }) }),
    ...(extras?.observations === undefined ? {} : { observations: extras.observations }),
    ...(extras?.permissions === undefined ? {} : { permissions: extras.permissions }),
    ...(extras?.failureClassifiers === undefined
      ? {}
      : { failureClassifiers: extras.failureClassifiers }),
    ...(extras?.retry === undefined
      ? {}
      : { resolveRetry: () => ({ ok: true as const, data: extras.retry as RetryConfig }) }),
    ...(extras?.workflows === undefined ? {} : { workflows: extras.workflows }),
    ...(decisions === undefined ? {} : { decisions }),
  })
  const context = {
    connection,
    events,
    manager,
    runs,
    agentEvents,
    handoffs,
    reviews,
    workspaces,
    worktrees,
    tasks,
    adapters: { codex, claude },
    paths,
    ...(decisions === undefined ? {} : { decisions }),
  }
  contexts.push(context)
  return context
}

describe('AgentManager (TASK-028)', () => {
  it('runs Codex and Claude concurrently with independent persisted state', async () => {
    const context = setup()
    const codex = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      prompt: 'Implement',
    })
    const claude = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
      prompt: 'Review',
      approvalMode: 'read-only',
    })

    expect(codex).toMatchObject({
      ok: true,
      data: { id: 'run-1', status: 'running', executionMode: 'attended' },
    })
    expect(claude).toMatchObject({
      ok: true,
      data: {
        id: 'run-2',
        status: 'running',
        executionMode: 'attended',
        providerSession: { provider: 'claude' },
      },
    })
    expect(context.manager.list({ activeOnly: true })).toMatchObject({
      ok: true,
      data: [{ id: 'run-1' }, { id: 'run-2' }],
    })

    context.events.emit('process.exited', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      exitCode: 0,
    })
    expect(context.manager.get('run-1')).toMatchObject({
      ok: true,
      data: { status: 'completed', exitCode: 0 },
    })
    expect(context.manager.get('run-2')).toMatchObject({
      ok: true,
      data: { status: 'running' },
    })
  })

  it('records the host process identity token at launch for survivor verification', async () => {
    const identity = vi.fn(async (): Promise<IpcResult<string | null>> => ({
      ok: true,
      data: 'start-token-1001',
    }))
    const context = setup(undefined, false, undefined, {
      identity,
      terminate: vi.fn(async () => ({ ok: true as const, data: undefined })),
      probe: vi.fn(async () => ({ ok: true as const, data: false })),
    })
    const started = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      prompt: 'Implement',
    })

    expect(started).toMatchObject({
      ok: true,
      data: { pid: 1001, pidIdentity: 'start-token-1001' },
    })
    expect(identity).toHaveBeenCalledWith(1001)
    expect(context.runs.getById('run-1')).toMatchObject({
      ok: true,
      data: { pidIdentity: 'start-token-1001' },
    })
  })

  it('launches without an identity token when the capture fails', async () => {
    const identity = vi.fn(async (): Promise<IpcResult<string | null>> => ({
      ok: false,
      error: { code: 'UNKNOWN', message: 'stat failed', retryable: true },
    }))
    const context = setup(undefined, false, undefined, {
      identity,
      terminate: vi.fn(async () => ({ ok: true as const, data: undefined })),
      probe: vi.fn(async () => ({ ok: true as const, data: false })),
    })
    const started = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      prompt: 'Implement',
    })

    expect(started).toMatchObject({
      ok: true,
      data: { status: 'running', pid: 1001 },
    })
    expect(started.ok ? started.data.pidIdentity : 'unexpected').toBeUndefined()
  })

  it('does not resurrect a run that settled during the identity await', async () => {
    let releaseIdentity!: (value: IpcResult<string | null>) => void
    const identity = vi.fn(
      () =>
        new Promise<IpcResult<string | null>>((resolve) => {
          releaseIdentity = resolve
        }),
    )
    const context = setup(undefined, false, undefined, {
      identity,
      terminate: vi.fn(async () => ({ ok: true as const, data: undefined })),
      probe: vi.fn(async () => ({ ok: true as const, data: false })),
    })
    const started = context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      prompt: 'Implement',
    })
    await vi.waitFor(() => expect(identity).toHaveBeenCalledWith(1001))

    // The process exits while launch() is parked in identity(): the
    // process.exited path writes the terminal status first.
    context.events.emit('process.exited', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      exitCode: 1,
    })
    releaseIdentity({ ok: true, data: 'start-token-1001' })

    // launch() must not write 'running' over the terminal state.
    expect(await started).toMatchObject({ ok: true, data: { status: 'failed', exitCode: 1 } })
    expect(context.manager.get('run-1')).toMatchObject({
      ok: true,
      data: { status: 'failed' },
    })
  })

  it('rejects orchestrated execution without a worktree before creating a run', async () => {
    const context = setup()
    const result = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      executionMode: 'orchestrated',
    })

    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } })
    expect(context.runs.listActive()).toEqual({ ok: true, data: [] })
    expect(context.adapters.codex.start).not.toHaveBeenCalled()
  })

  it('dispose cancels every active run instead of leaking its process (P0-2)', async () => {
    const context = setup()
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
      approvalMode: 'read-only',
    })

    await context.manager.dispose()

    expect(context.adapters.codex.cancel).toHaveBeenCalledWith('run-1')
    expect(context.adapters.claude.cancel).toHaveBeenCalledWith('run-2')
    expect(context.manager.get('run-1')).toMatchObject({ ok: true, data: { status: 'cancelled' } })
    expect(context.manager.get('run-2')).toMatchObject({ ok: true, data: { status: 'cancelled' } })
    // A second dispose is a harmless no-op: nothing is cancelled twice.
    await context.manager.dispose()
    expect(context.adapters.codex.cancel).toHaveBeenCalledOnce()
  })

  it('flushes output the shutdown cancels produce before closing the run logs', async () => {
    const context = setup()
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    context.adapters.codex.cancel = vi.fn(async () => {
      // A dying Agent still writes: this chunk lands in the 32ms batcher
      // mid-dispose and must survive into the durable log.
      context.events.emit('process.output', {
        processId: 'codex:run-1',
        agentRunId: 'run-1',
        data: 'dying words',
      })
      return { ok: true as const, data: undefined }
    })

    await context.manager.dispose()

    const output = context.manager.getOutput('run-1')
    expect(output.ok && output.data.includes('dying words')).toBe(true)
  })

  it('dispose waits out an in-flight adapterless cancel before closing', async () => {
    let releaseIdentity!: (value: IpcResult<string | null>) => void
    const identity = vi.fn(
      () =>
        new Promise<IpcResult<string | null>>((resolve) => {
          releaseIdentity = resolve
        }),
    )
    const terminate = vi.fn(async (): Promise<IpcResult<void>> => ({ ok: true, data: undefined }))
    const context = setup(undefined, false, undefined, {
      identity,
      terminate,
      probe: vi.fn(async () => ({ ok: true as const, data: false })),
    })
    const runDir = context.paths.runDir('run-1')
    if (!runDir.ok) throw new Error(runDir.error.message)
    const created = context.runs.create({
      id: 'run-1',
      workspaceId: 'workspace-1',
      agentType: 'codex',
      executionMode: 'attended',
      runDir: runDir.data,
      status: 'running',
    })
    if (!created.ok) throw new Error(created.error.message)
    const withPid = context.runs.update('run-1', { pid: 4242, pidIdentity: 'start-token-A' })
    if (!withPid.ok) throw new Error(withPid.error.message)

    const cancelling = context.manager.cancel('run-1')
    await vi.waitFor(() => expect(identity).toHaveBeenCalledWith(4242))

    // dispose() must not run off to runLogs.disposeAll()/DB close while the
    // settle is still parked in the identity probe.
    let disposed = false
    const disposing = context.manager.dispose().then(() => {
      disposed = true
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(disposed).toBe(false)

    releaseIdentity({ ok: true, data: 'start-token-A' })
    await disposing
    await cancelling
    expect(disposed).toBe(true)
    expect(context.manager.get('run-1')).toMatchObject({
      ok: true,
      data: { status: 'cancelled' },
    })
  })

  it('translates output/input events and saves a non-zero crash exit', async () => {
    const context = setup()
    const output = vi.fn()
    const failed = vi.fn()
    context.events.subscribe('agent.output', output)
    context.events.subscribe('agent.failed', failed)
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })

    context.events.emit('process.output', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      data: 'working\r\n',
    })
    expect(await context.manager.send({ runId: 'run-1', data: 'continue\r' })).toEqual({
      ok: true,
      data: undefined,
    })
    context.events.emit('process.exited', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      exitCode: 7,
      signal: 15,
    })

    expect(output).toHaveBeenCalledWith({ runId: 'run-1', data: 'working\r\n' })
    expect(failed).toHaveBeenCalledWith({
      runId: 'run-1',
      error: expect.objectContaining({ code: 'UNKNOWN' }),
    })
    expect(context.manager.get('run-1')).toMatchObject({
      ok: true,
      data: {
        status: 'failed',
        exitCode: 7,
        lastOutputAt: '2026-09-10T00:00:02.000Z',
        lastInputAt: '2026-09-10T00:00:02.000Z',
      },
    })
    const history = context.agentEvents.listByRun('run-1')
    expect(history.ok && history.data.map((event) => event.eventType)).toEqual([
      'agent.created',
      'agent.started',
      'agent.output',
      'agent.input',
      'agent.failed',
    ])
    const files = context.paths.runFiles('run-1')
    if (!files.ok) throw new Error(files.error.message)
    const durableSeq = readFileSync(files.data.events, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => (JSON.parse(line) as { seq: number }).seq)
    expect(history.ok && history.data.map(({ seq }) => seq)).toEqual(durableSeq)
  })

  it('persists character-level PTY bursts as one output batch before exit', async () => {
    const context = setup()
    const output = vi.fn()
    context.events.subscribe('agent.output', output)
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })

    for (const data of ['a', 'b', 'c', '\r', '\n']) {
      context.events.emit('process.output', {
        processId: 'codex:run-1',
        agentRunId: 'run-1',
        data,
      })
    }
    expect(output).not.toHaveBeenCalled()
    context.events.emit('process.exited', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      exitCode: 0,
    })

    expect(output).toHaveBeenCalledOnce()
    expect(output).toHaveBeenCalledWith({ runId: 'run-1', data: 'abc\r\n' })
    const history = context.agentEvents.listByRun('run-1')
    expect(
      history.ok && history.data.filter(({ eventType }) => eventType === 'agent.output'),
    ).toHaveLength(1)
    expect(context.manager.getOutput('run-1')).toEqual({ ok: true, data: 'abc\r\n' })
  })

  it('persists command events and restores completed Run output after Manager restart', async () => {
    const context = setup()
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    context.events.emit('agent.command', { runId: 'run-1', command: 'npm test' })
    context.events.emit('process.output', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      data: 'all tests passed\r\n',
    })
    context.events.emit('process.exited', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      exitCode: 0,
    })
    await context.manager.dispose()

    const registry = createBuiltInAgentRegistry()
    if (!registry.ok) throw new Error(registry.error.message)
    const restarted = createAgentManager({
      registry: registry.data,
      adapters: [context.adapters.codex, context.adapters.claude],
      runs: context.runs,
      agentEvents: context.agentEvents,
      handoffs: context.handoffs,
      workspaces: context.workspaces,
      tasks: context.tasks,
      worktrees: context.worktrees,
      events: createEventBus(),
      paths: context.paths,
      runLogs: createRunLogStore({ paths: context.paths }),
    })

    expect(restarted.list({ workspaceId: 'workspace-1' })).toMatchObject({
      ok: true,
      data: [{ id: 'run-1', status: 'completed' }],
    })
    expect(restarted.getOutput('run-1')).toEqual({ ok: true, data: 'all tests passed\r\n' })
    const history = context.agentEvents.listByRun('run-1')
    expect(history.ok && history.data.map(({ eventType }) => eventType)).toEqual([
      'agent.created',
      'agent.started',
      'agent.command',
      'agent.output',
      'agent.completed',
    ])
    await restarted.dispose()
  })

  it('serves getOutput tails from the terminal log without rebuilding from SQLite', async () => {
    const context = setup()
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    for (const data of ['aaaa', 'bbbb']) {
      context.events.emit('process.output', {
        processId: 'codex:run-1',
        agentRunId: 'run-1',
        data,
      })
    }
    context.events.emit('process.exited', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      exitCode: 0,
    })

    expect(context.manager.getOutput('run-1')).toEqual({ ok: true, data: 'aaaabbbb' })
    expect(context.manager.getOutput('run-1', { tailBytes: 4 })).toEqual({
      ok: true,
      data: 'bbbb',
    })
  })

  it('rewrites run.json at lifecycle transitions but not per output batch', async () => {
    const context = setup()
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    const files = context.paths.runFiles('run-1')
    if (!files.ok) throw new Error(files.error.message)
    const launchedManifest = readFileSync(files.data.manifest, 'utf8')

    context.events.emit('process.output', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      data: 'chunk',
    })
    // Flushing the batcher performs the SQLite lastOutputAt update...
    expect(context.manager.getOutput('run-1')).toEqual({ ok: true, data: 'chunk' })
    const run = context.runs.getById('run-1')
    expect(run.ok && run.data?.lastOutputAt).toBe('2026-09-10T00:00:02.000Z')
    // ...but the manifest keeps its launch-time content until a transition.
    expect(readFileSync(files.data.manifest, 'utf8')).toBe(launchedManifest)

    context.events.emit('process.exited', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      exitCode: 0,
    })
    expect(readFileSync(files.data.manifest, 'utf8')).not.toBe(launchedManifest)
  })

  it('keeps the raw JSONL and terminal log when SQLite event writes fail', async () => {
    const context = setup(undefined, true)
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    context.events.emit('process.output', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      data: 'durable output\r\n',
    })
    context.events.emit('process.exited', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      exitCode: 0,
    })

    const files = context.paths.runFiles('run-1')
    if (!files.ok) throw new Error(files.error.message)
    expect(readFileSync(files.data.terminal, 'utf8')).toBe('durable output\r\n')
    const durableEvents = readFileSync(files.data.events, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { seq: number; eventType: string })
    expect(durableEvents.map(({ seq }) => seq)).toEqual([1, 2, 3, 4])
    expect(durableEvents.map(({ eventType }) => eventType)).toEqual([
      'agent.created',
      'agent.started',
      'agent.output',
      'agent.completed',
    ])
    expect(context.agentEvents.listByRun('run-1')).toEqual({ ok: true, data: [] })
    expect(JSON.parse(readFileSync(files.data.manifest, 'utf8'))).toMatchObject({
      id: 'run-1',
      status: 'completed',
      exitCode: 0,
    })
  })

  it('links Task history and derives Task status across multiple Runs', async () => {
    const context = setup()
    const task = context.tasks.create({
      id: 'task-1',
      workspaceId: 'workspace-1',
      title: 'Implement and review',
      status: 'ready',
    })
    if (!task.ok) throw new Error(task.error.message)

    const first = await context.manager.start({
      workspaceId: 'workspace-1',
      taskId: 'task-1',
      agentType: 'codex',
      approvalMode: 'read-only',
    })
    const second = await context.manager.start({
      workspaceId: 'workspace-1',
      taskId: 'task-1',
      agentType: 'claude',
      approvalMode: 'read-only',
    })
    expect(first).toMatchObject({ ok: true, data: { taskId: 'task-1' } })
    expect(second).toMatchObject({ ok: true, data: { taskId: 'task-1' } })
    expect(context.tasks.getById('task-1')).toMatchObject({
      ok: true,
      data: { status: 'running' },
    })

    context.events.emit('process.exited', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      exitCode: 0,
    })
    expect(context.tasks.getById('task-1')).toMatchObject({
      ok: true,
      data: { status: 'running' },
    })
    context.events.emit('process.exited', {
      processId: 'claude:run-2',
      agentRunId: 'run-2',
      exitCode: 0,
    })

    expect(context.tasks.getById('task-1')).toMatchObject({
      ok: true,
      data: { status: 'needs_review' },
    })
    expect(context.manager.list({ taskId: 'task-1' })).toMatchObject({
      ok: true,
      data: [{ taskId: 'task-1' }, { taskId: 'task-1' }],
    })
  })

  it('marks a stopped process as cancelled instead of failed', async () => {
    const context = setup()
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'claude' })
    context.adapters.claude.cancel = vi.fn(async (runId) => {
      context.events.emit('process.exited', {
        processId: `claude:${runId}`,
        agentRunId: runId,
        exitCode: 130,
        signal: 2,
      })
      return { ok: true as const, data: undefined }
    })

    const result = await context.manager.cancel('run-1')
    expect(result).toMatchObject({
      ok: true,
      data: { status: 'cancelled', exitCode: 130 },
    })
    expect(context.manager.list({ activeOnly: true })).toEqual({ ok: true, data: [] })
  })

  it('cancels an active run this instance does not own instead of failing', async () => {
    const context = setup()
    // A run reconciliation deliberately left active (pid identity unreadable)
    // or whose survivor could not be terminated: no adapter binding exists in
    // this instance, and without this path the run is an un-killable zombie
    // holding a concurrency slot forever.
    const runDir = context.paths.runDir('run-1')
    if (!runDir.ok) throw new Error(runDir.error.message)
    const created = context.runs.create({
      id: 'run-1',
      workspaceId: 'workspace-1',
      agentType: 'codex',
      executionMode: 'attended',
      runDir: runDir.data,
      status: 'running',
    })
    if (!created.ok) throw new Error(created.error.message)

    const cancelled = vi.fn()
    context.events.subscribe('agent.cancelled', cancelled)
    const result = await context.manager.cancel('run-1')

    // 'cancelled' is terminal and non-resumable, so this releases the slot
    // without inviting the double-write reconciliation was avoiding.
    expect(result).toMatchObject({ ok: true, data: { status: 'cancelled' } })
    expect(cancelled).toHaveBeenCalledWith({ runId: 'run-1' })
    expect(context.manager.list({ activeOnly: true })).toEqual({ ok: true, data: [] })
  })

  it('best-effort terminates the verified previous-instance process before settling', async () => {
    const identity = vi.fn(async (): Promise<IpcResult<string | null>> => ({
      ok: true,
      data: 'start-token-A',
    }))
    const terminate = vi.fn(async (): Promise<IpcResult<void>> => ({ ok: true, data: undefined }))
    const context = setup(undefined, false, undefined, {
      identity,
      terminate,
      probe: vi.fn(async () => ({ ok: true as const, data: false })),
    })
    const runDir = context.paths.runDir('run-1')
    if (!runDir.ok) throw new Error(runDir.error.message)
    const created = context.runs.create({
      id: 'run-1',
      workspaceId: 'workspace-1',
      agentType: 'codex',
      executionMode: 'attended',
      runDir: runDir.data,
      status: 'running',
    })
    if (!created.ok) throw new Error(created.error.message)
    const withPid = context.runs.update('run-1', { pid: 4242, pidIdentity: 'start-token-A' })
    if (!withPid.ok) throw new Error(withPid.error.message)

    const result = await context.manager.cancel('run-1')

    expect(identity).toHaveBeenCalledWith(4242)
    expect(terminate).toHaveBeenCalledWith(4242)
    expect(result).toMatchObject({ ok: true, data: { status: 'cancelled' } })
  })

  it('never terminates an unverified pid during the adapterless cancel', async () => {
    for (const identity of [
      // Read failure: nothing is known about the pid.
      vi.fn(async (): Promise<IpcResult<string | null>> => ({
        ok: false,
        error: { code: 'UNKNOWN' as const, message: 'stat failed', retryable: true },
      })),
      // The pid was reused by an unrelated process.
      vi.fn(async (): Promise<IpcResult<string | null>> => ({ ok: true, data: 'other-token' })),
    ]) {
      const terminate = vi.fn(async (): Promise<IpcResult<void>> => ({ ok: true, data: undefined }))
      const context = setup(undefined, false, undefined, {
        identity,
        terminate,
        probe: vi.fn(async () => ({ ok: true as const, data: false })),
      })
      const runDir = context.paths.runDir('run-1')
      if (!runDir.ok) throw new Error(runDir.error.message)
      const created = context.runs.create({
        id: 'run-1',
        workspaceId: 'workspace-1',
        agentType: 'codex',
        executionMode: 'attended',
        runDir: runDir.data,
        status: 'running',
      })
      if (!created.ok) throw new Error(created.error.message)
      const withPid = context.runs.update('run-1', { pid: 4242, pidIdentity: 'start-token-A' })
      if (!withPid.ok) throw new Error(withPid.error.message)

      // The cancel still settles — the user's intent is honored — but nothing
      // is killed without a verified identity.
      const result = await context.manager.cancel('run-1')
      expect(terminate).not.toHaveBeenCalled()
      expect(result).toMatchObject({ ok: true, data: { status: 'cancelled' } })
      await context.manager.dispose()
    }
  })

  it('advances the queue after cancelling an adapterless active run', async () => {
    const context = setup({ maxGlobalRuns: 1, maxRunsPerWorkspace: 3, maxRunsPerAgent: 2 })
    // The zombie holding the only slot (no process in this instance, so no
    // process.exited will ever advance the queue for it). It gets a worktree
    // so the new run queues on the concurrency limit instead of tripping the
    // unisolated-write conflict.
    const worktree = context.worktrees.create({
      id: 'worktree-zombie',
      workspaceId: 'workspace-1',
      branch: 'agent/zombie',
      baseBranch: 'main',
      path: '/worktrees/zombie',
      state: 'ready',
      isolation: 'worktree',
    })
    if (!worktree.ok) throw new Error(worktree.error.message)
    const runDir = context.paths.runDir('run-zombie')
    if (!runDir.ok) throw new Error(runDir.error.message)
    const zombie = context.runs.create({
      id: 'run-zombie',
      workspaceId: 'workspace-1',
      agentType: 'codex',
      executionMode: 'orchestrated',
      worktreeId: 'worktree-zombie',
      runDir: runDir.data,
      status: 'running',
    })
    if (!zombie.ok) throw new Error(zombie.error.message)

    const queued = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
    })
    expect(queued).toMatchObject({ ok: true, data: { status: 'queued' } })
    expect(context.adapters.codex.start).not.toHaveBeenCalled()

    await context.manager.cancel('run-zombie')

    // The cancel itself must kick the queue: nothing else ever will.
    await vi.waitFor(() => expect(context.adapters.codex.start).toHaveBeenCalled())
  })

  it('settles an adapterless run exactly once under concurrent cancels', async () => {
    const releases: Array<(value: IpcResult<string | null>) => void> = []
    const identity = vi.fn(
      () =>
        new Promise<IpcResult<string | null>>((resolve) => {
          releases.push(resolve)
        }),
    )
    const terminate = vi.fn(async (): Promise<IpcResult<void>> => ({ ok: true, data: undefined }))
    const context = setup(undefined, false, undefined, {
      identity,
      terminate,
      probe: vi.fn(async () => ({ ok: true as const, data: false })),
    })
    const runDir = context.paths.runDir('run-1')
    if (!runDir.ok) throw new Error(runDir.error.message)
    const created = context.runs.create({
      id: 'run-1',
      workspaceId: 'workspace-1',
      agentType: 'codex',
      executionMode: 'attended',
      runDir: runDir.data,
      status: 'running',
    })
    if (!created.ok) throw new Error(created.error.message)
    const withPid = context.runs.update('run-1', { pid: 4242, pidIdentity: 'start-token-A' })
    if (!withPid.ok) throw new Error(withPid.error.message)

    const cancelled = vi.fn()
    context.events.subscribe('agent.cancelled', cancelled)

    // The first cancel claims the settle; the second awaits the SAME
    // execution — it never reaches its own identity read.
    const first = context.manager.cancel('run-1')
    const second = context.manager.cancel('run-1')
    await vi.waitFor(() => expect(releases).toHaveLength(1))
    for (const release of releases) release({ ok: true, data: 'start-token-A' })

    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(firstResult).toMatchObject({ ok: true, data: { status: 'cancelled' } })
    expect(secondResult).toMatchObject({ ok: true, data: { status: 'cancelled' } })
    // One execution total: one identity read, one verified terminate, one
    // settle (event, handoff collection, log close).
    expect(identity).toHaveBeenCalledTimes(1)
    expect(terminate).toHaveBeenCalledTimes(1)
    expect(cancelled).toHaveBeenCalledTimes(1)
    expect(cancelled).toHaveBeenCalledWith({ runId: 'run-1' })
  })

  it('cancel stops only the process — the worktree, branch and files are untouched (TASK-047)', async () => {
    const context = setup()
    const worktree = context.worktrees.create({
      id: 'worktree-1',
      workspaceId: 'workspace-1',
      branch: 'agent/run-1',
      baseBranch: 'main',
      path: '/worktrees/run-1',
      state: 'dirty',
      isolation: 'worktree',
    })
    if (!worktree.ok) throw new Error(worktree.error.message)
    await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      worktreeId: 'worktree-1',
    })

    const result = await context.manager.cancel('run-1')
    expect(result).toMatchObject({ ok: true, data: { status: 'cancelled' } })

    // The worktree record is byte-identical: no state transition, no
    // discarded/archived marker — cancel is process-scoped by design.
    expect(context.worktrees.getById('worktree-1')).toEqual(worktree)
  })

  it.each([
    ['global', { maxGlobalRuns: 1, maxRunsPerWorkspace: 3, maxRunsPerAgent: 2 }],
    ['workspace', { maxGlobalRuns: 4, maxRunsPerWorkspace: 1, maxRunsPerAgent: 2 }],
    ['agent', { maxGlobalRuns: 4, maxRunsPerWorkspace: 3, maxRunsPerAgent: 1 }],
  ] as const)('queues runs at the %s concurrency limit and advances FIFO', async (kind, policy) => {
    const context = setup(policy)
    if (kind === 'agent') {
      const secondWorkspace = context.workspaces.create({
        id: 'workspace-2',
        name: 'Second',
        runtime: { kind: 'wsl', distro: 'Ubuntu' },
        path: '/repo-2',
      })
      if (!secondWorkspace.ok) throw new Error(secondWorkspace.error.message)
    }
    const first = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      approvalMode: 'read-only',
    })
    const secondAgent = kind === 'agent' ? 'codex' : 'claude'
    const second = await context.manager.start({
      workspaceId: kind === 'agent' ? 'workspace-2' : 'workspace-1',
      agentType: secondAgent,
      approvalMode: 'read-only',
    })
    expect(first).toMatchObject({ ok: true, data: { status: 'running' } })
    expect(second).toMatchObject({ ok: true, data: { status: 'queued' } })

    context.events.emit('process.exited', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      exitCode: 0,
    })
    await vi.waitFor(() => {
      expect(context.manager.get('run-2')).toMatchObject({
        ok: true,
        data: { status: 'running' },
      })
    })
  })

  it('rejects a second direct writable run but permits read-only and isolated runs', async () => {
    const context = setup()
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })

    const conflicting = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
    })
    expect(conflicting).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_FAILED', message: expect.stringContaining('run-1') },
    })
    const readOnly = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
      approvalMode: 'read-only',
    })
    expect(readOnly).toMatchObject({ ok: true, data: { status: 'running' } })

    const worktree = context.worktrees.create({
      id: 'worktree-1',
      workspaceId: 'workspace-1',
      branch: 'teskra/run-3',
      baseBranch: 'main',
      path: '/worktrees/run-3',
      state: 'ready',
      isolation: 'worktree',
    })
    if (!worktree.ok) throw new Error(worktree.error.message)
    const isolated = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
      worktreeId: 'worktree-1',
    })
    expect(isolated).toMatchObject({ ok: true, data: { status: 'running' } })
  })

  it('cancels a queued run without disturbing FIFO progression', async () => {
    const context = setup({
      maxGlobalRuns: 1,
      maxRunsPerWorkspace: 3,
      maxRunsPerAgent: 2,
    })
    await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      approvalMode: 'read-only',
    })
    await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
      approvalMode: 'read-only',
    })
    await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      approvalMode: 'read-only',
    })

    expect(await context.manager.cancel('run-2')).toMatchObject({
      ok: true,
      data: { status: 'cancelled' },
    })
    expect(context.manager.get('run-3')).toMatchObject({
      ok: true,
      data: { status: 'queued' },
    })
    context.events.emit('process.exited', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      exitCode: 0,
    })
    await vi.waitFor(() => {
      expect(context.manager.get('run-3')).toMatchObject({
        ok: true,
        data: { status: 'running' },
      })
    })
  })

  it('clears active and queued capacity without deadlock when every run is cancelled', async () => {
    const context = setup({
      maxGlobalRuns: 1,
      maxRunsPerWorkspace: 3,
      maxRunsPerAgent: 2,
    })
    for (const agentType of ['codex', 'claude', 'codex'] as const) {
      await context.manager.start({
        workspaceId: 'workspace-1',
        agentType,
        approvalMode: 'read-only',
      })
    }

    await context.manager.cancel('run-2')
    await context.manager.cancel('run-3')
    await context.manager.cancel('run-1')
    await vi.waitFor(() => {
      expect(context.manager.list({ activeOnly: true })).toEqual({ ok: true, data: [] })
    })
  })
})

describe('AgentManager queued_reason (TASK-120)', () => {
  const QUEUE_POLICY = { maxGlobalRuns: 1, maxRunsPerWorkspace: 3, maxRunsPerAgent: 2 }

  it('writes capacity when the limits are full and fifo when queued runs already exist', async () => {
    const context = setup(QUEUE_POLICY)
    const first = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      approvalMode: 'read-only',
    })
    expect(first).toMatchObject({ ok: true, data: { status: 'running' } })

    const second = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
      approvalMode: 'read-only',
    })
    expect(second).toMatchObject({
      ok: true,
      data: { status: 'queued', queuedReason: 'capacity' },
    })

    // Capacity is still full, but the non-empty queue decides first: fifo.
    const third = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      approvalMode: 'read-only',
    })
    expect(third).toMatchObject({ ok: true, data: { status: 'queued', queuedReason: 'fifo' } })
  })

  it('updates the skip reason to directory_busy and clears it when the run launches', async () => {
    const context = setup(QUEUE_POLICY)
    const secondWorkspace = context.workspaces.create({
      id: 'workspace-2',
      name: 'Second',
      runtime: { kind: 'wsl', distro: 'Ubuntu' },
      path: '/repo-2',
    })
    if (!secondWorkspace.ok) throw new Error(secondWorkspace.error.message)
    // The blocker fills the only global slot from another workspace, so the
    // two writable unisolated runs below can both enqueue (the attended write
    // conflict only looks at non-queued runs).
    const blocker = await context.manager.start({
      workspaceId: 'workspace-2',
      agentType: 'claude',
      approvalMode: 'read-only',
    })
    expect(blocker).toMatchObject({ ok: true, data: { status: 'running' } })
    const queuedFirst = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
    })
    const queuedSecond = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
    })
    expect(queuedFirst).toMatchObject({ ok: true, data: { status: 'queued' } })
    expect(queuedSecond).toMatchObject({
      ok: true,
      data: { status: 'queued', queuedReason: 'fifo' },
    })

    // Natural exit of the blocker: the process.exited path settles the row
    // and advances the queue (adapter-bound cancel() never does).
    context.events.emit('process.exited', {
      processId: 'claude:run-1',
      agentRunId: 'run-1',
      exitCode: 0,
    })

    // run-2 launches first (FIFO): leaving queued clears the reason…
    await vi.waitFor(() => {
      expect(context.manager.get('run-2')).toMatchObject({
        ok: true,
        data: { status: 'running' },
      })
    })
    expect(context.manager.get('run-2')).toMatchObject({
      ok: true,
      data: { queuedReason: undefined },
    })
    // …and run-3 is now skipped because run-2 writes the same directory.
    await vi.waitFor(() => {
      expect(context.manager.get('run-3')).toMatchObject({
        ok: true,
        data: { status: 'queued', queuedReason: 'directory_busy' },
      })
    })
    expect(context.adapters.codex.start).not.toHaveBeenCalled()
  })

  it('updates the skip reason to worktree_busy while another run occupies the worktree', async () => {
    const context = setup(QUEUE_POLICY)
    const secondWorkspace = context.workspaces.create({
      id: 'workspace-2',
      name: 'Second',
      runtime: { kind: 'wsl', distro: 'Ubuntu' },
      path: '/repo-2',
    })
    if (!secondWorkspace.ok) throw new Error(secondWorkspace.error.message)
    const worktree = context.worktrees.create({
      id: 'worktree-1',
      workspaceId: 'workspace-1',
      branch: 'agent/queued',
      baseBranch: 'main',
      path: '/worktrees/queued',
      state: 'ready',
      isolation: 'worktree',
    })
    if (!worktree.ok) throw new Error(worktree.error.message)
    await context.manager.start({
      workspaceId: 'workspace-2',
      agentType: 'codex',
      approvalMode: 'read-only',
    })
    await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
      executionMode: 'orchestrated',
      worktreeId: 'worktree-1',
    })
    const queued = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
      executionMode: 'orchestrated',
      worktreeId: 'worktree-1',
    })
    expect(queued).toMatchObject({ ok: true, data: { status: 'queued', queuedReason: 'fifo' } })

    context.events.emit('process.exited', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      exitCode: 0,
    })

    // run-2 takes the worktree; run-3 stays queued behind it.
    await vi.waitFor(() => {
      expect(context.manager.get('run-3')).toMatchObject({
        ok: true,
        data: { status: 'queued', queuedReason: 'worktree_busy' },
      })
    })
  })

  it('does not rewrite the row when the skip reason is unchanged', async () => {
    const context = setup(QUEUE_POLICY)
    const secondWorkspace = context.workspaces.create({
      id: 'workspace-2',
      name: 'Second',
      runtime: { kind: 'wsl', distro: 'Ubuntu' },
      path: '/repo-2',
    })
    if (!secondWorkspace.ok) throw new Error(secondWorkspace.error.message)
    await context.manager.start({
      workspaceId: 'workspace-2',
      agentType: 'codex',
      approvalMode: 'read-only',
    })
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'claude' })
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    context.events.emit('process.exited', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      exitCode: 0,
    })
    // run-2 is running; run-3 waits on directory_busy.
    await vi.waitFor(() => {
      expect(context.manager.get('run-3')).toMatchObject({
        ok: true,
        data: { status: 'queued', queuedReason: 'directory_busy' },
      })
    })

    const updateSpy = vi.spyOn(context.runs, 'update')
    // A fresh enqueue triggers another advanceQueue pass over run-3; its
    // reason is already directory_busy, so the pass must not rewrite the row.
    const queued = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
      approvalMode: 'read-only',
    })
    expect(queued).toMatchObject({ ok: true, data: { status: 'queued' } })
    await vi.waitFor(() => {
      expect(context.manager.get('run-4')).toMatchObject({
        ok: true,
        data: { queuedReason: 'capacity' },
      })
    })
    const reasonWrites = updateSpy.mock.calls.filter(
      ([id, patch]) => id === 'run-3' && 'queuedReason' in patch,
    )
    expect(reasonWrites).toEqual([])
  })

  it('clears queued_reason when a queued run is cancelled', async () => {
    const context = setup(QUEUE_POLICY)
    await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      approvalMode: 'read-only',
    })
    const queued = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
      approvalMode: 'read-only',
    })
    expect(queued).toMatchObject({
      ok: true,
      data: { status: 'queued', queuedReason: 'capacity' },
    })

    const cancelled = await context.manager.cancel('run-2')
    expect(cancelled).toMatchObject({
      ok: true,
      data: { status: 'cancelled', queuedReason: undefined },
    })
  })

  it('still rejects an attended same-directory writable run at start instead of queueing it (TASK-084)', async () => {
    // Hard limit, unchanged by TASK-120: with an EMPTY queue and free
    // capacity, a second unisolated writable run is refused outright — the
    // queued_reason mechanism only explains orchestrated/queue-path waits.
    const context = setup()
    const first = await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    expect(first).toMatchObject({ ok: true, data: { status: 'running' } })

    const conflicting = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
    })
    expect(conflicting).toMatchObject({
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        messageKey: 'errorMessage.attendedRunConflict',
        params: { runId: 'run-1' },
      },
    })
    // No row was created for the rejected run — nothing silently queued.
    expect(context.manager.list({ activeOnly: true })).toMatchObject({
      ok: true,
      data: [{ id: 'run-1' }],
    })
  })
})

describe('AgentManager resume (TASK-042)', () => {
  const interrupt = (context: TestContext, runId: string) => {
    const updated = context.runs.update(
      runId,
      {
        status: 'interrupted',
        processId: null,
        pid: null,
        finishedAt: '2026-09-10T00:00:03.000Z',
        exitCode: 1,
        error: { message: 'process lost' },
      },
      '2026-09-10T00:00:03.000Z',
    )
    if (!updated.ok) throw new Error(updated.error.message)
  }

  it('rejects resuming a run that is not interrupted', async () => {
    const context = setup()
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })

    const resumed = await context.manager.resume({ runId: 'run-1' })

    expect(resumed).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_FAILED', message: 'Only interrupted Agent runs can be resumed.' },
    })
  })

  it('uses the provider native session when the agent supports resume', async () => {
    const context = setup()
    await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
      prompt: 'Review the diff',
    })
    interrupt(context, 'run-1')

    const resumed = await context.manager.resume({ runId: 'run-1' })

    expect(resumed).toMatchObject({
      ok: true,
      data: { id: 'run-1', status: 'running' },
    })
    if (resumed.ok) {
      expect(resumed.data.finishedAt ?? null).toBeNull()
      expect(resumed.data.exitCode ?? null).toBeNull()
      expect(resumed.data.error ?? null).toBeNull()
    }
    const claude = context.adapters.claude
    expect(claude.resume).toHaveBeenCalledOnce()
    expect(claude.resume).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'run-1',
        providerSession: {
          provider: 'claude',
          sessionId: '550e8400-e29b-41d4-a716-446655440000',
        },
      }),
    )
    expect(claude.start).toHaveBeenCalledOnce()
    const history = context.agentEvents.listByRun('run-1')
    expect(history.ok && history.data.map(({ eventType }) => eventType)).toEqual([
      'agent.created',
      'agent.started',
      'agent.resume_requested',
      'agent.resumed',
    ])
    expect(
      history.ok && history.data.find(({ eventType }) => eventType === 'agent.resumed')?.payload,
    ).toMatchObject({ nativeSession: true })
  })

  it('rejects a concurrent second resume while the first is still detecting', async () => {
    const context = setup()
    const worktree = context.worktrees.create({
      id: 'worktree-1',
      workspaceId: 'workspace-1',
      branch: 'teskra/run-1',
      baseBranch: 'main',
      path: '/worktrees/run-1',
      state: 'ready',
      isolation: 'worktree',
    })
    if (!worktree.ok) throw new Error(worktree.error.message)
    await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
      executionMode: 'orchestrated',
      worktreeId: 'worktree-1',
    })
    interrupt(context, 'run-1')

    // Hold both resumes inside the async detection window: both callers read
    // status 'interrupted' before either one transitions the Run.
    let releaseDetect!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseDetect = resolve
    })
    const claude = context.adapters.claude
    vi.mocked(claude.detect).mockImplementation(async ({ runtime }) => {
      await gate
      return {
        ok: true as const,
        data: {
          agentId: 'claude',
          runtime,
          installed: true,
          executable: 'claude',
          version: 'test',
          overridden: false,
          fromCache: false,
          checkedAt: '2026-09-10T00:00:00.000Z',
        },
      }
    })

    const first = context.manager.resume({ runId: 'run-1' })
    const second = context.manager.resume({ runId: 'run-1' })
    releaseDetect()

    expect(await first).toMatchObject({ ok: true, data: { status: 'running' } })
    expect(await second).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_FAILED' },
    })
    // Exactly one relaunch and one resume request — never two processes for
    // the same Run (the second ProcessManager.start would collide on the
    // process id and mark the running Run failed).
    expect(claude.resume).toHaveBeenCalledOnce()
    const history = context.agentEvents.listByRun('run-1')
    expect(
      history.ok && history.data.filter(({ eventType }) => eventType === 'agent.resume_requested'),
    ).toHaveLength(1)
    expect(
      history.ok && history.data.filter(({ eventType }) => eventType === 'agent.resumed'),
    ).toHaveLength(1)
  })

  it('relaunches with the persisted mode: exec headless, legacy interactive (ADR-0007)', async () => {
    const context = setup()
    const started = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      mode: 'exec',
      prompt: 'workflow step',
    })
    expect(started.ok).toBe(true)
    // The launch mode is persisted on the run record at create time.
    if (started.ok) expect(started.data.mode).toBe('exec')
    interrupt(context, 'run-1')

    const resumed = await context.manager.resume({ runId: 'run-1' })
    expect(resumed.ok).toBe(true)
    // Codex resumes via a fresh adapter.start (no native provider session).
    expect(context.adapters.codex.start).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'exec' }),
    )

    // A run without a recorded mode (pre-009 legacy) keeps interactive resume.
    const legacyContext = setup()
    const legacy = await legacyContext.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
    })
    expect(legacy.ok).toBe(true)
    interrupt(legacyContext, 'run-1')
    const resumedLegacy = await legacyContext.manager.resume({ runId: 'run-1' })
    expect(resumedLegacy.ok).toBe(true)
    expect(legacyContext.adapters.codex.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: 'interactive' }),
    )
  })

  it('starts a new session with injected context when native resume is unavailable', async () => {
    const context = setup()
    await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      prompt: 'Implement the feature',
    })
    context.events.emit('process.output', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      data: 'half of the work is done\r\n',
    })
    const handoff = context.handoffs.save({
      id: 'handoff-1',
      runId: 'run-1',
      type: 'implementation',
      payload: { summary: 'finished the parser half' },
      parseStatus: 'degraded',
    })
    if (!handoff.ok) throw new Error(handoff.error.message)
    interrupt(context, 'run-1')

    const resumed = await context.manager.resume({ runId: 'run-1', prompt: 'Keep going' })

    expect(resumed).toMatchObject({ ok: true, data: { id: 'run-1', status: 'running' } })
    const codex = context.adapters.codex
    expect(codex.start).toHaveBeenCalledTimes(2)
    const relaunched = vi.mocked(codex.start).mock.calls[1]?.[0]
    expect(relaunched?.prompt).toContain('Resume interrupted Teskra Run run-1')
    expect(relaunched?.prompt).toContain('Original request:\nImplement the feature')
    expect(relaunched?.prompt).toContain('Handoff summary:\nfinished the parser half')
    expect(relaunched?.prompt).toContain('half of the work is done')
    expect(relaunched?.prompt).toContain('Additional instructions:\nKeep going')
    const history = context.agentEvents.listByRun('run-1')
    expect(
      history.ok && history.data.find(({ eventType }) => eventType === 'agent.resumed')?.payload,
    ).toMatchObject({ nativeSession: false })
  })

  it('builds the resume context from a bounded terminal log tail (P1-6)', async () => {
    const context = setup()
    await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      prompt: 'Implement the feature',
    })
    context.events.emit('process.output', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      data: `${'y'.repeat(30_000)}TAIL-MARKER`,
    })
    interrupt(context, 'run-1')

    const resumed = await context.manager.resume({ runId: 'run-1' })

    expect(resumed).toMatchObject({ ok: true, data: { id: 'run-1', status: 'running' } })
    const relaunched = vi.mocked(context.adapters.codex.start).mock.calls[1]?.[0]
    // The context keeps the recent tail, not the run's entire 30KB output.
    expect(relaunched?.prompt).toContain('TAIL-MARKER')
    expect(relaunched?.prompt?.length ?? Number.MAX_SAFE_INTEGER).toBeLessThan(20_000)
  })
})

describe('AgentManager handoff collection (TASK-051, ADR-0004)', () => {
  const exitRun = (context: TestContext, runId: string, exitCode = 0) => {
    context.events.emit('process.exited', {
      processId: `codex:${runId}`,
      agentRunId: runId,
      exitCode,
    })
  }

  it('collects a valid handoff file as parse_status ok when the run completes', async () => {
    const context = setup()
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    const files = context.paths.runFiles('run-1')
    if (!files.ok) throw new Error(files.error.message)
    writeFileSync(
      files.data.handoff,
      JSON.stringify({
        runId: 'run-1',
        type: 'implementation',
        summary: 'Codex finished the work.',
        filesChanged: ['src/index.ts'],
      }),
      'utf8',
    )

    exitRun(context, 'run-1')

    expect(context.manager.get('run-1')).toMatchObject({
      ok: true,
      data: { status: 'completed', exitCode: 0 },
    })
    expect(context.handoffs.getByRunId('run-1')).toMatchObject({
      ok: true,
      data: {
        runId: 'run-1',
        type: 'implementation',
        parseStatus: 'ok',
        rawPath: files.data.handoff,
        payload: { summary: 'Codex finished the work.' },
      },
    })
  })

  it('persists review findings from a completed run handoff (TASK-053)', async () => {
    const context = setup()
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    const files = context.paths.runFiles('run-1')
    if (!files.ok) throw new Error(files.error.message)
    writeFileSync(
      files.data.handoff,
      JSON.stringify({
        runId: 'run-1',
        type: 'review',
        summary: 'Reviewed the change.',
        findings: [
          {
            severity: 'high',
            title: 'Missing null check',
            file: 'src/api.ts',
            line: 12,
            evidence: ['src/api.ts:12 dereferences user.name'],
          },
        ],
      }),
      'utf8',
    )

    exitRun(context, 'run-1')

    expect(context.manager.get('run-1')).toMatchObject({
      ok: true,
      data: { status: 'completed' },
    })
    expect(context.reviews.listFindingsByRun('run-1')).toMatchObject({
      ok: true,
      data: [
        {
          runId: 'run-1',
          severity: 'high',
          title: 'Missing null check',
          file: 'src/api.ts',
          line: 12,
        },
      ],
    })
  })

  it('degrades a malformed handoff, keeps the raw file, and still completes the run', async () => {
    const context = setup()
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    const files = context.paths.runFiles('run-1')
    if (!files.ok) throw new Error(files.error.message)
    writeFileSync(files.data.handoff, '{ definitely-not-valid-json', 'utf8')

    exitRun(context, 'run-1')

    expect(context.manager.get('run-1')).toMatchObject({
      ok: true,
      data: { status: 'completed' },
    })
    expect(context.handoffs.getByRunId('run-1')).toMatchObject({
      ok: true,
      data: { parseStatus: 'degraded', rawPath: files.data.handoff },
    })
    expect(readFileSync(files.data.handoff, 'utf8')).toBe('{ definitely-not-valid-json')
  })

  it('falls back to the terminal log summary when the agent writes no handoff', async () => {
    const context = setup()
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    context.events.emit('process.output', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      data: 'work done without a handoff\r\n',
    })

    exitRun(context, 'run-1')

    expect(context.manager.get('run-1')).toMatchObject({
      ok: true,
      data: { status: 'completed' },
    })
    expect(context.handoffs.getByRunId('run-1')).toMatchObject({
      ok: true,
      data: {
        parseStatus: 'missing',
        payload: {
          source: 'terminal.log',
          summary: 'work done without a handoff',
        },
      },
    })
  })

  it('collects the handoff even when the run failed', async () => {
    const context = setup()
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    const files = context.paths.runFiles('run-1')
    if (!files.ok) throw new Error(files.error.message)
    writeFileSync(
      files.data.handoff,
      JSON.stringify({ runId: 'run-1', type: 'blocker', summary: 'Blocked on credentials.' }),
      'utf8',
    )

    exitRun(context, 'run-1', 1)

    expect(context.manager.get('run-1')).toMatchObject({
      ok: true,
      data: { status: 'failed', exitCode: 1 },
    })
    expect(context.handoffs.getByRunId('run-1')).toMatchObject({
      ok: true,
      data: { parseStatus: 'ok', type: 'blocker' },
    })
  })

  it('never blocks run completion even if handoff collection throws', async () => {
    const context = setup()
    await context.manager.dispose()
    const registry = createBuiltInAgentRegistry()
    if (!registry.ok) throw new Error(registry.error.message)
    const manager = createAgentManager({
      registry: registry.data,
      adapters: [context.adapters.codex, context.adapters.claude],
      runs: context.runs,
      agentEvents: context.agentEvents,
      handoffs: context.handoffs,
      workspaces: context.workspaces,
      tasks: context.tasks,
      worktrees: context.worktrees,
      events: context.events,
      paths: context.paths,
      runLogs: createRunLogStore({ paths: context.paths }),
      handoffCollector: {
        collect: () => {
          throw new Error('collector exploded')
        },
      },
    })
    contexts.push({ ...context, manager })

    const started = await manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    if (!started.ok) throw new Error(started.error.message)
    context.events.emit('process.exited', {
      processId: `codex:${started.data.id}`,
      agentRunId: started.data.id,
      exitCode: 0,
    })

    expect(manager.get(started.data.id)).toMatchObject({
      ok: true,
      data: { status: 'completed', exitCode: 0 },
    })
  })
})

describe('AgentManager permission projection (TASK-077)', () => {
  it('projects the approval mode into CLI-side config before launching Claude', async () => {
    const context = setup()
    const started = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
      approvalMode: 'read-only',
    })
    if (!started.ok) throw new Error(started.error.message)

    const request = vi.mocked(context.adapters.claude.start).mock.calls[0]?.[0]
    expect(request?.permissionProfile).toEqual({
      id: 'claude:read-only',
      approvalMode: 'read-only',
      allow: [],
      deny: [],
    })
    const files = context.paths.runFiles('run-1')
    if (!files.ok) throw new Error(files.error.message)
    const expectedPath = join(files.data.directory, 'permission-settings.json')
    expect(request?.permissionConfigPath).toBe(expectedPath)
    expect(JSON.parse(readFileSync(expectedPath, 'utf8'))).toEqual({
      permissions: {
        // 'default', not 'plan': plan mode would also block the handoff write.
        defaultMode: 'default',
        allow: [
          `Edit(/${files.data.directory.replaceAll('\\', '/').replace(/^[A-Z]:/iu, (drive) => '/' + drive[0]!.toLowerCase())}/**)`,
        ],
      },
    })
  })

  it('projects an args-only profile for Codex without writing any config file', async () => {
    const context = setup()
    const started = await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    if (!started.ok) throw new Error(started.error.message)

    const request = vi.mocked(context.adapters.codex.start).mock.calls[0]?.[0]
    expect(request?.permissionProfile).toEqual({
      id: 'codex:safe-auto',
      approvalMode: 'safe-auto',
      allow: [],
      deny: [],
    })
    expect(request?.permissionConfigPath).toBeUndefined()
    const files = context.paths.runFiles('run-1')
    if (!files.ok) throw new Error(files.error.message)
    expect(existsSync(join(files.data.directory, 'permission-settings.json'))).toBe(false)
  })
})

/** Deterministic stand-in for safeStorage: reversibly "encrypts" via base64. */
function mockCipher(available = true): CredentialCipher {
  return {
    isAvailable: () => available,
    encrypt: (plaintext) => `enc:${Buffer.from(plaintext, 'utf8').toString('base64')}`,
    decrypt: (ciphertext) =>
      Buffer.from(ciphertext.slice('enc:'.length), 'base64').toString('utf8'),
  }
}

describe('AgentManager workspace env secrets (TASK-088)', () => {
  const SECRET = 'sk-live-secret-value'

  function setupWithSecrets(cipherAvailable = true): {
    context: TestContext
    store: CredentialStore
    ref: string
    credentialPath: string
  } {
    const home = mkdtempSync(join(tmpdir(), 'teskra-agent-secrets-'))
    homes.push(home)
    const credentialPath = createTeskraPaths({ TESKRA_HOME: home }).credentials()
    const store = createCredentialStore({
      paths: createTeskraPaths({ TESKRA_HOME: home }),
      cipher: mockCipher(cipherAvailable),
    })
    const context = setup(undefined, false, store)
    const ref = workspaceEnvCredentialKey('workspace-1', 'OPENAI_API_KEY')
    if (cipherAvailable) {
      expect(store.set(ref, SECRET).ok).toBe(true)
    }
    const updated = context.workspaces.update('workspace-1', {
      env: { PLAIN_VAR: 'visible', OPENAI_API_KEY: { secretRef: ref } },
    })
    if (!updated.ok) throw new Error(updated.error.message)
    return { context, store, ref, credentialPath }
  }

  it('resolves secret refs into the process environment only — never into the Run directory', async () => {
    const { context, ref, credentialPath } = setupWithSecrets()
    const started = await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    if (!started.ok) throw new Error(started.error.message)

    // The launched process receives the decrypted value.
    const request = vi.mocked(context.adapters.codex.start).mock.calls[0]?.[0]
    expect(request?.workspace.env).toEqual({ PLAIN_VAR: 'visible', OPENAI_API_KEY: SECRET })

    // Acceptance: the secret appears neither in env_json nor in any Run file.
    const persisted = context.workspaces.getById('workspace-1')
    expect(persisted.ok && persisted.data?.env).toEqual({
      PLAIN_VAR: 'visible',
      OPENAI_API_KEY: { secretRef: ref },
    })
    const files = context.paths.runFiles('run-1')
    if (!files.ok) throw new Error(files.error.message)
    for (const file of [files.data.manifest, files.data.events, files.data.terminal]) {
      expect(readFileSync(file, 'utf8')).not.toContain(SECRET)
    }
    // The credential file itself holds ciphertext only.
    expect(readFileSync(credentialPath, 'utf8')).not.toContain(SECRET)
  })

  it('fails the Run explicitly when the referenced credential is missing', async () => {
    const { context, store } = setupWithSecrets()
    expect(store.delete(workspaceEnvCredentialKey('workspace-1', 'OPENAI_API_KEY')).ok).toBe(true)
    const started = await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    expect(started.ok).toBe(false)
    if (!started.ok) expect(started.error.code).toBe('VALIDATION_FAILED')
    expect(vi.mocked(context.adapters.codex.start).mock.calls).toEqual([])
  })

  it('fails the Run explicitly when the cipher is unavailable', async () => {
    const { context } = setupWithSecrets(false)
    const started = await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    expect(started.ok).toBe(false)
    if (!started.ok) expect(started.error.code).toBe('CAPABILITY_NOT_AVAILABLE')
    expect(vi.mocked(context.adapters.codex.start).mock.calls).toEqual([])
  })
})

describe('AgentManager structured output resolution (TASK-122)', () => {
  it('passes the resolved structuredOutput to exec-mode starts when the config gate is on', async () => {
    const context = setup(undefined, false, undefined, undefined, { structuredStream: true })
    const started = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      prompt: 'Implement',
      mode: 'exec',
    })
    expect(started.ok).toBe(true)

    const startMock = vi.mocked(context.adapters.codex.start)
    expect(startMock).toHaveBeenCalledOnce()
    expect(startMock.mock.calls[0]?.[0].structuredOutput).toEqual(CODEX_AGENT.output)
    expect(startMock.mock.calls[0]?.[0].structuredOutput).toEqual({
      structured: 'codex-exec-json',
      structuredArgs: ['--json'],
    })
  })

  it('omits structuredOutput when observability.structuredStream is off', async () => {
    const context = setup(undefined, false, undefined, undefined, { structuredStream: false })
    const started = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      prompt: 'Implement',
      mode: 'exec',
    })
    expect(started.ok).toBe(true)

    const request = vi.mocked(context.adapters.codex.start).mock.calls[0]?.[0]
    expect(request).toBeDefined()
    expect(request && 'structuredOutput' in request).toBe(false)
  })

  it('omits structuredOutput for interactive starts even when the gate is on', async () => {
    const context = setup(undefined, false, undefined, undefined, { structuredStream: true })
    const started = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
      prompt: 'Review',
    })
    expect(started.ok).toBe(true)

    const request = vi.mocked(context.adapters.claude.start).mock.calls[0]?.[0]
    expect(request).toBeDefined()
    expect(request && 'structuredOutput' in request).toBe(false)
  })

  it('defaults to the built-in observability config (structuredStream on) without a resolver', async () => {
    const context = setup()
    const started = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'claude',
      prompt: 'Review',
      mode: 'exec',
    })
    expect(started.ok).toBe(true)

    expect(vi.mocked(context.adapters.claude.start).mock.calls[0]?.[0].structuredOutput).toEqual(
      CLAUDE_AGENT.output,
    )
  })
})

describe('AgentManager structured observation wiring (TASK-123 / ADR-0013)', () => {
  function makeObservations() {
    return {
      attach: vi.fn(),
      ingestChunk: vi.fn(),
      flush: vi.fn(),
      structuredErrorFor: vi.fn(() => undefined),
    }
  }

  function makePermissions() {
    return {
      prepareRunPermission: vi.fn(() => ({ ok: true as const, data: undefined })),
      suppressCommandAudit: vi.fn(),
    }
  }

  it('attaches the parser before the adapter starts and suppresses the audit regex', async () => {
    const observations = makeObservations()
    const permissions = makePermissions()
    const context = setup(undefined, false, undefined, undefined, undefined, {
      observations,
      permissions,
    })
    const started = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      prompt: 'Implement',
      mode: 'exec',
    })
    expect(started.ok).toBe(true)

    expect(observations.attach).toHaveBeenCalledWith('run-1', 'codex-exec-json')
    expect(permissions.suppressCommandAudit).toHaveBeenCalledWith('run-1')
    // The parser attaches BEFORE the process launches, so no NDJSON line is missed.
    const attachOrder = observations.attach.mock.invocationCallOrder[0]
    const startOrder = vi.mocked(context.adapters.codex.start).mock.invocationCallOrder[0]
    expect(attachOrder).toBeDefined()
    expect(startOrder).toBeDefined()
    expect(attachOrder!).toBeLessThan(startOrder!)
  })

  it('feeds raw process.output chunks to the parser BEFORE the 32ms batcher', async () => {
    const observations = makeObservations()
    const context = setup(undefined, false, undefined, undefined, undefined, { observations })
    await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      prompt: 'Implement',
      mode: 'exec',
    })
    const batched: string[] = []
    context.events.subscribe('agent.output', ({ data }) => batched.push(data))

    const chunk = '{"type":"turn.started"}\n'
    context.events.emit('process.output', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      data: chunk,
    })
    // Synchronously ingested; the batched agent.output event has NOT fired yet.
    expect(observations.ingestChunk).toHaveBeenCalledWith('run-1', chunk)
    expect(batched).toEqual([])
  })

  it('does not attach a parser for interactive runs or structured:"none" agents', async () => {
    const observations = makeObservations()
    const permissions = makePermissions()
    const context = setup(undefined, false, undefined, undefined, undefined, {
      observations,
      permissions,
    })
    // Interactive claude: mode gate closes the parser even though the gate is on.
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'claude' })
    expect(observations.attach).not.toHaveBeenCalled()
    expect(permissions.suppressCommandAudit).not.toHaveBeenCalled()
  })

  it('hands the structured error to the classifier on a failed exit (ADR-0010 §4)', async () => {
    const structuredError = { kind: 'error' as const, message: 'rate limit exceeded, try again' }
    const observations = {
      ...makeObservations(),
      structuredErrorFor: vi.fn(() => structuredError),
    }
    const classify = vi.fn(() => ({ kind: 'rate-limited' as const, retryable: true }))
    const context = setup(undefined, false, undefined, undefined, undefined, {
      observations,
      failureClassifiers: [{ agentId: 'codex', classify }],
    })
    await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      prompt: 'Implement',
      mode: 'exec',
    })
    context.events.emit('process.exited', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      exitCode: 1,
    })

    // The held tail line was flushed before classification read the error.
    expect(observations.flush).toHaveBeenCalledWith('run-1')
    expect(classify).toHaveBeenCalledWith(
      expect.objectContaining({ exitCode: 1, structuredEvents: [structuredError] }),
    )
    expect(context.manager.get('run-1')).toMatchObject({
      ok: true,
      data: { status: 'failed', failureClassification: { kind: 'rate-limited' } },
    })
  })
})

describe('AgentManager decision integration (TASK-130, ADR-0014)', () => {
  const RATE_LIMITED = {
    kind: 'rate-limited' as const,
    retryable: true,
    resetAt: '2026-09-10T01:00:00.000Z',
  }

  function requireDecisions(context: TestContext): DecisionService {
    if (context.decisions === undefined) throw new Error('setup without withDecisions')
    return context.decisions
  }

  function openStalledDecision(decisions: DecisionService, runId: string): string {
    const opened = decisions.open({
      workspaceId: 'workspace-1',
      kind: 'stalled_run',
      severity: 'warning',
      dedupeKey: runId,
      title: 'The Agent run has gone silent',
      detail: { kind: 'stalled_run', silentForMs: 60_000 },
      options: [
        { id: 'keep_waiting', label: 'Keep waiting' },
        { id: 'stop', label: 'Stop the run' },
      ],
      runId,
    })
    if (!opened.ok) throw new Error(opened.error.message)
    return opened.data.id
  }

  it('stopExited with a rate-limited classification opens a rate_limit decision; retry relaunches the run', async () => {
    const context = setup(undefined, false, undefined, undefined, undefined, {
      failureClassifiers: [{ agentId: 'codex', classify: () => RATE_LIMITED }],
      withDecisions: true,
    })
    const decisions = requireDecisions(context)
    await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      prompt: 'Implement',
    })

    context.events.emit('process.exited', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      exitCode: 1,
    })

    expect(context.manager.get('run-1')).toMatchObject({
      ok: true,
      data: { status: 'failed', failureClassification: { kind: 'rate-limited' } },
    })
    const open = decisions.list({ kind: 'rate_limit', status: 'open' })
    expect(open.ok && open.data.length === 1).toBe(true)
    const decision = open.ok ? open.data[0] : undefined
    expect(decision).toMatchObject({
      workspaceId: 'workspace-1',
      kind: 'rate_limit',
      severity: 'warning',
      runId: 'run-1',
      dedupeKey: 'rate_limit:run-1',
      detail: { kind: 'rate_limit', limitedUntil: '2026-09-10T01:00:00.000Z' },
      options: [
        { id: 'continue_with_account', label: 'Continue with another account' },
        { id: 'retry', label: 'Retry' },
        { id: 'wait', label: 'Wait' },
      ],
    })
    if (decision === undefined) throw new Error('unreachable')

    // retry mirrors the Alert's restart: a fresh interactive run with the
    // terminal run's launch parameters.
    const resolved = decisions.resolve(decision.id, 'retry', 'user')
    expect(resolved.ok).toBe(true)
    await vi.waitFor(() => {
      expect(context.adapters.codex.start).toHaveBeenCalledTimes(2)
    })
    expect(context.manager.get('run-2')).toMatchObject({
      ok: true,
      data: {
        status: 'running',
        agentType: 'codex',
        prompt: 'Implement',
        mode: 'interactive',
        executionMode: 'attended',
      },
    })
  })

  it('wait performs no Main-side action', async () => {
    const context = setup(undefined, false, undefined, undefined, undefined, {
      failureClassifiers: [{ agentId: 'codex', classify: () => RATE_LIMITED }],
      withDecisions: true,
    })
    const decisions = requireDecisions(context)
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    context.events.emit('process.exited', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      exitCode: 1,
    })
    const open = decisions.list({ kind: 'rate_limit', status: 'open' })
    const decision = open.ok ? open.data[0] : undefined
    if (decision === undefined) throw new Error('expected an open rate_limit decision')

    const resolved = decisions.resolve(decision.id, 'wait', 'user')
    expect(resolved.ok).toBe(true)
    await Promise.resolve()

    expect(context.adapters.codex.start).toHaveBeenCalledTimes(1)
  })

  it('settleFailedStop (failAndStop of a queued run) opens the decision and cancels the run\u2019s earlier decisions first', async () => {
    const context = setup(
      { maxGlobalRuns: 1, maxRunsPerWorkspace: 3, maxRunsPerAgent: 2 },
      false,
      undefined,
      undefined,
      undefined,
      { withDecisions: true },
    )
    const decisions = requireDecisions(context)
    // read-only approval keeps run-1 out of the attended-write conflict so
    // run-2 queues on the concurrency limit.
    await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      approvalMode: 'read-only',
    })
    const queued = await context.manager.start({ workspaceId: 'workspace-1', agentType: 'claude' })
    expect(queued).toMatchObject({ ok: true, data: { id: 'run-2', status: 'queued' } })
    // The live phase left a stalled_run decision open for the queued run.
    const stalledId = openStalledDecision(decisions, 'run-2')

    const stopped = await context.manager.failAndStop('run-2', {
      kind: 'rate-limited',
      retryable: true,
    })
    expect(stopped).toMatchObject({
      ok: true,
      data: { status: 'failed', failureClassification: { kind: 'rate-limited' } },
    })

    // Ordering: cancelBySource ran BEFORE the rate_limit open — the stale
    // stalled_run row is cancelled, the fresh rate_limit row stays open.
    expect(decisions.get(stalledId)).toMatchObject({ ok: true, data: { status: 'cancelled' } })
    const open = decisions.list({ kind: 'rate_limit', status: 'open' })
    expect(open.ok && open.data.length === 1).toBe(true)
    expect(open.ok && open.data[0]?.runId === 'run-2').toBe(true)
  })

  it('stopExited cancels the run\u2019s open decisions on a clean exit', async () => {
    const context = setup(undefined, false, undefined, undefined, undefined, {
      withDecisions: true,
    })
    const decisions = requireDecisions(context)
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    const stalledId = openStalledDecision(decisions, 'run-1')

    context.events.emit('process.exited', {
      processId: 'codex:run-1',
      agentRunId: 'run-1',
      exitCode: 0,
    })

    expect(context.manager.get('run-1')).toMatchObject({ ok: true, data: { status: 'completed' } })
    expect(decisions.get(stalledId)).toMatchObject({ ok: true, data: { status: 'cancelled' } })
    // No classification → no rate_limit decision.
    expect(decisions.list({ status: 'open' })).toMatchObject({ ok: true, data: [] })
  })

  it('cancel() cancels the run\u2019s open decisions', async () => {
    const context = setup(undefined, false, undefined, undefined, undefined, {
      withDecisions: true,
    })
    const decisions = requireDecisions(context)
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    const stalledId = openStalledDecision(decisions, 'run-1')

    // The mock adapter's cancel resolves without a process.exited event, so
    // cancel() itself performs the terminal settle.
    const cancelled = await context.manager.cancel('run-1')
    expect(cancelled).toMatchObject({ ok: true, data: { status: 'cancelled' } })
    expect(decisions.get(stalledId)).toMatchObject({ ok: true, data: { status: 'cancelled' } })
  })
})

describe('AgentManager transient retry (TASK-121, Milestone 25 §5.4)', () => {
  const NETWORK = { kind: 'network' as const, retryable: true }
  const ONE_ATTEMPT: RetryConfig = { transientAttempts: 1 }
  /** Real-timer wait: the retry evaluation is deferred to a macrotask. */
  const settle = (ms = 50): Promise<void> =>
    new Promise((resolve) => {
      setTimeout(resolve, ms)
    })

  function retrySetup(
    classification: AgentFailureClassification,
    options?: {
      retry?: RetryConfig
      workflows?: NonNullable<AgentManagerDeps['workflows']>
      hostProcesses?: Pick<HostProcessControl, 'probe' | 'identity' | 'terminate'>
    },
  ): TestContext {
    return setup(undefined, false, undefined, options?.hostProcesses, undefined, {
      failureClassifiers: [{ agentId: 'codex', classify: () => classification }],
      ...(options?.retry === undefined ? {} : { retry: options.retry }),
      ...(options?.workflows === undefined ? {} : { workflows: options.workflows }),
    })
  }

  function failRun(context: TestContext, runId: string): void {
    context.events.emit('process.exited', {
      processId: `codex:${runId}`,
      agentRunId: runId,
      exitCode: 1,
    })
  }

  /** Waits until the retry link on `runId` is visible (post-continuation write). */
  async function waitForRetryLink(context: TestContext, runId: string, sourceRunId: string) {
    await vi.waitFor(() => {
      const run = context.manager.get(runId)
      expect(run.ok && run.data?.retryOfRunId === sourceRunId).toBe(true)
    })
  }

  it('retries a transient network failure through the continuation mechanism and persists agent.retry_scheduled', async () => {
    const workflows = { hasStepWithAgentRun: vi.fn(() => ({ ok: true as const, data: false })) }
    const context = retrySetup(NETWORK, { retry: ONE_ATTEMPT, workflows })
    const scheduled: WorkbenchEvents['agent.retry_scheduled'][] = []
    context.events.subscribe('agent.retry_scheduled', (payload) => {
      scheduled.push(payload)
    })
    const sourceStatesAtTargetStart: string[] = []
    context.events.subscribe('agent.started', ({ runId }) => {
      if (runId !== 'run-1') {
        const source = context.manager.get('run-1')
        sourceStatesAtTargetStart.push(source.ok ? (source.data?.status ?? 'missing') : 'error')
      }
    })
    const worktree = context.worktrees.create({
      id: 'worktree-1',
      workspaceId: 'workspace-1',
      branch: 'agent/run-1',
      baseBranch: 'main',
      path: '/worktrees/run-1',
      state: 'ready',
      isolation: 'worktree',
    })
    if (!worktree.ok) throw new Error(worktree.error.message)
    await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      worktreeId: 'worktree-1',
      executionMode: 'orchestrated',
      prompt: 'Implement',
    })

    failRun(context, 'run-1')
    expect(context.manager.get('run-1')).toMatchObject({
      ok: true,
      data: { status: 'failed', failureClassification: { kind: 'network' } },
    })

    await waitForRetryLink(context, 'run-2', 'run-1')
    expect(context.adapters.codex.start).toHaveBeenCalledTimes(2)
    // The Workflow membership probe ran and did not claim the source run.
    expect(workflows.hasStepWithAgentRun).toHaveBeenCalledWith('run-1')
    // The target run continues the source: same worktree, and it was created
    // only after the source was terminal (§19.3 flow A).
    expect(context.manager.get('run-2')).toMatchObject({
      ok: true,
      data: {
        status: 'running',
        worktreeId: 'worktree-1',
        retryOfRunId: 'run-1',
        executionMode: 'orchestrated',
      },
    })
    expect(sourceStatesAtTargetStart).toEqual(['failed'])
    // Live event plus durable event on the TARGET run (events.jsonl + agent_events).
    expect(scheduled).toEqual([{ sourceRunId: 'run-1', targetRunId: 'run-2', attempt: 1 }])
    const persisted = context.agentEvents.listByRun('run-2')
    expect(persisted.ok).toBe(true)
    if (!persisted.ok) return
    const retryEvents = persisted.data.filter(
      (event) => event.eventType === 'agent.retry_scheduled',
    )
    expect(retryEvents).toHaveLength(1)
    expect(retryEvents[0]?.payload).toMatchObject({
      sourceRunId: 'run-1',
      targetRunId: 'run-2',
      attempt: 1,
    })
  })

  it('does not retry when the classification is network but not retryable', async () => {
    const context = retrySetup({ kind: 'network', retryable: false }, { retry: ONE_ATTEMPT })
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    failRun(context, 'run-1')
    await settle()
    expect(context.adapters.codex.start).toHaveBeenCalledTimes(1)
    expect(context.manager.get('run-2')).toEqual({ ok: true, data: null })
  })

  it('does not retry when the handoff parsed cleanly (parseStatus ok)', async () => {
    const context = retrySetup(NETWORK, { retry: ONE_ATTEMPT })
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    const files = context.paths.runFiles('run-1')
    if (!files.ok) throw new Error(files.error.message)
    writeFileSync(
      files.data.handoff,
      JSON.stringify({ runId: 'run-1', type: 'implementation', summary: 'Partial but valid.' }),
      'utf8',
    )
    failRun(context, 'run-1')
    expect(context.handoffs.getByRunId('run-1')).toMatchObject({
      ok: true,
      data: { parseStatus: 'ok' },
    })
    await settle()
    expect(context.adapters.codex.start).toHaveBeenCalledTimes(1)
    expect(context.manager.get('run-2')).toEqual({ ok: true, data: null })
  })

  it('does not retry a run claimed by a Workflow step', async () => {
    const context = retrySetup(NETWORK, {
      retry: ONE_ATTEMPT,
      workflows: { hasStepWithAgentRun: vi.fn(() => ({ ok: true as const, data: true })) },
    })
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    failRun(context, 'run-1')
    await settle()
    expect(context.adapters.codex.start).toHaveBeenCalledTimes(1)
    expect(context.manager.get('run-2')).toEqual({ ok: true, data: null })
  })

  it('stops at the transientAttempts chain limit (three retries, then no more)', async () => {
    const context = retrySetup(NETWORK, { retry: { transientAttempts: 3 } })
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })

    failRun(context, 'run-1')
    await waitForRetryLink(context, 'run-2', 'run-1')
    failRun(context, 'run-2')
    await waitForRetryLink(context, 'run-3', 'run-2')
    failRun(context, 'run-3')
    await waitForRetryLink(context, 'run-4', 'run-3')
    expect(context.adapters.codex.start).toHaveBeenCalledTimes(4)
    // The chain reads back correctly: each retry links to its source.
    expect(context.manager.get('run-2')).toMatchObject({
      ok: true,
      data: { retryOfRunId: 'run-1' },
    })
    expect(context.manager.get('run-3')).toMatchObject({
      ok: true,
      data: { retryOfRunId: 'run-2' },
    })
    expect(context.manager.get('run-4')).toMatchObject({
      ok: true,
      data: { retryOfRunId: 'run-3' },
    })
    const attempts = context.agentEvents.listByRun('run-4')
    expect(attempts.ok).toBe(true)
    if (!attempts.ok) return
    expect(
      attempts.data.find((event) => event.eventType === 'agent.retry_scheduled')?.payload,
    ).toMatchObject({ sourceRunId: 'run-3', targetRunId: 'run-4', attempt: 3 })

    // The fourth network failure is the third retry on the chain: no run-5.
    failRun(context, 'run-4')
    await settle()
    expect(context.adapters.codex.start).toHaveBeenCalledTimes(4)
    expect(context.manager.get('run-5')).toEqual({ ok: true, data: null })
  })

  it('transientAttempts 0 keeps the current behavior exactly', async () => {
    const context = retrySetup(NETWORK, { retry: { transientAttempts: 0 } })
    const scheduled: unknown[] = []
    context.events.subscribe('agent.retry_scheduled', (payload) => {
      scheduled.push(payload)
    })
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    failRun(context, 'run-1')
    await settle()
    expect(context.manager.get('run-1')).toMatchObject({
      ok: true,
      data: { status: 'failed', failureClassification: { kind: 'network' } },
    })
    expect(context.adapters.codex.start).toHaveBeenCalledTimes(1)
    expect(context.manager.get('run-2')).toEqual({ ok: true, data: null })
    expect(scheduled).toEqual([])
    const persisted = context.agentEvents.listByRun('run-1')
    expect(persisted.ok).toBe(true)
    if (!persisted.ok) return
    expect(
      persisted.data.filter((event) => event.eventType === 'agent.retry_scheduled'),
    ).toHaveLength(0)
  })

  it.each([
    [{ kind: 'rate-limited', retryable: true }],
    [{ kind: 'authentication-required', retryable: false }],
    [{ kind: 'authentication-expired', retryable: false }],
    [{ kind: 'permission', retryable: false }],
    [{ kind: 'unknown', retryable: true }],
    [{ kind: 'process-crash', retryable: true }],
  ] satisfies [AgentFailureClassification][])(
    'never auto-retries the %s classification',
    async (classification) => {
      const context = retrySetup(classification, { retry: { transientAttempts: 3 } })
      await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
      failRun(context, 'run-1')
      await settle()
      expect(context.adapters.codex.start).toHaveBeenCalledTimes(1)
      expect(context.manager.get('run-2')).toEqual({ ok: true, data: null })
    },
  )

  it('retries a launch-time failure classified as a transient network error', async () => {
    const context = retrySetup(NETWORK, { retry: ONE_ATTEMPT })
    context.adapters.codex.start = vi.fn(async () => ({
      ok: false as const,
      error: {
        code: 'UNKNOWN' as const,
        message: 'fetch failed: ECONNRESET',
        retryable: true,
      },
    }))
    const started = await context.manager.start({
      workspaceId: 'workspace-1',
      agentType: 'codex',
      prompt: 'Implement',
    })
    expect(started).toMatchObject({ ok: true, data: { id: 'run-1', status: 'failed' } })

    // The continuation's launch must succeed for the retry to materialize.
    const codex = mockAdapter(CODEX_AGENT)
    context.adapters.codex.start = codex.start
    await waitForRetryLink(context, 'run-2', 'run-1')
    expect(context.manager.get('run-2')).toMatchObject({
      ok: true,
      data: { status: 'running', retryOfRunId: 'run-1' },
    })
  })

  it('creates the target only after the source process is confirmed gone (§19.3 survivor judgment)', async () => {
    // The launch records pidIdentity 'tok-1'; the survivor probe later reads
    // the same token, but termination FAILS — the process is alive, so the
    // continuation (and with it the retry) must abort.
    const hostProcesses = {
      identity: vi.fn(async () => ({ ok: true as const, data: 'tok-1' })),
      terminate: vi.fn(async () => ({
        ok: false as const,
        error: { code: 'UNKNOWN' as const, message: 'kill failed', retryable: true },
      })),
      probe: vi.fn(async () => ({ ok: true as const, data: true })),
    }
    const context = retrySetup(NETWORK, { retry: ONE_ATTEMPT, hostProcesses })
    await context.manager.start({ workspaceId: 'workspace-1', agentType: 'codex' })
    failRun(context, 'run-1')
    // Race the deferred evaluation: strip the exit code so the §19.3 flow-A
    // survivor probe (not the recorded exit) has to prove the process is gone.
    const stripped = context.runs.update('run-1', { exitCode: null })
    expect(stripped.ok).toBe(true)

    await settle()
    expect(hostProcesses.terminate).toHaveBeenCalled()
    expect(context.adapters.codex.start).toHaveBeenCalledTimes(1)
    expect(context.manager.get('run-2')).toEqual({ ok: true, data: null })
  })
})
