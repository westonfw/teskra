import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { resolve } from 'node:path'

import type {
  IpcResult,
  NativeSession,
  PublicAppError,
  SystemHealth,
  WorkspaceRuntimeRef,
} from '@teskra/contracts'

import { createConfigService } from '../config/config-service'
import { APP_VERSION } from '../build-info'
import { createArtifactStore } from '../artifacts/artifact-store'
import { createAgentDetector } from '../agents/agent-detector'
import { createUsageTracker } from '../agents/usage-tracker'
import { createAgentBlockerDecisionBridge } from '../agents/agent-blocker-decisions'
import { createAgentHealthManager } from '../agents/agent-health-manager'
import { createAgentManager } from '../agents/agent-manager'
import { createHandoffCollector } from '../agents/handoff-collector'
import { createProgressFollower } from '../agents/progress-follower'
import { createObservationRecorder } from '../agents/observation/observation-recorder'
import { createRunWatchdogService, type RunWatchdogService } from '../agents/run-watchdog-service'
import { createDefaultAgentRegistry } from '../agents/agent-registry'
import { createDefaultSelectionService } from '../agents/default-selection-service'
import { createAccountProfileAdapterRegistry } from '../agents/accounts/account-profile-adapter'
import { createAccountProfileManager } from '../agents/accounts/account-profile-manager'
import { createAccountProfileStatusService } from '../agents/accounts/account-profile-status-service'
import { createAccountLoginService } from '../agents/accounts/account-login-service'
import { createExecutionProfileManager } from '../agents/execution-profiles/execution-profile-manager'
import { createProfileAliasManager } from '../agents/profile-alias-manager'
import { createClaudeAccountProfileAdapter } from '../agents/accounts/adapters/claude-account-profile-adapter'
import { registerCodexAccountProfileAdapter } from '../agents/accounts/adapters/codex-account-profile-adapter'
import { createFakeAccountProfileAdapter } from '../agents/accounts/adapters/fake-account-profile-adapter'
import { registerKimiAccountProfileAdapter } from '../agents/accounts/adapters/kimi-account-profile-adapter'
import { createClaudeAdapter } from '../agents/adapters/claude-adapter'
import { createClaudeFailureClassifier } from '../agents/adapters/claude-failure-classifier'
import { createCodexAdapter } from '../agents/adapters/codex-adapter'
import { createCodexFailureClassifier } from '../agents/adapters/codex-failure-classifier'
import { createFakeAgentAdapter } from '../agents/adapters/fake-agent-adapter'
import { createTextFailureClassifier } from '../agents/adapters/failure-classifier'
import { FAKE_AGENT } from '../agents/definitions/fake'
import { createKimiAdapter } from '../agents/adapters/kimi-adapter'
import { createRunLogStore } from '../agents/run-log-store'
import { openDatabase, type TeskraDatabase } from '../db'
import { migrateDatabase } from '../db/migrations'
import {
  createAgentEventRepository,
  createAgentRunRepository,
  createAccountEventRepository,
  createAccountProfileRepository,
  createArtifactRepository,
  createCriteriaRepository,
  createExecutionProfileRepository,
  createHandoffRepository,
  createMemoryRepository,
  createPermissionRepository,
  createProfileAliasRepository,
  createReviewRepository,
  createTaskRepository,
  createUsageRepository,
  createWorkflowRunRepository,
  createWorkspaceRepository,
  createWorktreeRepository,
} from '../db/repositories'
import { createEventBus } from '../events/event-bus'
import { createAutoCommitService } from '../git/auto-commit-service'
import { createDiffService } from '../git/diff-service'
import { createGitManager } from '../git/git-manager'
import { createMergePreflightService } from '../git/merge-preflight-service'
import { createMergeService } from '../git/merge-service'
import { createWorktreeManager } from '../git/worktree-manager'
import { createDoctorService } from '../doctor/doctor-service'
import { createDecisionRepository } from '../decisions/decision-repository'
import { createDecisionService } from '../decisions/decision-service'
import { createHandoffDegradedActions } from '../decisions/handoff-degraded-actions'
import { getLogger, initializeLogging } from '../logger'
import { createRetentionService } from '../maintenance/retention-service'
import { createTeskraPaths, type TeskraPaths } from '../paths'
import { createCommandRunner, type CommandRunner } from '../process/command-runner'
import { createHostProcessControl } from '../process/host-processes'
import { createProcessManager } from '../process/process-manager'
import { createPermissionManager } from '../permissions/permission-manager'
import { createPromptTemplateService } from '../prompts/prompt-template-service'
import { createReconciliationService } from '../recovery/reconciliation-service'
import { createRecoveryCenterService } from '../recovery/recovery-center-service'
import { createResumeService } from '../recovery/resume-service'
import { createReviewCollector } from '../agents/review-collector'
import { createReviewPanelService } from '../agents/review-panel-service'
import { createReviewerService } from '../agents/reviewer-service'
import {
  createCredentialStore,
  createUnavailableCipher,
  type CredentialCipher,
} from '../security/credential-store'
import { createTerminalManager } from '../terminal/terminal-manager'
import { createCriteriaManager } from '../tasks/criteria-manager'
import { createMemoryManager } from '../memory/memory-manager'
import { createContextBuilder } from '../memory/context-builder'
import { createTaskManager } from '../tasks/task-manager'
import { createSendTaskMessageService } from '../tasks/send-message-service'
import { createThreadProjection } from '../tasks/thread-projection'
import { createWorkflowDefinitionLoader } from '../workflows/definition-loader'
import {
  createCriteriaGateStepExecutor,
  createRoundScoreReader,
} from '../workflows/criteria-gate-step-executor'
import { createDispatchService } from '../workflows/dispatch-service'
import { createFullWorkflowService } from '../workflows/full-workflow-service'
import { createWorkflowLaunchDefaultsService } from '../workflows/workflow-launch-defaults'
import { createIterationController } from '../workflows/iteration-controller'
import { createReviewPanelStepExecutor } from '../workflows/review-panel-step-executor'
import { createShellConfirmationService } from '../workflows/shell-confirmation'
import { createShellStepExecutor } from '../workflows/shell-step-executor'
import { createWorkflowEngine } from '../workflows/workflow-engine'
import { createWorkflowRunStore } from '../workflows/workflow-run-store'
import {
  createWorkspaceRuntime,
  type WorkspaceRuntime,
  type WslEnvironmentInfo,
} from '../workspace/runtime'
import { trustedRepoRoot } from '../workspace/trust'
import { createWorkspaceManager } from '../workspace/workspace-manager'
import { createWslManager } from '../workspace/wsl-manager'
import type { TeskraRuntime } from './facade'

/** Private host integration surface. Never registered on either IPC transport. */
export interface RuntimeServices {
  db: TeskraDatabase['connection']
  repositories: ReturnType<typeof createRepositories>
  runtimeFor: (ref: WorkspaceRuntimeRef) => ReturnType<typeof createWorkspaceRuntime>
  processManager: ReturnType<typeof createProcessManager>
  registry: Extract<ReturnType<typeof createDefaultAgentRegistry>, { ok: true }>['data']
  agentDetector: ReturnType<typeof createAgentDetector>
  accountProfileManager: ReturnType<typeof createAccountProfileManager>
  profileAdapters: Extract<
    ReturnType<typeof createAccountProfileAdapterRegistry>,
    { ok: true }
  >['data']
  commands: CommandRunner
  decisionService: ReturnType<typeof createDecisionService>
  hostProcesses: ReturnType<typeof createHostProcessControl>
  events: import('../events/event-bus').EventBus
  config: ReturnType<typeof createConfigService>
  credentialAvailable: boolean
  autoCommit: ReturnType<typeof createAutoCommitService>
  stopWebExecutions(): Promise<void>
  nativeSlots: Map<string, NativeSession>
  onSlotReleased: () => void
}

