import { WEB_PROTOCOL_VERSION } from '@teskra/contracts/web-protocol'
import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { once } from 'node:events'
import { webRequests, type WebApi, type WebRole, type WebSnapshot } from '@teskra/contracts'
import { composeTeskraRuntime, type RuntimeServices } from '@teskra/runtime/runtime/compose'
import { hostWorkspaceRef } from '@teskra/runtime/workspace/runtime'
import { createTeskraPaths } from '@teskra/runtime/paths'
import { isRuntimeCompatible } from '@teskra/runtime/agents/accounts/account-profile-runtime-resolver'
import { createNativeController, publicSession } from '../native/controller'
import { discoverAgents, type AgentTarget } from '../native/resources'
import type { openNativeProvider, probeNativeProvider } from '../native/providers'
import { createMailbox } from '../native/mailbox'
import { createWebProjects, projectTrees } from './projects'
import { createDirectoryPicker } from './directory-picker'
import { containsSecretValue } from '@teskra/runtime/redact'
import { createWebJobs, createConfirmedTask } from './jobs'
import { createSessionDelivery } from './session-delivery'
import { createWebOperations, pendingApprovals } from './operations'
import { createWebProfiles } from './profiles'
import { createWebReview } from './review'
import { createWebTerminals } from './terminal'
import { createWebHttp } from './http'
import { failure, requireWeb, unwrap, WebFault } from './common'

interface HostOptions {
  origin: string
  bind?: string
  tls?: { key: Buffer; cert: Buffer }
  assets: string
  workspaces: string[]
  projectRoots?: string[]
  trust: boolean
  home?: string
  agentPaths?: Readonly<Record<string, string>>
  // Only in-process test runners may inject providers. Never accepted by the CLI/HTTP.
  testProvider?: {
    agent: AgentTarget
    open: typeof openNativeProvider
    probe?: typeof probeNativeProvider
  }
}

