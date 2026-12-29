import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { once } from 'node:events'
import {
  webRequests,
  type WebApi,
  type WebRole,
  type WebSnapshot,
  type Workspace,
} from '@teskra/contracts'
import { composeTeskraRuntime, type RuntimeServices } from '../runtime/compose'
import { hostWorkspaceRef } from '../workspace/runtime'
import { createTeskraPaths } from '../paths'
import { isRuntimeCompatible } from '../agents/accounts/account-profile-runtime-resolver'
import { createNativeController, publicSession } from '../native/controller'
import { discoverAgents, type AgentTarget } from '../native/resources'
import type { openNativeProvider } from '../native/providers'
import { createMailbox } from '../native/mailbox'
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
  trust: boolean
  home?: string
  agentPaths?: Readonly<Record<string, string>>
  // Only in-process test runners may inject providers. Never accepted by the CLI/HTTP.
  testProvider?: { agent: AgentTarget; open: typeof openNativeProvider }
}

export async function startWebHost(options: HostOptions) {
  requireWeb(process.versions.node.startsWith('22.'), 'Web 宿主需要 Node 22。')
  const url = new URL(options.origin)
  requireWeb(
    url.origin === options.origin && !!options.workspaces.length,
    '请指定 --workspace 仓库路径。',
  )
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
  let mailbox: ReturnType<typeof createMailbox> | undefined
  let http: ReturnType<typeof createWebHttp> | undefined
  let controller: ReturnType<typeof createNativeController> | undefined
  let terminals: ReturnType<typeof createWebTerminals> | undefined
  let closed = false
  let shutdown: Promise<void> | undefined
  function close() {
    return (shutdown ??= drain())
  }
  async function drain() {
    closed = true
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
    const roots: Workspace[] = []
    const ref = hostWorkspaceRef()
    const local = unwrap(services.runtimeFor(ref))
    for (const path of new Set(options.workspaces)) {
      const root = await realpath(resolve(path))
      const git = unwrap(
        await services.commands.run({
          command: 'git',
          args: ['rev-parse', '--show-toplevel'],
          runtime: local,
          cwd: root,
          timeoutMs: 10000,
        }),
      )
      requireWeb(
        git.exitCode === 0 && (await realpath(git.stdout.trim())) === root,
        '需要选择已初始化并提交的 Git 仓库根目录。',
      )
      const recent = unwrap(runtime.workspace.listRecent({ limit: 100 })).find(
        (w) =>
          w.path === root &&
          w.runtime.kind === ref.kind &&
          (!process.env['WSL_DISTRO_NAME'] || w.runtime.distro === ref.distro),
      )
      let workspace = unwrap(
        runtime.workspace.open({ path: root, gitRoot: root, runtime: recent?.runtime ?? ref }),
      )
      if (workspace.trustLevel !== 'trusted') {
        requireWeb(
          options.trust,
          '该工作区尚未受信任。确认可以执行仓库内容后，使用 --trust 或在桌面中信任仓库。',
        )
        workspace = unwrap(
          runtime.workspace.updateTrust({ id: workspace.id, trustLevel: 'trusted' }),
        )
      }
      if (!roots.some((w) => w.id === workspace.id)) roots.push(workspace)
    }
    async function scan(refresh = false): ReturnType<typeof discoverAgents> {
      if (!options.testProvider) return discoverAgents(services, roots[0]!, refresh)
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
    let scanning: ReturnType<typeof scan> | undefined
    const wake = () => http?.wake()
    const sessions = (controller = createNativeController(
      services,
      runtime,
      roots,
      () => catalog.targets,
      wake,
      options.testProvider?.open,
    ))
    const tty = (terminals = createWebTerminals(services, sessions))
    const review = createWebReview(runtime, services)
    const inbox = (mailbox = createMailbox(services.db, runtime, services.autoCommit))
    async function snapshot(role: WebRole): Promise<WebSnapshot> {
      const accounts = unwrap(await services.accountProfileManager.list())
      return {
        version: 1,
        role,
        credentialAvailable: services.credentialAvailable,
        workspaces: roots.map(({ id, name }) => ({ id, name })),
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
              catalog.targets.some((a) => a.agentType === p.agentId) &&
              roots.some((w) => isRuntimeCompatible(p, w.runtime)),
          )
          .map((p) => ({ id: p.id, name: p.name, agentType: p.agentId })),
        sessions: sessions.list().map(publicSession),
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
        case 'state':
          return snapshot(device.role)
        case 'detectAgents': {
          authorize()
          // One probe per registered tool, even if several devices refresh together.
          scanning ??= scan(true).finally(() => {
            scanning = undefined
          })
          const next = await scanning
          authorize()
          catalog = next
          sessions.schedule()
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
        case 'mailTasks': {
          const r = webRequests.mailTasks.parse(body)
          sessions.workspace(r.workspaceId)
          return unwrap(runtime.task.list(r)).map(({ id, title }) => ({ id, title }))
        }
        case 'mailList': {
          const { workspaceId } = webRequests.mailList.parse(body)
          sessions.workspace(workspaceId)
          return inbox.list(workspaceId)
        }
        case 'mailDispatch': {
          const r = webRequests.mailDispatch.parse(body)
          sessions.workspace(r.workspaceId)
          requireWeb(services.registry.get(r.agentType)?.capabilities.headless)
          authorize()
          const job = inbox.dispatch(r)
          wake()
          return job
        }
        case 'mailRetry': {
          const r = webRequests.mailRetry.parse(body)
          sessions.workspace(r.workspaceId)
          authorize()
          const job = inbox.retry(r.workspaceId, r.id, r.attempt)
          wake()
          return job
        }
        case 'mailExecute': {
          const r = webRequests.mailExecute.parse(body)
          sessions.workspace(r.workspaceId)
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
      revoke: http.revoke,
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
export { createCommandRunner } from '../process/command-runner'