export interface ComposeRuntimeOptions {
  /** Local launcher overrides. Never persisted to a profile or read from a workspace. */
  readonly hostAgentPaths?: ReadonlyMap<string, string>
  readonly onServices?: (services: RuntimeServices) => void
  readonly paths?: TeskraPaths
  readonly database?: TeskraDatabase
  readonly commands?: CommandRunner
  readonly appVersion?: string
  readonly runtimeVersion?: string
  readonly hostPlatform?: NodeJS.Platform
  /** Test/startup override; otherwise WslManager probes without blocking availability. */
  readonly wslInfo?: WslEnvironmentInfo
  /** Defaults true. Tests may disable filesystem logging. */
  readonly initializeLogs?: boolean
  /** Electron shell adapter, injected by main/index.ts to keep Runtime Electron-free. */
  readonly openPath?: (path: string) => Promise<string>
  /** Electron directory dialog adapter, injected by main/index.ts. */
  readonly selectDirectory?: () => Promise<string | null>
  /** Explicit packaging boundary: Fake Agent is available only in development/tests. */
  readonly includeDevelopmentAgents?: boolean
  /** Test/dev override for the repository-distributed Fake Agent script. */
  readonly fakeAgentScriptPath?: string
  /**
   * TASK-088: OS-backed encryption provider (Electron safeStorage), injected
   * by main/index.ts to keep the Runtime Electron-free. Without it the
   * Credential Store degrades explicitly to "unavailable".
   */
  readonly credentialCipher?: CredentialCipher
}

function createRepositories(connection: TeskraDatabase['connection']) {
  return {
    workspaces: createWorkspaceRepository(connection),
    tasks: createTaskRepository(connection),
    agentRuns: createAgentRunRepository(connection),
    agentEvents: createAgentEventRepository(connection),
    accountProfiles: createAccountProfileRepository(connection),
    accountEvents: createAccountEventRepository(connection),
    executionProfiles: createExecutionProfileRepository(connection),
    profileAliases: createProfileAliasRepository(connection),
    artifacts: createArtifactRepository(connection),
    worktrees: createWorktreeRepository(connection),
    workflowRuns: createWorkflowRunRepository(connection),
    criteria: createCriteriaRepository(connection),
    reviews: createReviewRepository(connection),
    handoffs: createHandoffRepository(connection),
    memory: createMemoryRepository(connection),
    permissions: createPermissionRepository(connection),
    decisions: createDecisionRepository(connection),
    usage: createUsageRepository(connection),
  }
}

/**
 * The only application composition root (TASK-081). It is Electron-free and
 * can be instantiated under plain Node; main/index.ts owns only Electron
 * lifecycle/window concerns and supplies the app version.
 */
