import { createHash } from 'node:crypto'
import type { NativeSession, WebApi, Workspace } from '@teskra/contracts'
import type { RuntimeServices } from '../runtime/compose'
import type { TeskraRuntime } from '../runtime/facade'
import { requireWeb, unwrap, WebFault, failure } from '../web/common'
import { turnApprovals } from './approvals'
import { openNativeProvider, type NativeProvider } from './providers'
import { bindAccount, checkGuard, fingerprint, hasCapacity, type AgentTarget } from './resources'
import { createSessionStore } from './session-store'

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
  agents: AgentTarget[],
  wake: () => void,
  open = openNativeProvider,
) {
  const store = createSessionStore(services.db)
  store.recover()
  const jobs = new Map<string, Promise<void>>()
  const active = new Map<string, Active>()
  const creating = new Map<string, Promise<NativeSession>>()
  const terminals = new Set<string>()
  let stopping = false
  let retry: NodeJS.Timeout | undefined
  // Surviving children consume capacity until the OS confirms they have
  // exited. A reused PID is never signalled on the basis of a saved number.
  const survivors = new Map<string, number>()
  let checking = false
  for (const { id, pid } of store.recordedProcesses()) {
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
    requireWeb(current && current.trustLevel === 'trusted' && current.path === root.path)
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
    workspace(s.workspaceId)
    return s
  }
  function tree(s: NativeSession) {
    const found = unwrap(services.repositories.worktrees.getById(s.worktreeId))
    requireWeb(
      found &&
        found.workspaceId === s.workspaceId &&
        found.runId === s.id &&
        found.isolation === 'worktree' &&
        !found.archivedAt &&
        ['ready', 'dirty'].includes(found.state),
    )
    return found
  }
  function target(agentType: string) {
    const agent = agents.find((a) => a.agentType === agentType)
    requireWeb(agent, '当前主机没有可用的原生适配器，请核对 CLI 版本。')
    return agent
  }
  function list() {
    return roots.flatMap((r) => store.list(r.id))
  }
  function schedule() {
    if (stopping) return
    for (const s of list().reverse()) {
      if (jobs.size >= 16) break
      if (
        !s.queued ||
        s.status !== 'idle' ||
        jobs.has(s.id) ||
        survivors.has(s.id) ||
        terminals.has(s.id) ||
        !agents.some((a) => a.agentType === s.agentType)
      )
        continue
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
    const bound = await bindAccount(services, root, agent, s.accountProfileId)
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
    const busy = [...services.nativeSlots.values()]
    if (
      stopping ||
      terminals.has(id) ||
      !hasCapacity(services, s, busy, bound.profile?.maxConcurrentRuns)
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
        const digest = await fingerprint(services, root, checkout)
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
        failed: '启动失败，请检查 CLI 版本、账号和登录状态。',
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
    const account = await bindAccount(services, root, target(agentType), input.accountProfileId)
    authorize()
    async function start() {
      const old = store.list(workspaceId).find((s) => s.id === id)
      if (old) return old
      const checkout =
        unwrap(services.repositories.worktrees.getByRunId(id)) ??
        unwrap(await runtime.worktree.create({ workspaceId, runId: id, agentId: agentType }))
      requireWeb(checkout.workspaceId === workspaceId && checkout.isolation === 'worktree')
      authorize()
      return store.create({
        workspaceId,
        agentType,
        id,
        identity: account.identity,
        worktreeId: checkout.id,
        title: title.slice(0, 160),
        accountProfileId: account.profile?.id,
      })
    }
    const pending = creating.get(id) ?? start()
    creating.set(id, pending)
    try {
      const s = await pending
      authorize()
      verify(id, account.identity)
      requireWeb(s.agentType === agentType && s.title === title.slice(0, 160))
      store.enqueue(id, s.epoch, operationId, title)
      wake()
      schedule()
      return publicSession(get(id))
    } finally {
      creating.delete(id)
    }
  }
  async function command(input: Command, authorize: () => void) {
    authorize()
    const { sessionId: id, epoch, turnId, operationId, type, text } = input
    const s = get(id)
    requireWeb(s.epoch === epoch, '宿主已重启，请刷新。')
    const agent = target(s.agentType)
    if (type === 'send') {
      const binding = await bindAccount(
        services,
        workspace(s.workspaceId),
        agent,
        s.accountProfileId,
      )
      authorize()
      verify(id, binding.identity)
      requireWeb(text && !terminals.has(id), '请先释放终端写入权。')
      store.enqueue(id, epoch, operationId, text)
      schedule()
      wake()
      return
    }
    if (type === 'resume') {
      requireWeb(!terminals.has(id) && !jobs.has(id))
      const root = workspace(s.workspaceId)
      const account = await bindAccount(services, root, agent, s.accountProfileId)
      verify(id, account.identity)
      const digest = await checkGuard(services, store, s, root, tree(s), true)
      requireWeb(!terminals.has(id))
      authorize()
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
    requireWeb(
      type === 'interrupt' || (text && agent.canSteer && slot.provider.canSteer),
      '当前 Agent 不支持插话。',
    )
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
    create,
    command,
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
    async lockTerminal(s: NativeSession) {
      const id = s.id
      requireWeb(
        !terminals.has(id) && !jobs.has(id) && !s.queued && s.status !== 'working',
        'Agent 正占用工作树。',
      )
      terminals.add(id)
      try {
        const root = workspace(s.workspaceId)
        const digest = await checkGuard(services, store, s, root, tree(s))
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
        const digest = await fingerprint(services, workspace(s.workspaceId), tree(s))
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
