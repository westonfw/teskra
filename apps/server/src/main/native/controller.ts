import { createHash } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'
import type { NativeSession, WebApi, Workspace } from '@teskra/contracts'
import type { RuntimeServices } from '@teskra/runtime/runtime/compose'
import type { TeskraRuntime } from '@teskra/runtime/runtime/facade'
import { requireWeb, unwrap, WebFault, failure } from '../web/common'
import { turnApprovals } from './approvals'
import { openNativeProvider, type NativeProvider } from './providers'
import { ProviderHandshakeError } from './providers/compatibility'
import { ProviderModelError, ProviderTurnError } from './providers/common'
import { createAgentInspector } from './inspector'
import {
  bindAccount,
  checkGuard,
  directoryFingerprint,
  folderFingerprint,
  hasCapacity,
  sessionFolder,
  type AgentTarget,
} from './resources'
import { createSessionStore, folderResource } from './session-store'

type Create = WebApi['create']['request']
type Command = WebApi['command']['request']
interface Active {
  provider?: NativeProvider
  closing: boolean
  controls: Set<Promise<void>>
  approvals: ReturnType<typeof turnApprovals>
  turnId: string
}
export function publicSession(s: NativeSession) {
  const copy = { ...s }
  delete copy.providerSessionId
  return copy
}