export async function composeTeskraRuntime(
  options: ComposeRuntimeOptions = {},
): Promise<IpcResult<TeskraRuntime>> {
  const paths = options.paths ?? createTeskraPaths()
  if (options.initializeLogs !== false) {
    const logging = initializeLogging(paths)
    if (!logging.ok) {
      getLogger('app').error(
        { err: logging.error },
        'File logging unavailable; falling back to stdout.',
      )
    }
  }

  const opened =
    options.database === undefined
      ? openDatabase(paths)
      : { ok: true as const, data: options.database }
  if (!opened.ok) {
    return opened
  }
  const database = opened.data
  const migrated = migrateDatabase(database.connection)
  if (!migrated.ok) {
    database.close()
    return migrated
  }

  const repositories = createRepositories(database.connection)
  const config = createConfigService({ paths, workspaces: repositories.workspaces })
  const resolvedConfig = config.resolve()
  if (!resolvedConfig.ok) {
    database.close()
    return resolvedConfig
  }

  const registeredAgents = createDefaultAgentRegistry(options.includeDevelopmentAgents === true)
  if (!registeredAgents.ok) {
    database.close()
    return registeredAgents
  }

  const events = createEventBus()
  // TASK-128 (ADR-0014): the persisted Decision Inbox. The service owns the
  // lifecycle only — the action behind a resolution belongs to the source
  // modules' onResolved handlers (TASK-129/130 wire those). Created right
  // after the bus because the workflow run store, merge service, agent
  // manager, watchdog and progress bridge below all take it as a dependency;
  // expiry rides the watchdog's single timer (ADR-0014 §4), wired where the
  // watchdog is created.
  const decisionService = createDecisionService({
    decisions: repositories.decisions,
    events,
  })
  const commands = options.commands ?? createCommandRunner({ hostPlatform: options.hostPlatform })
  const wsl = createWslManager({ commands, config })
  let wslInfo = options.wslInfo
  if (wslInfo === undefined) {
    const detected = await wsl.getRuntimeInfo()
    if (detected.ok) {
      wslInfo = detected.data
    } else {
      wslInfo = { available: false }
      getLogger('runtime').info(
        { err: detected.error },
        'WSL unavailable; WSL workspaces disabled.',
      )
    }
  }

  const runtimeFor = (ref: WorkspaceRuntimeRef) =>
    createWorkspaceRuntime(ref, { paths, hostPlatform: options.hostPlatform, wsl: wslInfo })
  const credentials = createCredentialStore({
    paths,
    cipher: options.credentialCipher ?? createUnavailableCipher(),
  })
  if (!credentials.isAvailable()) {
    getLogger('security').warn(
      'Credential encryption is unavailable; sensitive values will not be persisted.',
    )
  }
  const workspaceManager = createWorkspaceManager(repositories.workspaces, {
    createRuntime: runtimeFor,
    credentials,
  })
  const processManager = createProcessManager({
    events,
    hostPlatform: options.hostPlatform,
  })
  const terminalManager = createTerminalManager({
    processes: processManager,
    events,
    workspaces: repositories.workspaces,
    resolveRuntime: (workspace) => runtimeFor(workspace.runtime),
    credentials,
  })
  const taskManager = createTaskManager({
    tasks: repositories.tasks,
    workspaces: repositories.workspaces,
    events,
  })
  const promptTemplates = createPromptTemplateService({ paths })
  const workflowDefinitions = createWorkflowDefinitionLoader({ paths })
  const workflowRunStore = createWorkflowRunStore({
    workflowRuns: repositories.workflowRuns,
    tasks: repositories.tasks,
    // TASK-130: terminal workflow runs cancel their open decisions here — the
    // store's setRunStatus is the single chokepoint for every terminal path.
    decisions: decisionService,
  })
  /**
   * TASK-118 (code-review P0-3): repo root handed to repo-local loaders
   * (workflows / prompts); a restricted workspace gets undefined so only
   * built-in / global content loads. Every skip is security-logged.
   */
  const trustedRepoRootFor = (workspaceId?: string): IpcResult<string | undefined> => {
    if (workspaceId === undefined) {
      return { ok: true, data: undefined }
    }
    const workspace = repositories.workspaces.getById(workspaceId)
    if (!workspace.ok) {
      return workspace
    }
    if (workspace.data === null) {
      return {
        ok: false,
        error: {
          code: 'WORKSPACE_NOT_FOUND',
          message: 'The selected workspace no longer exists.',
          retryable: false,
        },
      }
    }
    const trusted = trustedRepoRoot(workspace.data)
    if (trusted === undefined) {
      getLogger('security').warn(
        { workspaceId },
        'Workspace is restricted; repo-local content is not loaded.',
      )
    }
    return { ok: true, data: trusted }
  }
  const criteriaManager = createCriteriaManager({
    criteria: repositories.criteria,
    tasks: repositories.tasks,
    runs: repositories.agentRuns,
    events,
  })
  const memoryManager = createMemoryManager({
    memory: repositories.memory,
    workspaces: repositories.workspaces,
    paths,
  })
  const contextBuilder = createContextBuilder({
    tasks: repositories.tasks,
    criteria: repositories.criteria,
    runs: repositories.agentRuns,
    handoffs: repositories.handoffs,
    memory: memoryManager,
  })
  const artifactStore = createArtifactStore({
    artifacts: repositories.artifacts,
    tasks: repositories.tasks,
    runs: repositories.agentRuns,
    events,
    paths,
  })
  const gitManager = createGitManager({
    commands,
    workspaces: repositories.workspaces,
    events,
    resolveRuntime: (workspace) => runtimeFor(workspace.runtime),
    openPath: options.openPath,
  })
  const diffService = createDiffService({ git: gitManager })
  const worktreeManager = createWorktreeManager({
    commands,
    workspaces: repositories.workspaces,
    worktrees: repositories.worktrees,
    events,
    resolveRuntime: (workspace) => runtimeFor(workspace.runtime),
  })
  const mergePreflight = createMergePreflightService({
    commands,
    workspaces: repositories.workspaces,
    worktrees: repositories.worktrees,
    runs: repositories.agentRuns,
    criteria: repositories.criteria,
    reviews: repositories.reviews,
    resolveRuntime: (workspace) => runtimeFor(workspace.runtime),
  })
  const mergeService = createMergeService({
    commands,
    workspaces: repositories.workspaces,
    worktrees: repositories.worktrees,
    runs: repositories.agentRuns,
    tasks: repositories.tasks,
    events,
    preflight: mergePreflight,
    resolveRuntime: (workspace) => runtimeFor(workspace.runtime),
    // TASK-130 (§9.2): overridable-only blocked merges open a merge_blocked
    // decision; force_merge re-runs the merge with force.
    decisions: decisionService,
  })
  // TASK-069: the RetentionService GC reads the `retention` config group per
  // workspace through the Config Layers (TASK-080).
  const retentionService = createRetentionService({
    commands,
    workspaces: repositories.workspaces,
    worktrees: repositories.worktrees,
    runs: repositories.agentRuns,
    handoffs: repositories.handoffs,
    events,
    paths,
    resolveRuntime: (workspace) => runtimeFor(workspace.runtime),
    resolvePolicy: (workspaceId) => {
      const resolved = config.resolve(workspaceId === undefined ? undefined : { workspaceId })
      return resolved.ok ? { ok: true, data: resolved.data.config.retention } : resolved
    },
  })
  const agentDetector = createAgentDetector({
    hostUserHome: homedir(),
    ...(options.hostAgentPaths && { hostAgentPaths: options.hostAgentPaths }),
    registry: registeredAgents.data,
    commands,
    config,
    resolveRuntime: runtimeFor,
  })
  const agentHealth = createAgentHealthManager({
    registry: registeredAgents.data,
    detector: agentDetector,
  })
  // Milestone 24 (TASK-100): the account-profile adapter registry (Codex /
  // Claude / Kimi) and the AccountProfileManager. resolveExecutable surfaces the
  // detector's per-runtime executable override for login commands; detection
  // itself is async and stays with the Login Terminal (TASK-102/104).
  const accountProfileAdapters = createAccountProfileAdapterRegistry()
  if (!accountProfileAdapters.ok) {
    database.close()
    return accountProfileAdapters
  }
  const codexAccountAdapter = registerCodexAccountProfileAdapter(accountProfileAdapters.data, {
    commands,
    createRuntime: runtimeFor,
    resolveExecutable: (profile) => {
      const override = agentDetector.getExecutableOverride({
        agentId: profile.agentId,
        runtime: profile.runtime,
      })
      return override.ok ? (override.data ?? undefined) : undefined
    },
  })
  if (!codexAccountAdapter.ok) {
    database.close()
    return codexAccountAdapter
  }
  const claudeAccountAdapter = accountProfileAdapters.data.register(
    createClaudeAccountProfileAdapter({
      commands,
      createRuntime: runtimeFor,
      resolveExecutable: (profile) => {
        const override = agentDetector.getExecutableOverride({
          agentId: profile.agentId,
          runtime: profile.runtime,
        })
        return override.ok ? (override.data ?? undefined) : undefined
      },
    }),
  )
  if (!claudeAccountAdapter.ok) {
    database.close()
    return claudeAccountAdapter
  }
  const kimiAccountAdapter = registerKimiAccountProfileAdapter(accountProfileAdapters.data, {
    commands,
    createRuntime: runtimeFor,
    resolveExecutable: (profile) => {
      const override = agentDetector.getExecutableOverride({
        agentId: profile.agentId,
        runtime: profile.runtime,
      })
      return override.ok ? (override.data ?? undefined) : undefined
    },
  })
  if (!kimiAccountAdapter.ok) {
    database.close()
    return kimiAccountAdapter
  }
  // TASK-115: the Fake Agent participates in the account profile lifecycle on
  // the same development/test boundary as its agent registration — a profile
  // pinned Run would otherwise fail projection with "no adapter registered".
  if (options.includeDevelopmentAgents === true) {
    const fakeAccountAdapter = accountProfileAdapters.data.register(
      createFakeAccountProfileAdapter(),
    )
    if (!fakeAccountAdapter.ok) {
      database.close()
      return fakeAccountAdapter
    }
  }
  // TASK-106 (§18/§18.0): profile health — Run-outcome projection plus the
  // lazy-degrade/sweep recovery of expired `limited` rows. Created before
  // the Manager so its reads (list/get) get the lazy degrade; the projection
  // subscriptions start below, and one startup sweep runs with app boot.
  const accountProfileStatus = createAccountProfileStatusService({
    profiles: repositories.accountProfiles,
    runs: repositories.agentRuns,
    events,
    accountEvents: repositories.accountEvents,
  })
  const accountProfileManager = createAccountProfileManager({
    profiles: repositories.accountProfiles,
    runs: repositories.agentRuns,
    registry: registeredAgents.data,
    paths,
    config,
    events,
    adapters: accountProfileAdapters.data,
    status: accountProfileStatus,
    accountEvents: repositories.accountEvents,
    createRuntime: runtimeFor,
    commands,
  })
  // TASK-110 (§6.1/§14/§15): execution profiles — CRUD + default + the
  // Run-start resolve the AgentManager consumes below.
  const executionProfileManager = createExecutionProfileManager({
    profiles: repositories.executionProfiles,
    accountProfiles: repositories.accountProfiles,
    registry: registeredAgents.data,
    config,
  })
  // TASK-111 (§28/§53.1): workflow profile alias bindings + the §54/§55
  // runtime resolution the workflow engines consume below.
  const profileAliasManager = createProfileAliasManager({
    aliases: repositories.profileAliases,
    accountProfiles: repositories.accountProfiles,
    executionProfiles: repositories.executionProfiles,
    reservedEnvKeys: () => accountProfileManager.reservedEnvKeys(),
  })
  // TASK-134 (Milestone 26 §6): explainable run defaults for the quick-start
  // input and the workflow launcher (implementer / reviewers).
  const defaultSelectionService = createDefaultSelectionService({
    registry: registeredAgents.data,
    health: agentHealth,
    runs: repositories.agentRuns,
    accounts: accountProfileManager,
    config,
    workspaces: repositories.workspaces,
  })
  // TASK-102 (§24): the interactive login sessions — spawned through the
  // ProcessManager with adapter-built argv/env, never a shell string.
  const accountLoginService = createAccountLoginService({
    profiles: repositories.accountProfiles,
    adapters: accountProfileAdapters.data,
    processes: processManager,
    events,
    accountEvents: repositories.accountEvents,
    createRuntime: runtimeFor,
    commands,
    // node-pty cannot resolve npm shims from PATH — resolve the login
    // command through the same detector the Agent Run path uses (5-min TTL
    // cache); any failure falls back to the adapter's bare command.
    detectExecutable: async (agentId, runtime) => {
      const detected = await agentDetector.detect({ agentId, runtime })
      return detected.ok && detected.data.installed && detected.data.executable !== undefined
        ? detected.data.executable
        : undefined
    },
  })
  const doctor = createDoctorService({
    paths,
    database,
    commands,
    wsl,
    registry: registeredAgents.data,
    detector: agentDetector,
    workspaces: repositories.workspaces,
    worktrees: repositories.worktrees,
    runs: repositories.agentRuns,
    processes: processManager,
    git: gitManager,
    resolveRuntime: (workspace) => runtimeFor(workspace.runtime),
  })
  const adapterOptions = {
    processes: processManager,
    detector: agentDetector,
    resolveRuntime: runtimeFor,
  }
  const runLogs = createRunLogStore({ paths })
  const permissionManager = createPermissionManager({
    permissions: repositories.permissions,
    runs: repositories.agentRuns,
    registry: registeredAgents.data,
    events,
  })
  const reviewCollector = createReviewCollector({
    reviews: repositories.reviews,
    runs: repositories.agentRuns,
    criteria: repositories.criteria,
  })
  // P0-2: host-side pid probe/identity/terminate, shared by AgentManager
  // (identity capture at launch) and Reconciliation (survivor verification).
  const hostProcesses = createHostProcessControl({
    commands,
    hostPlatform: options.hostPlatform,
  })
  // TASK-123 (§6.2 / ADR-0013): the structured-output observation recorder.
  // It must exist BEFORE the AgentManager (the manager attaches parsers and
  // feeds it raw output chunks), while its silence-baseline target — the
  // watchdog — can only be created AFTER the manager (it stops runs through
  // failAndStop). Late-bind the watchdog through this holder; observations
  // can only arrive once a run launches, long after the holder is set below.
  const observationWatchdog: { current?: Pick<RunWatchdogService, 'noteActivity'> } = {}
  // TASK-124 (§7): usage observations accumulate into agent_run_usage and
  // broadcast usage.updated — display-only, never a rate-limit input (ADR-0010).
  const usageTracker = createUsageTracker({ usage: repositories.usage, events })
  const observationRecorder = createObservationRecorder({
    runLogs,
    agentEvents: repositories.agentEvents,
    runs: repositories.agentRuns,
    events,
    watchdog: { noteActivity: (runId) => observationWatchdog.current?.noteActivity(runId) },
    onUsage: (runId, usage, source) => usageTracker.record(runId, usage, source),
  })
  const nativeSlots = new Map<string, NativeSession>()
  let onSlotReleased!: () => void
  const agentManager = createAgentManager({
    nativeSlots,
    onQueueReady: (advance) => {
      onSlotReleased = advance
    },
    registry: registeredAgents.data,
    adapters: [
      createCodexAdapter(adapterOptions),
      createClaudeAdapter(adapterOptions),
      createKimiAdapter(adapterOptions),
      ...(options.includeDevelopmentAgents === true
        ? [
            createFakeAgentAdapter({
              ...adapterOptions,
              scriptPath:
                options.fakeAgentScriptPath ?? resolve(process.cwd(), 'tools/fake-agent.js'),
            }),
          ]
        : []),
    ],
    runs: repositories.agentRuns,
    agentEvents: repositories.agentEvents,
    accountEvents: repositories.accountEvents,
    handoffs: repositories.handoffs,
    reviewCollector,
    workspaces: repositories.workspaces,
    tasks: repositories.tasks,
    worktrees: repositories.worktrees,
    events,
    paths,
    runLogs,
    // TASK-130 (§9.2): degraded handoffs open a handoff_degraded decision —
    // the collector needs the run row for the decision's workspaceId.
    handoffCollector: createHandoffCollector({
      handoffs: repositories.handoffs,
      paths,
      decisions: decisionService,
      runs: repositories.agentRuns,
    }),
    // TASK-130 (§9.2): rate-limited terminal runs open a rate_limit decision
    // (the TASK-108 Alert stays); terminal settles cancel the run's decisions.
    decisions: decisionService,
    permissions: permissionManager,
    hostProcesses,
    processes: processManager,
    artifacts: repositories.artifacts,
    criteria: repositories.criteria,
    credentials,
    accountProfiles: accountProfileManager,
    executionProfiles: executionProfileManager,
    // TASK-105 (§17): post-hoc failure classification for Codex / Claude runs;
    // the development-only Fake Agent shares the base text patterns (TASK-115).
    failureClassifiers: [
      createCodexFailureClassifier(),
      createClaudeFailureClassifier(),
      ...(options.includeDevelopmentAgents === true
        ? [createTextFailureClassifier(FAKE_AGENT.id)]
        : []),
    ],
    resolveRuntime: runtimeFor,
    resolveConcurrency: (workspaceId) => {
      const resolved = config.resolve({ workspaceId })
      return resolved.ok ? { ok: true, data: resolved.data.config.concurrency } : resolved
    },
    // TASK-122 (§6.1): the structured-stream gate for exec-mode launches.
    resolveObservability: (workspaceId) => {
      const resolved = config.resolve({ workspaceId })
      return resolved.ok ? { ok: true, data: resolved.data.config.observability } : resolved
    },
    // TASK-121 (§5.4): the transient-failure auto-retry budget and the
    // Workflow membership probe (Workflow-owned runs are never auto-retried).
    resolveRetry: (workspaceId) => {
      const resolved = config.resolve({ workspaceId })
      return resolved.ok ? { ok: true, data: resolved.data.config.retry } : resolved
    },
    workflows: repositories.workflowRuns,
    // TASK-123 (§6.2): structured-stream parsing on the process.output path.
    observations: observationRecorder,
  })
  // TASK-119 (Milestone 25 §5): the single periodic task in the Main process —
  // preparing-timeout and idle watchdog over the active runs. All stop actions
  // go through AgentManager.failAndStop; the watchdog never touches processes.
  const runWatchdog = createRunWatchdogService({
    runs: repositories.agentRuns,
    agents: agentManager,
    events,
    resolveConfig: (workspaceId) => {
      const resolved = config.resolve({ workspaceId })
      return resolved.ok ? { ok: true, data: resolved.data.config.watchdog } : resolved
    },
    // TASK-130 (§9.2): idleAction 'ask' opens a stalled_run decision; the
    // watchdog itself executes keep_waiting / stop resolutions.
    decisions: decisionService,
    resolveDecisionTimeoutMs: (workspaceId) => {
      const resolved = config.resolve({ workspaceId })
      if (!resolved.ok) {
        getLogger('runtime').error(
          { workspaceId, error: resolved.error },
          'Failed to resolve decisions.stalledRunTimeoutMs; the stalled-run decision will not expire.',
        )
        return 0
      }
      return resolved.data.config.decisions.stalledRunTimeoutMs
    },
  })
  // TASK-123: the observation recorder created above now gets its watchdog.
  observationWatchdog.current = runWatchdog
  // TASK-128 (ADR-0014 §4): decision expiry rides the watchdog's single timer
  // instead of opening a second one.
  runWatchdog.onTick((now) => {
    const expired = decisionService.expire(now)
    if (!expired.ok) {
      getLogger('runtime').error({ error: expired.error }, 'Decision expiry pass failed.')
    }
  })
  // TASK-130 (§9.2): open_raw reveals the preserved raw handoff's directory
  // through the injected shell adapter (Electron stays out of the Runtime).
  const handoffDegradedActions = createHandoffDegradedActions({
    decisions: decisionService,
    openPath: options.openPath,
  })
  // TASK-106 (§18): project terminal Run outcomes onto account profiles.
  // §18.0 auxiliary sweep at startup; the only other sweep trigger is the
  // account list read path (Settings → Accounts opening). No timers.
  accountProfileStatus.start()
  void accountProfileStatus.sweepExpiredLimited().then((swept) => {
    if (!swept.ok) {
      getLogger('runtime').warn(
        { error: swept.error },
        'Startup sweep of expired limited account profiles failed.',
      )
    }
  })
  const autoCommit = createAutoCommitService({
    commands,
    runs: repositories.agentRuns,
    workspaces: repositories.workspaces,
    worktrees: repositories.worktrees,
    handoffs: repositories.handoffs,
    events,
    resolveRuntime: (workspace) => runtimeFor(workspace.runtime),
  })
  const resumeService = createResumeService({
    runs: repositories.agentRuns,
    workspaces: repositories.workspaces,
    worktrees: repositories.worktrees,
    processes: processManager,
    git: gitManager,
    agentManager,
    resolveRuntime: (workspace) => runtimeFor(workspace.runtime),
  })
  const recoveryCenter = createRecoveryCenterService({
    workspaces: repositories.workspaces,
    worktrees: repositories.worktrees,
    runs: repositories.agentRuns,
    processes: processManager,
    git: gitManager,
    resolveRuntime: (workspace) => runtimeFor(workspace.runtime),
    resolveStalledThresholdMs: (workspaceId) => {
      const resolved = config.resolve({ workspaceId })
      return resolved.ok
        ? { ok: true, data: resolved.data.config.watchdog.stalledThresholdMs }
        : resolved
    },
  })
  // Web panels run after the dispatch workflow has settled. Keep their
  // queued and running members cancellable until the panel writes its
  // outcome. A reviewer may still be preparing a disposable snapshot.
  let closingWeb = false
  const webReviewers = new Set<string>()
  if (options.onServices) {
    for (const event of [
      'agent.completed',
      'agent.failed',
      'agent.cancelled',
      'agent.interrupted',
    ] as const)
      events.subscribe(event, ({ runId }) => {
        webReviewers.delete(runId)
      })
  }
  const reviewerService = createReviewerService({
    registry: registeredAgents.data,
    agents: !options.onServices
      ? agentManager
      : {
          ...agentManager,
          async start(request) {
            if (closingWeb)
              return {
                ok: false,
                error: {
                  code: 'CAPABILITY_NOT_AVAILABLE',
                  message: 'Host is shutting down.',
                  retryable: false,
                },
              }
            const started = await agentManager.start(request)
            if (started.ok) {
              const run = started.data
              if (closingWeb) await agentManager.cancel(run.id)
              else if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status))
                webReviewers.add(run.id)
            }
            return started
          },
        },
    worktreeManager,
    runs: repositories.agentRuns,
    worktrees: repositories.worktrees,
    events,
  })
  // TASK-060: the Review Panel composes ReviewerService (one independent
  // reviewer Run per panel member) + the review persistence; the engine's
  // review-panel nodes execute through it instead of suspending.
  const reviewPanelService = createReviewPanelService({
    registry: registeredAgents.data,
    reviewer: reviewerService,
    agents: agentManager,
    runs: repositories.agentRuns,
    worktrees: repositories.worktrees,
    reviews: repositories.reviews,
    tasks: repositories.tasks,
    workspaces: repositories.workspaces,
    criteria: repositories.criteria,
    handoffs: repositories.handoffs,
    promptTemplates,
    paths,
    events,
    // TASK-061: the Review Aggregator's severity policy comes from the
    // resolved config layers (TASK-080).
    resolvePolicy: (workspaceId) => {
      const resolved = config.resolve({ workspaceId })
      return resolved.ok
        ? {
            ok: true,
            data: { mediumBlockThreshold: resolved.data.config.review.mediumBlockThreshold },
          }
        : resolved
    },
  })
  // TASK-057/059: the engine drives WorkflowRun passes; Dispatch composes
  // WorktreeManager + PromptTemplateService + the engine for Task → One Agent
  // → Handoff.
  const workflowEngine = createWorkflowEngine({
    runs: workflowRunStore,
    events,
    agentManager,
    profileAliases: profileAliasManager,
    executors: {
      'review-panel': createReviewPanelStepExecutor({
        panel: reviewPanelService,
        events,
        handoffs: repositories.handoffs,
      }),
    },
  })
  const dispatchService = createDispatchService({
    runs: workflowRunStore,
    engine: workflowEngine,
    registry: registeredAgents.data,
    tasks: repositories.tasks,
    criteria: repositories.criteria,
    workspaces: repositories.workspaces,
    worktreeManager,
    agents: agentManager,
    handoffs: repositories.handoffs,
    promptTemplates,
    contextBuilder,
    paths,
    events,
  })
  // TASK-062: the Iterate Primitive drives the loop the engine deliberately
  // does not have — one DAG pass per round, safety caps per plan §124.
  const iterationController = createIterationController({
    runs: workflowRunStore,
    engine: workflowEngine,
    registry: registeredAgents.data,
    tasks: repositories.tasks,
    taskManager,
    criteria: repositories.criteria,
    workspaces: repositories.workspaces,
    events,
    promptTemplates,
    handoffs: repositories.handoffs,
    paths,
  })
  // TASK-063: the default full workflow runs on a DEDICATED engine — the
  // generic engine keeps criteria-gate nodes suspended for external
  // resolveStep, while the full workflow needs them auto-evaluated, plus the
  // TASK-058 shell executor for its Build/Test steps.
  // TASK-118: repo-defined shell commands only execute after the user
  // confirms the full command line (workflow.shell_confirmation_required).
  // TASK-129 (ADR-0014): the confirmation is a persisted `shell_confirmation`
  // PendingDecision; resolve/cancel route through the decision channel, and
  // decisions.shellConfirmationTimeoutMs (> 0) makes it expire (reject).
  const shellConfirmation = createShellConfirmationService({
    events,
    decisions: decisionService,
    resolveTimeoutMs: (workspaceId) => {
      const resolved = config.resolve({ workspaceId })
      if (!resolved.ok) {
        getLogger('runtime').error(
          { workspaceId, error: resolved.error },
          'Failed to resolve decisions.shellConfirmationTimeoutMs; the confirmation will not expire.',
        )
        return 0
      }
      return resolved.data.config.decisions.shellConfirmationTimeoutMs
    },
  })
  const roundScores = createRoundScoreReader({
    runs: workflowRunStore,
    panels: reviewPanelService,
    handoffs: repositories.handoffs,
    reviews: repositories.reviews,
  })
  const fullWorkflowEngine = createWorkflowEngine({
    runs: workflowRunStore,
    events,
    agentManager,
    async waitForAgentChanges(runId, worktreeId) {
      await autoCommit.waitForRun(runId)
      const checked = await worktreeManager.validate({ worktreeId })
      return checked.ok && checked.data.state === 'ready'
    },
    profileAliases: profileAliasManager,
    executors: {
      shell: createShellStepExecutor({
        commands,
        artifacts: artifactStore,
        confirmation: shellConfirmation,
      }),
      'review-panel': createReviewPanelStepExecutor({
        panel: reviewPanelService,
        events,
        handoffs: repositories.handoffs,
      }),
      'criteria-gate': createCriteriaGateStepExecutor({
        roundScores,
        reviews: repositories.reviews,
        criteria: repositories.criteria,
      }),
    },
  })
  /** Shell steps execute in the run's worktree under the workspace runtime. */
  const resolveWorkflowStepContext = (input: {
    workspaceId: string
    worktreeId?: string
  }): IpcResult<{ runtime: WorkspaceRuntime; cwd: string } | undefined> => {
    if (input.worktreeId === undefined) return { ok: true, data: undefined }
    const workspace = repositories.workspaces.getById(input.workspaceId)
    if (!workspace.ok) return workspace
    if (workspace.data === null) {
      return {
        ok: false,
        error: {
          code: 'WORKSPACE_NOT_FOUND',
          message: 'The selected workspace no longer exists.',
          retryable: false,
        },
      }
    }
    const runtime = runtimeFor(workspace.data.runtime)
    if (!runtime.ok) return runtime
    const validated = runtime.data.validate()
    if (!validated.ok) return validated
    const worktree = repositories.worktrees.getById(input.worktreeId)
    if (!worktree.ok) return worktree
    if (worktree.data === null) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION_FAILED',
          message: 'The workflow worktree no longer exists.',
          retryable: false,
        },
      }
    }
    return {
      ok: true,
      data: { runtime: runtime.data, cwd: runtime.data.resolveCwd(worktree.data.path) },
    }
  }
  const fullWorkflow = createFullWorkflowService({
    roundScores,
    runs: workflowRunStore,
    tasks: repositories.tasks,
    workspaces: repositories.workspaces,
    criteria: repositories.criteria,
    reviews: repositories.reviews,
    worktrees: repositories.worktrees,
    registry: registeredAgents.data,
    worktreeManager,
    definitions: workflowDefinitions,
    git: gitManager,
    // P2-11: unbound repo-override aliases fail before the worktree side effect.
    profileAliases: profileAliasManager,
    createController: (firstAgentRunId, allowWorktreeEdits) => {
      let firstConsumed = false
      return createIterationController({
        runs: workflowRunStore,
        engine: fullWorkflowEngine,
        allowWorktreeEdits,
        registry: registeredAgents.data,
        tasks: repositories.tasks,
        taskManager,
        criteria: repositories.criteria,
        workspaces: repositories.workspaces,
        events,
        promptTemplates,
        handoffs: repositories.handoffs,
        panels: reviewPanelService,
        paths,
        createAgentRunId: () => {
          if (!firstConsumed) {
            firstConsumed = true
            return firstAgentRunId
          }
          return randomUUID()
        },
        resolveStepContext: resolveWorkflowStepContext,
      })
    },
  })
  // Web shutdown drains these launches before the rest of Runtime is
  // disposed. Share that drain so two stop requests cannot cancel twice.
  let drainingLaunches: Promise<void> | undefined
  const stopLaunches = (): Promise<void> =>
    (drainingLaunches ??= Promise.all([dispatchService.dispose(), fullWorkflow.dispose()]).then(
      () => undefined,
    ))

  // TASK-137 (Milestone 26 §10): the launch dialog's default-state summary —
  // DefaultSelectionService identities + the repo full.* testCommand (trusted only).
  const workflowLaunchDefaults = createWorkflowLaunchDefaultsService({
    workspaces: repositories.workspaces,
    definitions: workflowDefinitions,
    defaults: defaultSelectionService,
  })
  const reconciled = await createReconciliationService({
    runs: repositories.agentRuns,
    agentEvents: repositories.agentEvents,
    workspaces: repositories.workspaces,
    worktrees: repositories.worktrees,
    tasks: repositories.tasks,
    processes: processManager,
    commands,
    // P0-2: the in-process registry is empty at startup; the pid probe is the
    // only way to tell a dead run from one whose Agent survived the restart.
    hostProcesses,
    events,
    runLogs,
    resolveRuntime: (workspace) => runtimeFor(workspace.runtime),
  }).reconcile()
  if (!reconciled.ok) {
    getLogger('runtime').error({ error: reconciled.error }, 'Startup reconciliation failed.')
  } else if (
    reconciled.data.missingWorkspaceIds.length > 0 ||
    reconciled.data.brokenWorktrees.length > 0 ||
    reconciled.data.interruptedRunIds.length > 0 ||
    reconciled.data.terminatedSurvivorRunIds.length > 0 ||
    reconciled.data.survivingRunIds.length > 0
  ) {
    getLogger('runtime').warn(reconciled.data, 'Startup reconciliation repaired stale state.')
  }
  // TASK-128 (ADR-0014 §5): after a restart the in-memory shell-step promises
  // are gone, so open shell confirmations can never be approved again —
  // expire them; the persisted system-resolution row is the audit record.
  const decisionsReconciled = decisionService.reconcileOnStartup()
  if (!decisionsReconciled.ok) {
    getLogger('runtime').error(
      { error: decisionsReconciled.error },
      'Decision startup reconciliation failed.',
    )
  }

  // TASK-135 (Milestone 26 §9): the thread-first quick-start entry — Main
  // side of teskra:task:send-message (Task from first line + first Run with
  // the TASK-134 defaults and a pre-built worktree). TASK-136 adds the
  // message-directive branches: @mention → ReviewerService, /workflow full →
  // FullWorkflowService, /account → ProfileAliasManager (ADR-0011). TASK-139
  // adds the continuation gate: the task's Runs (read-only) and worktree
  // states decide CONFLICT / user-message Continuation / fresh round.
  const sendTaskMessageService = createSendTaskMessageService({
    tasks: taskManager,
    defaults: defaultSelectionService,
    worktreeManager,
    agents: agentManager,
    reviewer: reviewerService,
    fullWorkflow,
    profileAliases: profileAliasManager,
    accountProfiles: repositories.accountProfiles,
    runs: repositories.agentRuns,
    worktrees: repositories.worktrees,
  })

  // TASK-130 (§9.2): progress blocker/question events open agent_blocker
  // decisions; a stop resolution cancels the run through the AgentManager.
  // TASK-139 (§9.3): a question resolved with a note re-enters the
  // send-message flow as the thread's next message — hence the bridge is
  // composed AFTER the send-message service it calls back into.
  const agentBlockerDecisions = createAgentBlockerDecisionBridge({
    decisions: decisionService,
    runs: repositories.agentRuns,
    agents: agentManager,
    answer: (input) =>
      sendTaskMessageService.sendMessage({
        workspaceId: input.workspaceId,
        taskId: input.taskId,
        text: input.text,
      }),
  })
  // TASK-126 (Milestone 25 §8.2 / ADR-0012): follows each running run's
  // append-only progress file (1s polling), persists valid lines as
  // agent.progress events and refreshes the watchdog's silence baseline.
  const progressFollower = createProgressFollower({
    paths,
    runLogs,
    agentEvents: repositories.agentEvents,
    events,
    watchdog: runWatchdog,
    onBlocker: (runId, event) => agentBlockerDecisions.report(runId, event),
  })

  // TASK-138 (Milestone 26 §8): the read-only Task thread projection behind
  // teskra:task:thread — batch reads only, no writes.
  const threadProjection = createThreadProjection({
    runs: repositories.agentRuns,
    workflowRuns: repositories.workflowRuns,
    handoffs: repositories.handoffs,
    agentEvents: repositories.agentEvents,
    decisions: repositories.decisions,
    paths,
  })

  let disposed = false
  const runtime: TeskraRuntime = {
    events,
    task: {
      create: (request) => taskManager.create(request),
      update: (request) => taskManager.update(request),
      archive: (request) => taskManager.archive(request),
      delete: ({ id }) => taskManager.delete(id),
      get: ({ id }) => taskManager.get(id),
      list: (request) => taskManager.list(request),
      sendMessage: (request) => sendTaskMessageService.sendMessage(request),
      thread: (request) => threadProjection.getThread(request),
    },
    criteria: {
      listSets: (request) => criteriaManager.listSets(request),
      getSet: (request) => criteriaManager.getSet(request),
      createSet: (request) => criteriaManager.createSet(request),
      addCriterion: (request) => criteriaManager.addCriterion(request),
      updateCriterion: (request) => criteriaManager.updateCriterion(request),
      removeCriterion: (request) => criteriaManager.removeCriterion(request),
      confirmSet: (request) => criteriaManager.confirmSet(request),
      supersedeSet: (request) => criteriaManager.supersedeSet(request),
      bindRun: (request) => criteriaManager.bindRun(request),
    },
    artifact: {
      record: (request) => artifactStore.record(request),
      list: (request) => artifactStore.list(request),
      get: (request) => artifactStore.get(request),
      scanRun: (request) => artifactStore.scanRun(request),
    },
    handoff: {
      get: ({ runId }) => repositories.handoffs.getByRunId(runId),
    },
    memory: {
      list: (request) => memoryManager.list(request),
      get: (request) => memoryManager.get(request),
      create: (request) => memoryManager.create(request),
      update: (request) => memoryManager.update(request),
      delete: (request) => memoryManager.delete(request),
    },
    context: {
      preview: (request) => contextBuilder.buildContext(request),
    },
    permission: {
      listRules: (request) => permissionManager.listRules(request),
      createRule: (request) => permissionManager.createRule(request),
      updateRule: (request) => permissionManager.updateRule(request),
      deleteRule: (request) => permissionManager.deleteRule(request),
      listAudit: (request) => permissionManager.listAudit(request),
      resolveProfile: (request) => permissionManager.resolveProfile(request),
      resolveDecision: (request) => permissionManager.recordDecision(request),
    },
    review: {
      listFindings: (request) => {
        if (request.runId !== undefined) {
          return repositories.reviews.listFindingsByRun(request.runId)
        }
        if (request.taskId !== undefined) {
          return repositories.reviews.listFindingsByTask(request.taskId)
        }
        return {
          ok: false,
          error: {
            code: 'VALIDATION_FAILED',
            message: 'Exactly one of runId / taskId is required.',
            retryable: false,
          },
        }
      },
      listCriterionScores: (request) => {
        if (request.runId !== undefined) {
          return repositories.reviews.listScoresByRun(request.runId)
        }
        if (request.taskId !== undefined) {
          return repositories.reviews.listScoresByTask(request.taskId)
        }
        return {
          ok: false,
          error: {
            code: 'VALIDATION_FAILED',
            message: 'Exactly one of runId / taskId is required.',
            retryable: false,
          },
        }
      },
      startPanel: (request) => reviewPanelService.startPanel(request),
      getPanel: ({ panelId }) => reviewPanelService.getPanel(panelId),
      listPanels: ({ taskId }) => reviewPanelService.listPanels(taskId),
    },
    prompts: {
      list: (request = {}) => {
        const repoRoot = trustedRepoRootFor(request.workspaceId)
        return repoRoot.ok ? promptTemplates.listTemplates(repoRoot.data) : repoRoot
      },
      render: (request) => {
        const repoRoot = trustedRepoRootFor(request.workspaceId)
        return repoRoot.ok
          ? promptTemplates.render({ name: request.name, context: request.context }, repoRoot.data)
          : repoRoot
      },
    },
    workflow: {
      listDefinitions: (request) => {
        const repoRoot = trustedRepoRootFor(request.workspaceId)
        if (!repoRoot.ok) return repoRoot
        // TASK-118: a restricted workspace exposes no repo-local definitions.
        if (repoRoot.data === undefined) return { ok: true, data: [] }
        return workflowDefinitions.list(repoRoot.data)
      },
      loadDefinition: (request) => {
        const repoRoot = trustedRepoRootFor(request.workspaceId)
        if (!repoRoot.ok) return repoRoot
        if (repoRoot.data === undefined) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION_FAILED' as const,
              message:
                'The workspace is restricted; repo-local workflow definitions are not loaded.',
              retryable: false as const,
            },
          }
        }
        return workflowDefinitions.load(repoRoot.data, request.definitionId)
      },
      listRuns: (request = {}) => workflowRunStore.listRuns(request),
      getRun: ({ runId }) => workflowRunStore.getRun(runId),
      // P0-4: begin() returns as soon as the pass is running — start() would
      // park on suspended steps (checkpoint / criteria-gate / review-panel)
      // and keep the ipcRenderer.invoke pending forever. Pass progress flows
      // through workflow.run_updated / workflow.step_updated events.
      startRun: (request) =>
        Promise.resolve(
          workflowEngine.begin(request.runId, {
            workspaceId: request.workspaceId,
            ...(request.worktreeId === undefined ? {} : { worktreeId: request.worktreeId }),
          }),
        ),
      cancelRun: ({ runId }) =>
        (fullWorkflowEngine.hasActivePass(runId) ? fullWorkflowEngine : workflowEngine).cancel(
          runId,
        ),
      completeRun: ({ runId }) => workflowEngine.complete(runId),
      resolveStep: ({ stepId, outcome, result }) =>
        workflowEngine.resolveStep(stepId, {
          ...(outcome === undefined ? {} : { outcome }),
          ...(result === undefined ? {} : { result }),
        }),
      // TASK-129 (ADR-0014): both channels are compat aliases over the
      // decision channel — resolve() CAS-resolves the persisted decision and
      // listPending() reads the open shell_confirmation rows. The service
      // details carry workspaceId, which the strict response schema forbids.
      confirmShellStep: ({ stepId, approved }) => shellConfirmation.resolve(stepId, approved),
      listPendingShellConfirmations: () => ({
        ok: true,
        data: shellConfirmation.listPending().map(({ runId, stepId, nodeId, command, cwd }) => ({
          runId,
          stepId,
          nodeId,
          command,
          cwd,
        })),
      }),
      dispatch: (request) => dispatchService.dispatch(request),
      iterate: (request) => iterationController.iterate(request),
      startFullWorkflow: (request) => fullWorkflow.start(request),
      runSummary: (request) => fullWorkflow.summary(request),
      fullLaunchDefaults: (request) => workflowLaunchDefaults.resolve(request.workspaceId),
    },
    recovery: {
      list: (request) => recoveryCenter.list(request),
    },
    decision: {
      list: (request = {}) => decisionService.list(request),
      // decidedBy is pinned to 'user' — timeout / system closures originate
      // in Main (watchdog tick, startup reconciliation), never from IPC.
      resolve: (request) =>
        decisionService.resolve(request.id, request.optionId, 'user', request.note),
    },
    // TASK-124: usage queries go straight to the Repository — there is no
    // Manager in between, so no SQL leaves the Repository layer.
    usage: {
      summary: (request) => repositories.usage.summarize(request),
      getByRun: ({ runId }) => repositories.usage.getByRun(runId),
    },
    git: {
      status: ({ workspaceId }) => gitManager.status(workspaceId),
      branch: ({ workspaceId }) => gitManager.branch(workspaceId),
      init: ({ workspaceId }) => gitManager.init(workspaceId),
      diff: (request) => gitManager.diff(request),
      log: (request) => gitManager.log(request),
      commit: (request) => gitManager.commit(request),
      changes: ({ workspaceId }) => diffService.get(workspaceId),
      filePatch: ({ workspaceId, path }) => diffService.getFilePatch(workspaceId, path),
      openFile: (request) => gitManager.openFile(request),
    },
    worktree: {
      create: (request) => worktreeManager.create(request),
      list: (request) => worktreeManager.list(request),
      validate: (request) => worktreeManager.validate(request),
      preflight: (request) => mergePreflight.check(request),
      merge: (request, pin) => mergeService.merge(request, pin),
      discard: (request) => worktreeManager.discard(request),
      archive: (request) => worktreeManager.archive(request),
      cleanup: (request) => worktreeManager.cleanup(request),
    },
    maintenance: {
      planRetention: (request = {}) => retentionService.plan(request),
      runRetention: (request = {}) => retentionService.run(request),
      cancelRetention: () => retentionService.cancel(),
    },
    agent: {
      listDefinitions: () => ({ ok: true, data: registeredAgents.data.list() }),
      detect: (request) => agentDetector.detect(request),
      listDetections: (request) => agentDetector.list(request),
      checkHealth: (request) => agentHealth.check(request),
      listHealth: (request) => agentHealth.list(request),
      getExecutableOverride: (request) => agentDetector.getExecutableOverride(request),
      setExecutableOverride: (request) => agentDetector.setExecutableOverride(request),
      start: (request) => agentManager.start(request),
      startReview: (request) => reviewerService.startReview(request),
      resume: (request) => resumeService.resume(request),
      continueWithProfile: (request) => agentManager.continueWithProfile(request),
      send: (request) => agentManager.send(request),
      resize: (request) => agentManager.resize(request),
      cancel: ({ runId }) => agentManager.cancel(runId),
      get: ({ runId }) => agentManager.get(runId),
      list: (request = {}) => agentManager.list(request),
      getOutput: ({ runId, tailBytes }) =>
        agentManager.getOutput(runId, tailBytes === undefined ? undefined : { tailBytes }),
      listProgress: (request) => progressFollower.list(request),
      listObservations: (request) => observationRecorder.list(request),
      resolveDefaults: (request) => defaultSelectionService.resolveDefaults(request),
    },
    account: {
      list: (request = {}) => accountProfileManager.list(request),
      // §4.2: adapter-backed agents — the wizard / external-import "new
      // account" entry points filter to these; profile listing is unaffected.
      // usageUrl is the vendor's static usage page (no live quota API exists).
      listAdapterAgents: () =>
        Promise.resolve({
          ok: true as const,
          data: accountProfileAdapters.data.list().map((adapter) => ({
            agentId: adapter.agentId,
            ...(adapter.usageUrl === undefined ? {} : { usageUrl: adapter.usageUrl }),
          })),
        }),
      // ADR-0010 history aggregated from agent_runs failure classifications —
      // Teskra's own data, not a provider quota query.
      listRateLimitStats: () => accountProfileManager.listRateLimitStats(),
      get: ({ id }) => accountProfileManager.get(id),
      create: (request) => accountProfileManager.create(request),
      update: ({ id, patch }) => accountProfileManager.update(id, patch),
      remove: ({ id, deleteHome }) =>
        accountProfileManager.remove(id, deleteHome === undefined ? {} : { deleteHome }),
      disable: ({ id }) => accountProfileManager.remove(id),
      enable: ({ id }) => accountProfileManager.enable(id),
      detect: ({ id }) => accountLoginService.detectProfileStatus(id),
      setDefault: ({ agentId, profileId }) => accountProfileManager.setDefault(agentId, profileId),
      getDefault: ({ agentId }) => accountProfileManager.getDefault(agentId),
      startLogin: (request) => accountLoginService.start(request),
      writeLogin: ({ sessionId, data }) =>
        Promise.resolve(accountLoginService.write(sessionId, data)),
      resizeLogin: ({ sessionId, cols, rows }) =>
        Promise.resolve(accountLoginService.resize(sessionId, cols, rows)),
      cancelLogin: ({ sessionId }) => accountLoginService.cancel(sessionId),
      // TASK-111 (§28): alias list/bind/unbind; bind validation (profileId in
      // the kind's table + agentId match) lives in ProfileAliasManager.
      listAliases: (request = {}) => Promise.resolve(profileAliasManager.list(request)),
      bindAlias: (request) => Promise.resolve(profileAliasManager.bind(request)),
      unbindAlias: (request) => Promise.resolve(profileAliasManager.unbind(request)),
    },
    executionProfile: {
      list: (request = {}) => executionProfileManager.list(request),
      get: ({ id }) => executionProfileManager.get(id),
      create: (request) => executionProfileManager.create(request),
      update: ({ id, patch }) => executionProfileManager.update(id, patch),
      remove: ({ id }) => executionProfileManager.remove(id),
      setDefault: ({ agentId, profileId }) =>
        executionProfileManager.setDefault(agentId, profileId),
      getDefault: ({ agentId }) => executionProfileManager.getDefault(agentId),
    },
    workspace: {
      create: (request) => workspaceManager.create(request),
      open: (request) => workspaceManager.open(request),
      remove: ({ id }) => workspaceManager.remove(id),
      listRecent: (request = {}) => workspaceManager.listRecent(request.limit),
      validate: (request) => workspaceManager.validate(request),
      updateTrust: ({ id, trustLevel }) => workspaceManager.setTrustLevel(id, trustLevel),
      selectDirectory: async () => {
        if (options.selectDirectory === undefined) {
          return {
            ok: false,
            error: {
              code: 'CAPABILITY_NOT_AVAILABLE',
              message: 'The folder picker is unavailable in this environment.',
              retryable: false,
            },
          }
        }
        try {
          return { ok: true, data: await options.selectDirectory() }
        } catch (cause) {
          getLogger('app').error({ cause }, 'Failed to open the workspace folder picker.')
          return {
            ok: false,
            error: {
              code: 'UNKNOWN',
              message: 'The folder picker could not be opened.',
              retryable: true,
            },
          }
        }
      },
    },
    terminal: {
      create: (request) => terminalManager.create(request),
      write: ({ terminalId, data }) => terminalManager.write(terminalId, data),
      resize: ({ terminalId, cols, rows }) => terminalManager.resize(terminalId, cols, rows),
      close: ({ terminalId }) => terminalManager.close(terminalId),
      get: ({ terminalId }) => ({ ok: true, data: terminalManager.get(terminalId) ?? null }),
      list: (request = {}) => ({ ok: true, data: terminalManager.list(request.workspaceId) }),
    },
    system: {
      info: () => ({
        ok: true,
        data: {
          appVersion: options.appVersion ?? APP_VERSION,
          runtimeVersion: options.runtimeVersion ?? process.versions.node,
        },
      }),
      paths: () => {
        const logs = paths.logs()
        if (!logs.ok) {
          return logs
        }
        return {
          ok: true,
          data: {
            dataDirectory: paths.home(),
            logDirectory: logs.data,
            databaseFile: database.filePath,
          },
        }
      },
      health: async () => {
        const issues: PublicAppError[] = []
        const environment = await wsl.inspect()
        if (!environment.ok) {
          issues.push(environment.error)
        }
        const health: SystemHealth = {
          databaseAvailable: database.connection.open,
          wslAvailable: environment.ok,
          issues,
        }
        return { ok: true, data: health }
      },
      inspectWsl: () => wsl.inspect(),
      listWslDistributions: () => wsl.listDistributions(),
      getDefaultWslDistribution: () => wsl.getDefaultDistribution(),
      setDefaultWslDistribution: (name) => wsl.setDefaultDistribution(name),
      doctor: (request) => doctor.run(request),
    },
    credential: {
      status: () => ({ ok: true, data: { available: credentials.isAvailable() } }),
      set: ({ key, value }) => credentials.set(key, value),
      delete: ({ key }) => credentials.delete(key),
      list: () => credentials.list(),
    },
    settings: {
      resolveConfig: (request = {}) => config.resolve(request),
      updateConfig: (request) => {
        if (request.layer === 'global') {
          return config.updateGlobal(request.patch)
        }
        if (request.workspaceId === undefined) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION_FAILED',
              message: 'A workspace is required for workspace settings.',
              retryable: false,
            },
          }
        }
        return config.updateWorkspace(request.workspaceId, request.patch)
      },
      openDirectory: async ({ kind }) => {
        if (options.openPath === undefined) {
          return {
            ok: false,
            error: {
              code: 'CAPABILITY_NOT_AVAILABLE',
              message: 'Opening folders is unavailable in this environment.',
              retryable: false,
            },
          }
        }
        const directory = kind === 'logs' ? paths.logs() : { ok: true as const, data: paths.home() }
        if (!directory.ok) return directory
        try {
          const failure = await options.openPath(directory.data)
          if (failure.length > 0) {
            return {
              ok: false,
              error: {
                code: 'UNKNOWN',
                message: 'The folder could not be opened.',
                retryable: true,
              },
            }
          }
          return { ok: true, data: undefined }
        } catch (cause) {
          getLogger('app').error({ cause, path: directory.data }, 'Failed to open Settings folder.')
          return {
            ok: false,
            error: {
              code: 'UNKNOWN',
              message: 'The folder could not be opened.',
              retryable: true,
            },
          }
        }
      },
    },
    async dispose() {
      if (disposed) {
        return { ok: true, data: undefined }
      }
      disposed = true
      // P2-1/P2-2: stop the workflow/maintenance layer first, awaiting every
      // cancel, so no in-flight loop, dispatch, or GC keeps writing to the
      // database after it closes below.
      await retentionService.dispose()
      await workflowEngine.dispose()
      await fullWorkflowEngine.dispose()
      await stopLaunches()
      await iterationController.dispose()
      // TASK-118: reject any shell confirmation still parked after the engine
      // cancels above, so its execute() promise can settle.
      shellConfirmation.dispose()
      permissionManager.dispose()
      // P0-2: stop every child process before the EventBus is cleared and the
      // database closes — Agent runs first (their exit path settles terminal
      // status and collects handoffs), then terminals, then the backstop for
      // anything still registered with the ProcessManager.
      // TASK-119: stop the watchdog's periodic timer first so no tick can
      // issue a failAndStop against runs that are being shut down below.
      runWatchdog.dispose()
      await agentManager.dispose()
      // TASK-126: agentManager.dispose() settled every run (terminal events
      // already triggered the followers' final drains); stop the poll timer
      // before the shared RunLogStore releases its handles.
      progressFollower.dispose()
      // TASK-130: detach the decision source bridges before the service clears.
      agentBlockerDecisions.dispose()
      handoffDegradedActions.dispose()
      // TASK-123: detach the observation parser's terminal-event subscriptions.
      observationRecorder.dispose()
      // Belt and braces: compose owns the shared RunLogStore — make sure its
      // throttled writes are fsynced and handles released even if the Agent
      // manager's own shutdown path bailed out early.
      runLogs.disposeAll()
      await reviewerService.dispose()
      reviewPanelService.dispose()
      await terminalManager.dispose()
      // TASK-102: stop interactive login sessions too (P0-2) — no orphans.
      await accountLoginService.dispose()
      autoCommit.dispose()
      const processes = await processManager.disposeAll()
      if (processes.ok && processes.data.failed.length > 0) {
        getLogger('runtime').error(
          { failed: processes.data.failed },
          'Some processes did not stop cleanly during shutdown.',
        )
      }
      // TASK-106: detach the profile-status projection before the bus clears
      // so no late agent.* event writes to a closing database.
      accountProfileStatus.dispose()
      // TASK-128: detach the decision handlers before the bus clears (the
      // watchdog timer is already stopped above, so no expiry can fire).
      decisionService.dispose()
      events.clear()
      return database.close()
    },
  }

  options.onServices?.({
    db: database.connection,
    repositories,
    runtimeFor,
    processManager,
    registry: registeredAgents.data,
    agentDetector,
    accountProfileManager,
    profileAdapters: accountProfileAdapters.data,
    commands,
    decisionService,
    hostProcesses,
    events,
    config,
    nativeSlots,
    onSlotReleased,
    credentialAvailable: credentials.isAvailable(),
    autoCommit,
    async stopWebExecutions() {
      closingWeb = true
      await Promise.allSettled([
        stopLaunches(),
        ...[...webReviewers].map((id) => agentManager.cancel(id)),
      ])
    },
  })
  return { ok: true, data: runtime }
}
