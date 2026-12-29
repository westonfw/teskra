import { WEB_PROTOCOL_VERSION } from '@teskra/contracts/web-protocol'
import { create } from 'zustand'
import type { NativeEvent, WebSnapshot } from '@teskra/contracts'
import { call, errorMessage, expireConnection, type ResponseOf } from './client'

type Page = ResponseOf<'read'>
export type Conversation = Pick<
  Page,
  'session' | 'pendingRequestId' | 'queuedMessages' | 'events' | 'nextSeq'
> & { truncated: boolean }

interface State {
  host: WebSnapshot | null
  workspaceId: string
  sessionId: string
  chat: Conversation | null
  issue: string | null
  connecting: boolean
}

const initial: State = {
  host: null,
  workspaceId: '',
  sessionId: '',
  chat: null,
  issue: null,
  connecting: true,
}
export const useDesk = create<State>(() => initial)
const { getState: get, setState: set } = useDesk

// Restore the selected session across a page reload. No credentials or transcripts are stored.
const selectionKey = 'teskra.web.selection'
const projectKey = 'teskra.web.project'
function remembered(key = selectionKey) {
  try {
    return sessionStorage.getItem(key)
  } catch {
    return null
  }
}
function remember(id: string, workspaceId = '') {
  try {
    if (workspaceId) sessionStorage.setItem(projectKey, workspaceId)
    else sessionStorage.removeItem(projectKey)
    if (id) sessionStorage.setItem(selectionKey, id)
    else sessionStorage.removeItem(selectionKey)
  } catch {
    /* A restricted browser may disallow session storage. */
  }
}

let source: EventSource | undefined
const jobSubscribers = new Set<() => void>()

export function subscribeJobUpdates(callback: () => void): () => void {
  jobSubscribers.add(callback)
  return () => {
    jobSubscribers.delete(callback)
  }
}

function notifyJobs() {
  for (const callback of jobSubscribers) callback()
}

function clear(issue: string | null) {
  dirty = false
  source?.close()
  source = undefined
  expireConnection()
  remember('')
  set({ ...initial, connecting: false, issue })
}
function install(host: WebSnapshot) {
  if (host.version !== WEB_PROTOCOL_VERSION) {
    clear('工作台与主机协议版本不兼容，请更新后重试。')
    return
  }
  const state = get()
  const first = !state.host
  const preferred = first ? remembered(projectKey) : state.workspaceId
  const selected = host.sessions.find((s) => s.id === (first ? remembered() : state.sessionId))
  const workspaceId =
    selected?.workspaceId ??
    host.workspaces.find((w) => w.id === preferred)?.id ??
    host.workspaces[0]?.id ??
    ''
  const session =
    selected ?? (first ? host.sessions.find((s) => s.workspaceId === workspaceId) : undefined)
  set({
    host,
    workspaceId,
    sessionId: session?.id ?? '',
    chat: session?.id === state.chat?.session.id ? state.chat : null,
    connecting: false,
  })
  if (first) {
    source = new EventSource('/api/events')
    // SSE is just an invalidation hint. Polling also repairs dropped notifications.
    source.onmessage = refresh
    source.addEventListener('jobs', notifyJobs)
    source.onopen = () => {
      refresh()
      notifyJobs()
    }
    source.onerror = refresh
  }
}

export function choose(workspaceId: string, sessionId = '') {
  remember(sessionId, workspaceId)
  set({ workspaceId, sessionId, chat: get().chat?.session.id === sessionId ? get().chat : null })
  refresh()
}

export async function pair(code: string) {
  const host = await call('pair', { code })
  set({ issue: null })
  install(host)
  refresh()
}

export async function logout() {
  await call('logout', {})
  clear(null)
}

// Reject gaps instead of silently advancing to the end of a partial response.
// A reset may start after the retained journal boundary.
export function appendPage(prior: Conversation | null, page: Page): Conversation {
  const reset = page.reset || !prior
  const prefix: NativeEvent[] = reset ? [] : prior.events
  let seq = page.reset ? (page.events[0]?.seq ?? page.nextSeq + 1) - 1 : (prior?.nextSeq ?? 0)
  const truncated = reset ? seq > 0 : prior.truncated
  const fresh: NativeEvent[] = []
  for (const e of page.events) {
    if (e.seq <= seq) continue
    if (e.seq !== seq + 1) throw new Error('事件序号不连续，需要重新同步。')
    seq = e.seq
    fresh.push(e)
  }
  if (seq !== page.nextSeq || (page.hasMore && fresh.length === 0))
    throw new Error('回放位置不一致，需要重新同步。')
  return {
    session: page.session,
    events: fresh.length ? [...prefix, ...fresh] : prefix,
    truncated,
    nextSeq: seq,
    queuedMessages: page.queuedMessages,
    pendingRequestId: page.pendingRequestId,
  }
}

let syncing = false
let dirty = false

async function synchronize() {
  syncing = true
  try {
    do {
      dirty = false
      const { sessionId: selected, workspaceId } = get()
      const host = await call('state', {})
      if (selected !== get().sessionId || workspaceId !== get().workspaceId) continue
      install(host)
      const { sessionId } = get()
      if (!get().host) return
      if (sessionId && host.sessions.some((s) => s.id === sessionId)) {
        let prior = get().chat
        let recovered = false
        for (;;) {
          const page = await call('read', { sessionId, after: prior?.nextSeq ?? 0 })
          if (get().sessionId !== sessionId) break
          if (page.session.id !== sessionId) throw new Error('会话身份不匹配，请重新连接。')
          try {
            prior = appendPage(prior, page)
          } catch (error) {
            if (recovered || !prior) throw error
            recovered = true
            prior = null
            continue
          }
          if (!page.hasMore) {
            set({ chat: prior })
            break
          }
        }
      }
      set({ issue: null })
    } while (dirty)
  } catch (error) {
    if (get().host || get().connecting) set({ connecting: false, issue: errorMessage(error) })
  } finally {
    syncing = false
    if (dirty) refresh()
  }
}

export function refresh() {
  if (syncing) {
    dirty = true
    return
  }
  void synchronize()
}

export function connect() {
  const expired = () => clear(get().host ? '设备授权已失效，请重新配对。' : null)
  const incompatible = () => clear('工作台与主机版本不兼容，请更新。')
  const poll = () => {
    if (get().host && !document.hidden) refresh()
  }
  window.addEventListener('teskra:expired', expired)
  window.addEventListener('teskra:incompatible', incompatible)
  window.addEventListener('online', poll)
  document.addEventListener('visibilitychange', poll)
  const timer = window.setInterval(poll, 5000)
  refresh()
  return () => {
    window.removeEventListener('teskra:expired', expired)
    window.removeEventListener('teskra:incompatible', incompatible)
    window.removeEventListener('online', poll)
    document.removeEventListener('visibilitychange', poll)
    window.clearInterval(timer)
    source?.close()
    source = undefined
  }
}