export function createNativeController(
  services: RuntimeServices,
  runtime: TeskraRuntime,
  roots: Workspace[],
  agents: () => readonly AgentTarget[],
  wake: () => void,
  open = openNativeProvider,
  probe?: typeof import('./providers').probeNativeProvider,
  validProject?: (workspace: Workspace) => boolean,
) {
  const inspect = createAgentInspector(services.processManager, probe)
  const store = createSessionStore(services.db)
  store.recover()
  const jobs = new Map<string, Promise<void>>()
  const active = new Map<string, Active>()
  const creating = new Map<string, Promise<NativeSession>>()
  const terminals = new Set<string>()
  const delivering = new Set<string>()
  const admissions = new Set<{ workspaceId: string; worktreeId: string | undefined }>()
  let stopping = false
  let retry: NodeJS.Timeout | undefined
  // Surviving children consume capacity until the OS confirms they have
  // exited. A reused PID is never signalled on the basis of a saved number.
  const survivors = new Map<string, number>()
  let checking = false
  for (const { id, pid } of store.recordedProcesses(true)) {
    services.nativeSlots.set(id, store.get(id))
    survivors.set(id, pid)
  }
  async function reconcile() {
    if (stopping || checking || !survivors.size) return
    checking = true
    try {
      for (const [id, pid] of survivors) {
        const probe = await services.hostProcesses.probe(pid)
        if (stopping) return
        if (probe.ok && !probe.data) {
          survivors.delete(id)
          services.nativeSlots.delete(id)
          services.onSlotReleased()
          schedule()
        }
      }
    } catch (error) {
      failure(error)
    } finally {
      checking = false
    }
  }
  const monitor = setInterval(() => void reconcile(), 5000)
  monitor.unref()
  void reconcile()
  function workspace(id: string) {
    const root = roots.find((r) => r.id === id)
    requireWeb(root)
    const current = unwrap(services.repositories.workspaces.getById(id))
    requireWeb(
      current &&
        current.trustLevel === 'trusted' &&
        current.path === root.path &&
        current.gitRoot === root.gitRoot,
    )
    requireWeb(!validProject || validProject(current), '项目目录已变化，请在主机核对后重新添加。')
    return current
  }
  function verify(id: string, identity: string) {
    try {
      store.verify(id, identity)
    } catch {
      throw new WebFault('会话身份或工作树已变化，拒绝继续。')
    }
  }
  function get(id: string) {
    const s = store.get(id)
    const root = workspace(s.workspaceId)
    requireWeb(!!s.direct === !root.gitRoot, '项目类型已变化，请检查工作区。')
    if (!s.direct)
      requireWeb(
        !unwrap(services.repositories.worktrees.getById(s.worktreeId))?.archivedAt,
        '工作树已归档，请先恢复。',
      )
    return s
  }
  function tree(s: NativeSession) {
    if (s.direct) return sessionFolder(store, workspace(s.workspaceId), s)
    const found = unwrap(services.repositories.worktrees.getById(s.worktreeId))
    requireWeb(
      found &&
        found.workspaceId === s.workspaceId &&
        found.runId === s.id &&
        found.isolation === 'worktree' &&
        !found.archivedAt &&
        (s.merged ? found.state === 'merged' : ['ready', 'dirty'].includes(found.state)),
    )
    return found
  }
  function target(agentType: string) {
    const agent = agents().find((a) => a.agentType === agentType)
    requireWeb(agent, '当前主机无法使用此工具，请重新检测并查看工具状态。')
    return agent
  }
  function list() {
    return roots.flatMap((r) => store.list(r.id, false).filter((s) => !!s.direct === !r.gitRoot))
  }
  // Hold admission across asynchronous account/model checks so hiding or
  // archiving a project cannot race an already-authorized operation.
  async function admit<T>(
    workspaceId: string,
    worktreeId: string | undefined,
    action: () => Promise<T>,
  ) {
    requireWeb(!stopping)
    requireWeb(!worktreeId || !delivering.has(worktreeId), '工作树正在合并，请稍后再试。')
    const pending = { workspaceId, worktreeId }
    admissions.add(pending)
    try {
      return await action()
    } finally {
      admissions.delete(pending)
    }
  }
  function occupied(s: NativeSession) {
    return jobs.has(s.id) || terminals.has(s.id) || survivors.has(s.id) || s.status === 'working'
  }
  function busyTrees(workspaceId: string, sessions: readonly NativeSession[]): Set<string> | 'all' {
    const ids = new Set<string>()
    for (const item of admissions) {
      if (item.workspaceId !== workspaceId) continue
      if (!item.worktreeId) return 'all'
      ids.add(item.worktreeId)
    }
    for (const s of sessions) {
      if (s.workspaceId === workspaceId && (occupied(s) || s.queued > 0)) ids.add(s.worktreeId)
    }
    return ids
  }
  function busy(workspaceId: string, worktreeId?: string) {
    const ids = busyTrees(workspaceId, store.list(workspaceId))
    return ids === 'all' || (worktreeId ? ids.has(worktreeId) : ids.size > 0)
  }
  // Separately imported folders can still refer to the same files. Reserve
  // both parents and descendants while a direct provider or terminal writes.
  function overlappingFolders(workspaceId: string) {
    const root = roots.find((r) => r.id === workspaceId)
    requireWeb(root && !root.gitRoot)
    function contains(parent: string, child: string) {
      const rel = relative(parent, child)
      return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
    }
    return roots.filter(
      (r) => !r.gitRoot && (contains(r.path, root.path) || contains(root.path, r.path)),
    )
  }
  function folderTerminalHeld(workspaceId: string) {
    if (!terminals.size) return false
    const folders = overlappingFolders(workspaceId)
    for (const id of terminals) {
      const session = store.get(id)
      if (session.direct && folders.some((r) => r.id === session.workspaceId)) return true
    }
    return false
  }
  function terminalHeld(s: NativeSession) {
    return s.direct ? folderTerminalHeld(s.workspaceId) : terminals.has(s.id)
  }
  function schedule() {
    if (stopping) return
    const sessions = list().reverse()
    const writing = new Set<string>()
    function reserve(s: NativeSession) {
      if (s.direct) for (const folder of overlappingFolders(s.workspaceId)) writing.add(folder.id)
    }
    for (const s of sessions) if (occupied(s)) reserve(s)
    for (const s of sessions) {
      if (jobs.size >= 16) break
      if (
        !s.queued ||
        s.status !== 'idle' ||
        occupied(s) ||
        (s.direct && writing.has(s.workspaceId)) ||
        !agents().some((a) => a.agentType === s.agentType)
      )
        continue
      reserve(s)
      jobs.set(
        s.id,
        run(s)
          .catch((error) => {
            failure(error)
            if (store.get(s.id).status === 'idle')
              store.pause(
                s.id,
                s.epoch,
                error instanceof WebFault ? error.message : '无法核实身份或工作树，请检查主机。',
              )
          })
          .finally(() => {
            jobs.delete(s.id)
            wake()
            if (!stopping && !retry)
              retry = setTimeout(() => {
                retry = undefined
                schedule()
              }, 250)
          }),
      )
    }
  }
  async function run(s: NativeSession) {
    const { id, epoch } = s
    const root = workspace(s.workspaceId)
    const agent = target(s.agentType)
    const bound = await bindAccount(services, root, agent, s.accountProfileId, !s.accountProfileId)
    verify(id, bound.identity)
    // Capacity may be held by another workspace for a long time. Do not
    // spawn Git probes while waiting, and recheck after async validation.
    if (
      !hasCapacity(
        services,
        s,
        [...services.nativeSlots.values()],
        bound.profile?.maxConcurrentRuns,
      )
    )
      return
    const checkout = tree(s)
    const initial = await checkGuard(services, store, s, root, checkout)
    get(id)
    if (
      stopping ||
      terminals.has(id) ||
      !hasCapacity(
        services,
        s,
        [...services.nativeSlots.values()],
        bound.profile?.maxConcurrentRuns,
      )
    )
      return
    const next = store.claim(id, epoch)
    if (!next) return
    const { turnId } = next
    const approvals = turnApprovals(services.decisionService, store, s, turnId, wake)
    const slot: Active = { turnId, approvals, closing: false, controls: new Set() }
    active.set(id, slot)
    services.nativeSlots.set(id, s)
    wake()
    let status: 'completed' | 'interrupted' | 'failed' | 'uncertain' = 'failed'
    let failureLabel = '无法启动工具，请在执行主机检查 CLI、模型配置和账号目录。'
    let connected = true
    let pid: number | undefined
    function append(kind: string, text: string) {
      if (!connected) return
      store.append(id, epoch, turnId, kind, text)
      wake()
    }
    try {
      const provider = (slot.provider = await open({
        processes: services.processManager,
        runtime: bound.runtime,
        cwd: checkout.path,
        env: bound.env,
        protocol: agent.protocol,
        model: s.model,
        command: agent.command,
        args: agent.args,
        providerSessionId: s.providerSessionId,
        onApproval: (r) => (connected ? approvals.ask(r) : Promise.resolve(false)),
        onApprovalSettled: (key, state) => {
          if (connected) approvals.settled(key, state)
        },
        onDisconnect() {
          connected = false
          approvals.cancel()
        },
        onDelta: (text) => append('delta', text),
        onActivity: (text) => append('activity', text),
        onPid(value) {
          pid = value
          store.saveGuard(id, epoch, JSON.stringify({ pid, fingerprint: initial }))
        },
      }))
      requireWeb(
        !stopping &&
          connected &&
          (!s.providerSessionId || provider.providerSessionId === s.providerSessionId),
      )
      status = 'uncertain'
      const result = await provider.run(next.text, () => {
        store.accept(id, epoch, turnId, provider.providerSessionId)
        wake()
      })
      if (connected && store.get(id).providerSessionId === provider.providerSessionId)
        status = result
    } catch (error) {
      if (error instanceof ProviderModelError) failureLabel = error.message
      if (error instanceof ProviderHandshakeError)
        failureLabel = '工具握手失败，无法确认协议、账号目录或权限设置。请重新检测并检查 CLI 配置。'
      if (error instanceof ProviderTurnError) {
        status = 'failed'
        failureLabel = error.message
      }
      failure(error)
    } finally {
      slot.closing = true
      // turn/completed can precede the RPC response to turn/interrupt.
      // Keep the pipe alive until already-sent controls have settled.
      await Promise.allSettled([...slot.controls])
      connected = false
      approvals.dispose()
      let exited = !pid
      try {
        await slot.provider?.close()
        if (pid) requireWeb(!unwrap(await services.hostProcesses.probe(pid)))
        exited = true
        const digest = await directoryFingerprint(services, root, checkout)
        store.saveGuard(id, epoch, JSON.stringify({ fingerprint: digest }))
      } catch (error) {
        failure(error)
        status = 'uncertain'
      }
      active.delete(id)
      if (!exited && pid) survivors.set(id, pid)
      else {
        services.nativeSlots.delete(id)
        if (!stopping) services.onSlotReleased()
      }
      const labels = {
        completed: '本轮完成。',
        interrupted: '已中断，队列暂停。',
        failed: failureLabel + ' 恢复队列不会重发本条消息。',
        uncertain: '无法确认本轮是否完成，请先核对执行结果。',
      }
      store.finish(id, epoch, turnId, status, labels[status])
    }
  }

  async function create(input: Create, authorize: () => void) {
    const { workspaceId, agentType, operationId, title } = input
    const id =
      'web-' +
      createHash('sha256')
        .update(JSON.stringify([workspaceId, operationId]))
        .digest('hex')
        .slice(0, 32)
    const root = workspace(workspaceId)
    requireWeb(
      input.direct === true ? !root.gitRoot && !input.empty : !!root.gitRoot,
      root.gitRoot
        ? 'Git 项目需要独立工作树，不能直接在主工作区执行。'
        : '普通文件夹仅支持直接会话，请确认直接修改主工作区，未做隔离。',
    )
    const agent = target(agentType)
    authorize()
    const initialFolder = input.direct ? await folderFingerprint(root) : undefined
    const account = await bindAccount(services, root, agent, input.accountProfileId, input.hostCli)
    authorize()
    async function start() {
      workspace(workspaceId)
      const old = store.list(workspaceId).find((s) => s.id === id)
      if (old) return get(id)
      if (input.model) {
        const info = await inspect(agent, account)
        authorize()
        requireWeb(
          info.models.some((m) => m.id === input.model),
          '当前账号无法使用所选模型，请重新检测后再选择。',
        )
      }
      requireWeb(target(agentType) === agent, '工具配置已变化，请核对后重试。')
      const session = {
        workspaceId,
        agentType,
        id,
        identity: account.identity,
        title: title.slice(0, 160),
        accountProfileId: account.profile?.id,
        ...(input.model && { model: input.model }),
      }
      if (initialFolder) {
        requireWeb(
          initialFolder === (await folderFingerprint(root)),
          '普通文件夹已变化，请重新核对。',
        )
        authorize()
        workspace(workspaceId)
        requireWeb(!folderTerminalHeld(workspaceId), '请先释放终端写入权。')
        return store.create({
          ...session,
          direct: true,
          fingerprint: initialFolder,
          worktreeId: folderResource(workspaceId),
        })
      }
      workspace(workspaceId)
      let checkout = unwrap(services.repositories.worktrees.getByRunId(id))
      if (!checkout) {
        const created = await runtime.worktree.create({
          workspaceId,
          runId: id,
          agentId: agentType,
        })
        requireWeb(
          created.ok,
          '无法创建独立工作树。请确认仓库已有提交、当前在命名分支上，且主机可写入工作树目录。',
        )
        checkout = created.data
      }
      requireWeb(checkout.workspaceId === workspaceId && checkout.isolation === 'worktree')
      authorize()
      workspace(workspaceId)
      return store.create({
        ...session,
        worktreeId: checkout.id,
        ...(input.empty && { emptyOperationId: operationId }),
      })
    }
    const pending = creating.get(id) ?? start()
    creating.set(id, pending)
    try {
      const s = await pending
      requireWeb(!get(id).merged && !delivering.has(s.worktreeId), '该工作树正在合并或已合并。')
      authorize()
      verify(id, account.identity)
      requireWeb(
        s.agentType === agentType &&
          s.title === title.slice(0, 160) &&
          s.model === input.model &&
          s.direct === input.direct,
      )
      if (input.empty) requireWeb(store.createdEmpty(id, operationId, s.title))
      else store.enqueue(id, s.epoch, operationId, title)
      wake()
      schedule()
      return publicSession(get(id))
    } finally {
      if (creating.get(id) === pending) creating.delete(id)
    }
  }
  async function command(s: NativeSession, input: Command, authorize: () => void) {
    const { sessionId: id, epoch, turnId, operationId, type, text } = input
    requireWeb(s.epoch === epoch, '宿主已重启，请刷新。')
    if (type === 'send') {
      const binding = await bindAccount(
        services,
        workspace(s.workspaceId),
        target(s.agentType),
        s.accountProfileId,
        !s.accountProfileId,
      )
      if (s.direct) await directoryFingerprint(services, workspace(s.workspaceId), tree(s))
      authorize()
      get(id)
      verify(id, binding.identity)
      requireWeb(text && !terminalHeld(s), '请先释放终端写入权。')
      store.enqueue(id, epoch, operationId, text)
      schedule()
      wake()
      return
    }
    if (type === 'resume') {
      requireWeb(!terminalHeld(s) && !jobs.has(id))
      const root = workspace(s.workspaceId)
      const account = await bindAccount(
        services,
        root,
        target(s.agentType),
        s.accountProfileId,
        !s.accountProfileId,
      )
      verify(id, account.identity)
      const digest = await checkGuard(services, store, s, root, tree(s), true)
      requireWeb(!terminalHeld(s) && !jobs.has(id))
      authorize()
      get(id)
      verify(id, account.identity)
      store.resume(id, epoch, operationId, digest)
      schedule()
      wake()
      return
    }
    const slot = active.get(id)
    requireWeb(
      turnId && slot && !slot.closing && turnId === slot.turnId && slot.provider,
      '当前轮次不可操作，请刷新。',
    )
    if (type === 'reply') {
      requireWeb(input.requestId && input.allow !== undefined)
      slot.approvals.reply(input.requestId, input.allow, operationId)
      return
    }
    requireWeb(type === 'interrupt' || (text && slot.provider.canSteer), '当前 Agent 不支持插话。')
    if (!store.reserve(id, epoch, turnId, operationId, type, text ?? '')) return
    if (type === 'interrupt') slot.approvals.cancel()
    const control = type === 'interrupt' ? slot.provider.interrupt() : slot.provider.steer(text!)
    slot.controls.add(control)
    try {
      await control
      store.settle(id, epoch, turnId, operationId, 'accepted', text ?? '已请求中断。')
    } catch (error) {
      store.settle(id, epoch, turnId, operationId, 'uncertain', '命令未确认。')
      await slot.provider.close()
      throw error
    } finally {
      slot.controls.delete(control)
      wake()
    }
  }
  return {
    async inspectAgent(input: WebApi['inspectAgent']['request'], authorize: () => void) {
      const agent = target(input.agentType)
      const account = await bindAccount(
        services,
        workspace(input.workspaceId),
        agent,
        input.accountProfileId,
        input.hostCli,
      )
      authorize()
      workspace(input.workspaceId)
      const info = await inspect(agent, account, input.refresh)
      authorize()
      workspace(input.workspaceId)
      requireWeb(target(input.agentType) === agent, '工具配置已变化，请重新检测。')
      return info
    },
    create(input: Create, authorize: () => void) {
      return admit(input.workspaceId, undefined, () => create(input, authorize))
    },
    async command(input: Command, authorize: () => void) {
      authorize()
      const s = get(input.sessionId)
      requireWeb(!s.merged, '工作树已合并，请新建会话继续。')
      return admit(s.workspaceId, s.worktreeId, () => command(s, input, authorize))
    },
    // Hold the existing worktree admission across the last validation and
    // Git write. Archiving, hiding, and terminal leases all consult busy().
    async withDelivery<T>(s: NativeSession, action: () => Promise<T>) {
      requireWeb(
        !s.direct && !s.merged && !busy(s.workspaceId, s.worktreeId),
        '工作树正在使用中，请先结束执行、排队消息或终端。',
      )
      return admit(s.workspaceId, s.worktreeId, async () => {
        delivering.add(s.worktreeId)
        try {
          return await action()
        } finally {
          delivering.delete(s.worktreeId)
        }
      })
    },
    busy,
    busyTrees,
    list,
    get,
    tree,
    workspace,
    store,
    schedule,
    read(id: string, after: number) {
      get(id)
      const page = store.read(id, after)
      return { ...page, session: publicSession(page.session) }
    },
    async lockTerminal(session: NativeSession) {
      const s = get(session.id)
      requireWeb(!s.merged, '工作树已合并，请新建会话继续。')
      const { id } = s
      const inUse = s.direct
        ? overlappingFolders(s.workspaceId).some((r) => busy(r.id))
        : busy(s.workspaceId, s.worktreeId)
      requireWeb(
        !stopping && s.epoch === session.epoch && !inUse,
        s.direct ? '普通文件夹已有任务或终端占用。' : 'Agent 正占用工作树。',
      )
      terminals.add(id)
      try {
        const root = workspace(s.workspaceId)
        const digest = await checkGuard(services, store, s, root, tree(s))
        get(id)
        return (pid: number) =>
          store.saveGuard(id, s.epoch, JSON.stringify({ pid, terminal: true, fingerprint: digest }))
      } catch (error) {
        terminals.delete(id)
        throw error
      }
    },
    async releaseTerminal(id: string) {
      try {
        const s = get(id)
        const digest = await directoryFingerprint(services, workspace(s.workspaceId), tree(s))
        store.saveGuard(id, s.epoch, JSON.stringify({ fingerprint: digest }))
      } catch (error) {
        failure(error)
      } finally {
        terminals.delete(id)
        schedule()
      }
    },
    async dispose() {
      stopping = true
      clearTimeout(retry)
      clearInterval(monitor)
      await Promise.allSettled([...creating.values()])
      await Promise.allSettled(
        [...active.values()].map(async (slot) => {
          slot.approvals.cancel()
          await slot.provider?.close()
        }),
      )
      await Promise.allSettled([...jobs.values()])
    },
  }
}