export async function startWebHost(options: HostOptions) {
  requireWeb(process.versions.node.startsWith('22.'), 'Web 宿主需要 Node 22。')
  const url = new URL(options.origin)
  requireWeb(url.origin === options.origin, '无效的服务地址。')
  const bind = options.bind ?? '127.0.0.1'
  const hostAgentPaths = new Map(Object.entries(options.agentPaths ?? {}))
  for (const path of hostAgentPaths.values())
    requireWeb(isAbsolute(path) && !/[\r\n\0]/u.test(path), '请使用 CLI 的绝对路径。')
  requireWeb(url.protocol === 'https:' || bind === '127.0.0.1', '远程访问需要 HTTPS。')
  const paths = createTeskraPaths(options.home ? { TESKRA_HOME: options.home } : process.env)
  let services!: RuntimeServices
  const composed = await composeTeskraRuntime({
    paths,
    hostAgentPaths,
    initializeLogs: !options.testProvider,
    includeDevelopmentAgents: !!options.testProvider,
    onServices: (s) => {
      services = s
    },
  })
  if (!composed.ok) throw new WebFault(composed.error.message)
  const runtime = composed.data
  const tasks = new Set<Promise<unknown>>()
  const requests = new Set<Promise<unknown>>()
  let jobs: ReturnType<typeof createWebJobs> | undefined
  let mailbox: ReturnType<typeof createMailbox> | undefined
  let http: ReturnType<typeof createWebHttp> | undefined
  let controller: ReturnType<typeof createNativeController> | undefined
  let terminals: ReturnType<typeof createWebTerminals> | undefined
  const localManagement =
    url.protocol === 'http:' && url.hostname === '127.0.0.1' && bind === '127.0.0.1'
  let picker: ReturnType<typeof createDirectoryPicker> | undefined
  let closed = false
  let shutdown: Promise<void> | undefined
  function close() {
    return (shutdown ??= drain())
  }
  async function drain() {
    closed = true
    picker?.dispose()
    jobs?.stop()
    mailbox?.stop()
    // Stop admission before yielding. Server.close only drains sockets; a
    // disconnected request may still be finishing a worktree or decision.
    await Promise.allSettled([controller?.dispose(), http?.close(), services.stopWebExecutions()])
    await Promise.allSettled(requests)
    await terminals?.dispose()
    await Promise.allSettled(tasks)
    await runtime.dispose()
  }
  try {
    for (const id of hostAgentPaths.keys()) {
      requireWeb(
        services.registry.has(id),
        '未知的 --agent-path 工具标识。可用标识为 ' +
          services.registry
            .list()
            .map((a) => a.id)
            .join('、') +
          '。',
      )
    }
    const projects = await createWebProjects(runtime, services, {
      ...options,
      paths,
      localManagement,
    })
    if (localManagement) picker = createDirectoryPicker(services)
    const { roots } = projects
    const ref = hostWorkspaceRef()
    const local = unwrap(services.runtimeFor(ref))
    async function scan(refresh = false): ReturnType<typeof discoverAgents> {
      if (!options.testProvider)
        return discoverAgents(services, roots[0] ?? { runtime: ref }, refresh)
      const { agent } = options.testProvider
      return {
        targets: [agent],
        checks: [
          {
            agentType: agent.agentType,
            name: agent.name,
            status: 'ready',
            native: true,
            headless: true,
          },
        ],
      }
    }
    let catalog = await scan()
    let toolRevision = 0
    let scanning: Promise<void> | undefined
    const wake = () => http?.wake()
    const sessions = (controller = createNativeController(
      services,
      runtime,
      roots,
      () => catalog.targets,
      wake,
      options.testProvider?.open,
      options.testProvider
        ? (options.testProvider.probe ?? (() => Promise.resolve({ login: 'unknown', models: [] })))
        : undefined,
      projects.valid,
    ))
    const trees = projectTrees(services, sessions)
    const tty = (terminals = createWebTerminals(services, sessions))
    const review = createWebReview(runtime, services)
    const operations = createWebOperations(runtime, sessions.workspace)
    const profiles = createWebProfiles(
      services,
      runtime,
      () => roots[0]?.runtime ?? ref,
      sessions.list,
      sessions.busy,
      () => {
        toolRevision++
        wake()
      },
    )
    const merging = new Set<string>()
    const delivery = createSessionDelivery(runtime, services, sessions, review, wake, merging)
    const inbox = (mailbox = createMailbox(services.db, runtime, services.autoCommit))
    function gitWorkspace(id: string) {
      const root = sessions.workspace(id)
      requireWeb(root.gitRoot, '任务、团队和交接需要 Git 仓库。')
      return root
    }
    function headless(id: string) {
      return (
        !!services.registry.get(id)?.capabilities.headless &&
        catalog.checks.some((a) => a.agentType === id && a.headless)
      )
    }
    const work = (jobs = createWebJobs(
      runtime,
      services,
      review,
      roots,
      gitWorkspace,
      headless,
      tasks,
      () => http?.wakeJobs(),
      merging,
    ))
    function busy(id: string) {
      return (
        sessions.busy(id) || work.busy(id) || inbox.list(id).some((m) => m.status === 'running')
      )
    }
    async function mutate<T>(change: () => Promise<T>) {
      const previous = new Set(roots.map((w) => w.id))
      const result = await change()
      for (const w of roots) if (!previous.has(w.id)) work.resume(w)
      sessions.schedule()
      wake()
      return result
    }
    function rescan() {
      requireWeb(!closed)
      scanning ??= scan(true)
        .then((next) => {
          requireWeb(!closed)
          catalog = next
          toolRevision++
          sessions.schedule()
          wake()
        })
        .finally(() => {
          scanning = undefined
        })
      return scanning
    }

    // Invoked by the trusted launch console only. HTTP cannot supply executable paths.
    async function setAgentPath(agentId: string, path: string | null) {
      const definition = services.registry.get(agentId)
      requireWeb(!closed && definition && !hostAgentPaths.has(agentId))
      if (path !== null) {
        requireWeb(isAbsolute(path) && !/[\r\n\0]/u.test(path) && (await stat(path)).isFile())
        // Leave the previous setting intact if the proposed launcher cannot even report its version.
        const version = unwrap(
          await services.commands.run({
            command: path,
            args: [
              ...(definition.executable.defaultArgs ?? []),
              ...definition.detection.versionArgs,
            ],
            runtime: local,
            timeoutMs: 5000,
          }),
        )
        requireWeb(version.exitCode === 0)
      }
      while (scanning) await scanning
      requireWeb(!closed)
      const request = { agentId, runtime: roots[0]?.runtime ?? ref }
      unwrap(services.agentDetector.setExecutableOverride({ ...request, path }))
      await rescan()
    }
    async function snapshot(role: WebRole): Promise<WebSnapshot> {
      const accounts = unwrap(await services.accountProfileManager.list())
      const config = unwrap(services.config.resolve()).config.agents
      const workspaces = projects.summary()
      const visible = new Set(workspaces.map((w) => w.id))
      const visibleSessions = sessions
        .list()
        .filter((s) => visible.has(s.workspaceId))
        .map(publicSession)
      return {
        version: WEB_PROTOCOL_VERSION,
        role,
        toolRevision,
        defaultAgent: config.defaultAgent,
        credentialAvailable: services.credentialAvailable,
        workspaces,
        agents: catalog.targets.map(({ agentType, name, canSteer }) => ({
          agentType,
          name,
          canSteer,
        })),
        agentChecks: catalog.checks,
        profiles: accounts
          .filter(
            (p) =>
              p.enabled &&
              catalog.checks.some((a) => a.agentType === p.agentId) &&
              (roots.length
                ? roots.some((w) => isRuntimeCompatible(p, w.runtime))
                : isRuntimeCompatible(p, ref)),
          )
          .map((p) => ({
            id: p.id,
            name: p.name,
            agentType: p.agentId,
            isDefault: config.defaultAccountProfiles[p.agentId] === p.id,
            available: p.status === 'ready' || p.status === 'unknown',
          })),
        sessions: visibleSessions,
        pendingApprovals: pendingApprovals(runtime, visibleSessions),
      }
    }
    async function handle(
      method: keyof WebApi,
      body: unknown,
      device: { id: string; role: WebRole },
    ) {
      requireWeb(!closed)
      function authorize() {
        requireWeb(
          !closed &&
            device.role === 'control' &&
            http?.devices().some((grant) => grant.id === device.id && grant.role === 'control'),
          '设备授权已失效，请重新配对。',
        )
      }
      switch (method) {
        case 'operations':
          return operations(webRequests.operations.parse(body))
        case 'profileList':
          authorize()
          return profiles.list(webRequests.profileList.parse(body).agentType, authorize)
        case 'profileChange':
          authorize()
          return profiles.change(webRequests.profileChange.parse(body), authorize)
        case 'sessionPreview':
          authorize()
          return delivery.preview(webRequests.sessionPreview.parse(body), authorize)
        case 'sessionMerge':
          authorize()
          return delivery.merge(webRequests.sessionMerge.parse(body), authorize)
        case 'projectPickDirectory':
          authorize()
          requireWeb(
            localManagement && picker?.available,
            '此主机无法打开目录选择器，请直接填写路径。',
          )
          return picker.pick(authorize)
        case 'projectGrant':
          authorize()
          requireWeb(localManagement, '请在执行主机管理目录授权。')
          await projects.grant(webRequests.projectGrant.parse(body), authorize)
          wake()
          return
        case 'projectList': {
          const before = projects.summary()
          const { workspaceId } = webRequests.projectList.parse(body)
          const result = await projects.list(device.role === 'control', workspaceId)
          if (
            result.projects.some(
              (p) =>
                !p.hidden &&
                !p.unavailable &&
                !before.some(
                  (w) => w.id === p.id && p.ready === w.ready && p.gitState === w.gitState,
                ),
            )
          )
            wake()
          return picker && device.role === 'control'
            ? { ...result, directoryPicker: picker.available }
            : result
        }
        case 'projectTrees':
          return trees.list(webRequests.projectTrees.parse(body).workspaceId)
        case 'projectBrowse':
          authorize()
          return projects.files.browse(webRequests.projectBrowse.parse(body).path)
        case 'projectInspect':
          authorize()
          return projects.files.inspect(webRequests.projectInspect.parse(body).path, true)
        case 'projectGitPreview': {
          authorize()
          const { workspaceId } = webRequests.projectGitPreview.parse(body)
          const result = await projects.gitPreview(workspaceId, device.id, authorize)
          wake()
          return result
        }
        case 'projectGitApply':
          authorize()
          try {
            await projects.gitApply(
              webRequests.projectGitApply.parse(body),
              device.id,
              authorize,
              busy,
            )
          } finally {
            // Git initialization can succeed even if the first commit fails.
            wake()
          }
          return
        case 'projectScan':
          authorize()
          return projects.files.scan(webRequests.projectScan.parse(body).path)
        case 'projectAdd':
          authorize()
          return mutate(() =>
            projects.add(webRequests.projectAdd.parse(body).paths, authorize, busy),
          )
        case 'projectCreate':
          authorize()
          return mutate(() =>
            projects.create(webRequests.projectCreate.parse(body), authorize, busy),
          )
        case 'projectChange':
          authorize()
          return mutate(() =>
            projects.change(webRequests.projectChange.parse(body), authorize, busy),
          )
        case 'projectArchive':
          authorize()
          trees.archive(webRequests.projectArchive.parse(body))
          wake()
          return
        case 'state':
          return snapshot(device.role)
        case 'detectAgents': {
          authorize()
          await rescan()
          authorize()
          return
        }
        case 'inspectAgent':
          authorize()
          return sessions.inspectAgent(webRequests.inspectAgent.parse(body), authorize)
        case 'setDefaultAgent': {
          authorize()
          const { agentType } = webRequests.setDefaultAgent.parse(body)
          requireWeb(
            agentType === null || catalog.targets.some((a) => a.agentType === agentType),
            '只能将可用于原生对话的工具设为默认。',
          )
          unwrap(services.config.updateGlobal({ agents: { defaultAgent: agentType } }))
          wake()
          return
        }
        case 'read': {
          const r = webRequests.read.parse(body)
          return sessions.read(r.sessionId, r.after)
        }
        case 'create':
          return sessions.create(webRequests.create.parse(body), authorize)
        case 'command':
          return sessions.command(webRequests.command.parse(body), authorize)
        case 'terminal':
          return tty.handle(webRequests.terminal.parse(body), device.id)
        case 'files': {
          const r = webRequests.files.parse(body)
          return review.files(sessions.tree(sessions.get(r.sessionId)), r.path)
        }
        case 'diff':
          return review.diff(sessions.tree(sessions.get(webRequests.diff.parse(body).sessionId)))
        case 'feedback': {
          const r = webRequests.feedback.parse(body)
          const text = await review.feedback(sessions.tree(sessions.get(r.sessionId)), r)
          authorize()
          return sessions.command(
            {
              type: 'send',
              epoch: r.epoch,
              sessionId: r.sessionId,
              operationId: r.operationId,
              text,
            },
            authorize,
          )
        }
        case 'jobList':
          return work.list(webRequests.jobList.parse(body).workspaceId)
        case 'jobActivity':
          return work.activity(webRequests.jobActivity.parse(body))
        case 'jobDetail':
          return work.detail(webRequests.jobDetail.parse(body))
        case 'jobCreate':
          authorize()
          return work.create(webRequests.jobCreate.parse(body))
        case 'jobStart':
          authorize()
          return work.start(webRequests.jobStart.parse(body))
        case 'jobCancel':
          authorize()
          return work.cancel(webRequests.jobCancel.parse(body))
        case 'jobConfirmTests':
          authorize()
          return work.confirmTests(webRequests.jobConfirmTests.parse(body), authorize)
        case 'jobMerge':
          authorize()
          return work.merge(webRequests.jobMerge.parse(body), authorize)
        case 'mailTasks': {
          const r = webRequests.mailTasks.parse(body)
          gitWorkspace(r.workspaceId)
          const confirmed = inbox.confirmedTasks(r.workspaceId)
          return unwrap(runtime.task.list(r)).map(({ id, title }) => ({
            id,
            title,
            confirmed: confirmed.has(id),
          }))
        }
        case 'mailList': {
          const { workspaceId } = webRequests.mailList.parse(body)
          gitWorkspace(workspaceId)
          return inbox.list(workspaceId)
        }
        case 'mailCreate': {
          authorize()
          const r = webRequests.mailCreate.parse(body)
          const {
            workspaceId,
            operationId,
            worker: agentType,
            instruction: prompt,
            title,
            criteria,
          } = r
          gitWorkspace(workspaceId)
          requireWeb(headless(agentType), '所选工具无法执行自动任务，请检查主机 CLI。')
          requireWeb(!containsSecretValue(JSON.stringify(r)), '请勿在任务或验收标准中输入密钥。')
          const job = inbox.withOperation(workspaceId, operationId, (previous) => {
            if (previous) {
              const task = unwrap(runtime.task.get({ id: previous.taskId }))
              requireWeb(
                task?.workspaceId === workspaceId &&
                  task.title === title &&
                  previous.prompt === prompt &&
                  previous.agentType === agentType &&
                  !previous.parentId,
                '派发内容已变化，请刷新收件箱。',
              )
              const confirmed = unwrap(runtime.criteria.listSets({ taskId: task.id })).find(
                (s) => s.status === 'confirmed',
              )
              const saved = confirmed && unwrap(runtime.criteria.getSet({ setId: confirmed.id }))
              requireWeb(
                saved &&
                  saved.criteria.length === criteria.length &&
                  saved.criteria.every((c, i) => c.description === criteria[i]),
                '验收标准已变化，请刷新收件箱。',
              )
              return previous
            }
            const { taskId } = createConfirmedTask(runtime, workspaceId, title, prompt, criteria)
            return inbox.dispatch({ workspaceId, taskId, agentType, operationId, prompt })
          })
          wake()
          return job
        }
        case 'mailDispatch': {
          const r = webRequests.mailDispatch.parse(body)
          gitWorkspace(r.workspaceId)
          requireWeb(headless(r.agentType), '所选工具无法执行自动任务，请检查主机 CLI。')
          authorize()
          requireWeb(
            inbox.confirmedTasks(r.workspaceId).has(r.taskId),
            '请选择当前项目中已确认验收标准的任务。',
          )
          requireWeb(!containsSecretValue(r.prompt), '请勿在任务说明中输入密钥。')
          const job = inbox.dispatch(r)
          wake()
          return job
        }
        case 'mailRetry': {
          const r = webRequests.mailRetry.parse(body)
          gitWorkspace(r.workspaceId)
          authorize()
          const job = inbox.retry(r.workspaceId, r.id, r.attempt)
          wake()
          return job
        }
        case 'mailExecute': {
          const r = webRequests.mailExecute.parse(body)
          gitWorkspace(r.workspaceId)
          authorize()
          const job = inbox.get(r.workspaceId, r.id)
          requireWeb(
            job.status === 'queued' &&
              job.attempt === r.attempt &&
              services.registry.get(job.agentType)?.capabilities.headless,
          )
          requireWeb(
            !r.reviewers ||
              r.reviewers.every((a) => services.registry.get(a)?.capabilities.headless),
          )
          const task = inbox
            .execute(r.workspaceId, r.id, r.attempt, r.reviewers)
            .catch(failure)
            .finally(() => {
              tasks.delete(task)
              wake()
            })
          tasks.add(task)
          wake()
          return inbox.get(r.workspaceId, r.id)
        }
        default:
          throw new WebFault('不支持该请求。')
      }
    }
    http = createWebHttp({
      origin: options.origin,
      assets: options.assets,
      tls: options.tls,
      handle(method, body, device) {
        const pending = handle(method, body, device)
        requests.add(pending)
        const cleanup = () => requests.delete(pending)
        void pending.then(cleanup, cleanup)
        return pending
      },
      onRevoke: tty.revoke,
    })
    http.server.listen(Number(url.port || (options.tls ? 443 : 80)), bind)
    await once(http.server, 'listening')
    sessions.schedule()
    return {
      close,
      devices: http.devices,
      pair: http.pair,
      pendingCount() {
        requireWeb(!closed)
        const visible = new Set(projects.summary().map((w) => w.id))
        return pendingApprovals(
          runtime,
          sessions.list().filter((s) => visible.has(s.workspaceId)),
        ).length
      },
      revoke: http.revoke,
      get agentChecks() {
        return catalog.checks
      },
      async allowRoot(path: string) {
        requireWeb(!closed)
        await projects.allow(path)
        wake()
      },
      setAgentPath(id: string, path: string | null) {
        const pending = setAgentPath(id, path)
        requests.add(pending)
        const cleanup = () => requests.delete(pending)
        void pending.then(cleanup, cleanup)
        return pending
      },
      get agents() {
        return catalog.targets.map((a) => a.name)
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}
export { WebFault }
// Test fixture setup uses the same command boundary as production.
export { createCommandRunner } from '@teskra/runtime/process/command-runner'
