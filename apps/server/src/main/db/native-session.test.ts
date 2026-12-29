import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSessionStore } from '../native/session-store'
import { createNativeSessionRepository } from '@teskra/runtime/db/repositories/native-session-repository'
import { turnApprovals } from '../native/approvals'
import { createDecisionRepository } from '@teskra/runtime/decisions/decision-repository'
import { createDecisionService } from '@teskra/runtime/decisions/decision-service'
import { createEventBus } from '@teskra/runtime/events/event-bus'
import { runMigrations } from '@teskra/runtime/db/migrate'
import { MIGRATIONS, migrateDatabase } from '@teskra/runtime/db/migrations'

let db: Database.Database
const create = {
  id: 's',
  workspaceId: 'w',
  worktreeId: 'wt',
  taskId: 'task',
  identity: 'host/home',
  agentType: 'agent',
  title: 'Session',
}
const s = create.id
const at = '2026-12-28T00:00:00.000Z'

beforeEach(() => {
  db = new Database(':memory:')
  db.pragma('foreign_keys=ON')
  expect(
    runMigrations(
      db,
      MIGRATIONS.filter((x) => x.version <= 19),
    ).ok,
  ).toBe(true)
  db.exec(`
    INSERT INTO workspaces(id,name,runtime_kind,path,created_at,updated_at)
      VALUES ('w','a','windows','/a','${at}','${at}'),('other','b','windows','/b','${at}','${at}');
    INSERT INTO tasks(id,workspace_id,title,status,created_at,updated_at)
      VALUES ('task','w','Task','ready','${at}','${at}'),('foreign','other','Other','ready','${at}','${at}');
    INSERT INTO worktrees(id,workspace_id,branch,base_branch,path,state,isolation,created_at,updated_at)
      VALUES ('wt','w','branch','main','/wt','dirty','worktree','${at}','${at}');
    INSERT INTO agent_runs(id,task_id,workspace_id,worktree_id,agent_type,status,execution_mode,prompt,run_dir,created_at,updated_at)
      VALUES ('run','task','w','wt','agent','completed','orchestrated','old prompt','runs/run','${at}','${at}');
    INSERT INTO pending_decisions(id,workspace_id,kind,status,severity,dedupe_key,title,detail_json,options_json,created_at)
      VALUES ('old','w','stalled_run','open','warning','key','old','{}','[]','${at}');
  `)
  expect(migrateDatabase(db).ok).toBe(true)
})
afterEach(() => db.close())

function start() {
  const host = createSessionStore(db)
  host.create(create)
  host.enqueue(s, 1, 'first', 'hello')
  const claim = host.claim(s, 1)
  if (!claim) throw Error('Expected a turn')
  return { host, turn: claim.turnId }
}

describe('native session journal', () => {
  it('keeps the provider default and thread for sessions created before migration 023', () => {
    const old = new Database(':memory:')
    try {
      old.pragma('foreign_keys=ON')
      expect(
        runMigrations(
          old,
          MIGRATIONS.filter((m) => m.version <= 22),
        ).ok,
      ).toBe(true)
      old.exec(`
        INSERT INTO workspaces(id,name,runtime_kind,path,created_at,updated_at)
          VALUES ('w','a','windows','/a','${at}','${at}');
        INSERT INTO native_sessions(id,workspace_id,worktree_id,agent_type,identity,provider_session_id,title,status,created_at)
          VALUES ('s','w','wt','agent','host/home','thread','Existing','idle','${at}');
      `)
      expect(migrateDatabase(old).ok).toBe(true)
      const session = createSessionStore(old).get(s)
      expect(session.providerSessionId).toBe('thread')
      expect(session.model).toBeUndefined()
      expect(() => old.exec("UPDATE native_sessions SET model='other'")).toThrow(/cannot change/)
      expect(old.pragma('foreign_key_check')).toEqual([])
    } finally {
      old.close()
    }
  })

  it('binds the chosen model at creation and retains it through replay and recovery', () => {
    const host = createSessionStore(db)
    for (const model of ['', 'x'.repeat(257)])
      expect(() => host.create({ ...create, model })).toThrow(/CHECK/)
    const model = 'provider/model-v2'
    expect(host.create({ ...create, model }).model).toBe(model)
    host.enqueue(s, 1, 'first', 'hello')
    const next = createSessionStore(db)
    next.recover()
    expect(next.list('w')[0]?.model).toBe(model)
    expect(next.read(s, 0).session.model).toBe(model)
    expect(() => db.exec("UPDATE native_sessions SET model='other'")).toThrow(/cannot change/)
    expect(() => db.exec('UPDATE native_sessions SET model=NULL')).toThrow(/cannot change/)
    expect(next.get(s).model).toBe(model)
  })

  it('upgrades existing rows without rewriting their execution history or approval uniqueness', () => {
    expect(db.prepare('SELECT prompt FROM agent_runs').get()).toEqual({ prompt: 'old prompt' })
    expect(db.prepare('SELECT title FROM tasks WHERE id=?').get('task')).toEqual({ title: 'Task' })
    expect(db.prepare('SELECT title FROM pending_decisions').get()).toEqual({ title: 'old' })
    const approval =
      db.prepare(`INSERT INTO pending_decisions(id,workspace_id,kind,status,severity,dedupe_key,title,detail_json,options_json,created_at)
      VALUES ('new','w','native_approval','open','warning',?,'new','{}','[]',?)`)
    expect(() => approval.run('key', at)).toThrow(/UNIQUE/u)
    approval.run('new', at)
    const { host, turn } = start()
    host.associateRun(s, 1, turn, 'run')
    db.exec("DELETE FROM tasks WHERE id='task'; DELETE FROM agent_runs WHERE id='run'")
    expect(host.get(s).taskId).toBeUndefined()
    expect(db.prepare('SELECT run_id FROM native_turns').get()).toEqual({ run_id: null })
    db.exec("DELETE FROM workspaces WHERE id='w'")
    for (const table of [
      'native_sessions',
      'native_turns',
      'native_operations',
      'native_events',
      'pending_decisions',
    ])
      expect(
        db
          .prepare('SELECT count(*) FROM ' + table)
          .pluck()
          .get(),
      ).toBe(0)
    expect(db.pragma('foreign_key_check')).toEqual([])
  })
  it('checks workspace, account, host and provider identity before reuse', () => {
    const { host, turn } = start()
    expect(() => host.create({ ...create, id: 'a', taskId: 'foreign' })).toThrow(/Task/u)
    expect(() => host.create({ ...create, id: 'b', workspaceId: 'other' })).toThrow(/Worktree/u)
    expect(() => host.create({ ...create, id: 'c', accountProfileId: 'missing' })).toThrow(
      /Account/u,
    )
    expect(() => host.verify(s, 'new-home')).toThrow(/identity/u)
    host.verify(s, create.identity)
    expect(host.guard(s)).toBeNull()
    host.saveGuard(s, 1, '{"pid":"fake"}')
    expect(() => host.saveGuard(s, 1, 'broken')).toThrow()
    expect(host.guard(s)).toBe('{"pid":"fake"}')
    expect(host.get(s)).not.toHaveProperty('identity')
    expect(host.get(s)).not.toHaveProperty('guard')
    host.accept(s, 1, turn, 'thread')
    expect(() => host.accept(s, 1, turn, 'different')).toThrow(/mismatch/u)
    host.create({ ...create, id: 's2' })
    host.enqueue('s2', 1, 'id', 'other')
    const t = host.claim('s2', 1)
    if (!t) throw Error('Expected a turn')
    expect(() => host.accept('s2', 1, t.turnId, 'thread')).toThrow(/UNIQUE/u)
    expect(host.list('other')).toEqual([])
    db.exec("UPDATE worktrees SET state='discarded' WHERE id='wt'")
    expect(() => host.verify(s, create.identity)).toThrow(/Worktree/u)
  })
  it('commits only one intent for two clients and validates late receipts against the original turn', () => {
    const { host, turn } = start()
    const second = createSessionStore(db)
    second.enqueue(s, 1, 'first', 'hello')
    expect(() => host.enqueue(s, 1, 'first', 'changed')).toThrow(/payload/u)
    expect(second.claim(s, 1)).toBeNull()
    host.accept(s, 1, turn, 'provider')
    expect(host.reserve(s, 1, turn, 'steer', 'steer', 'detail')).toBe(true)
    expect(second.reserve(s, 1, turn, 'steer', 'steer', 'detail')).toBe(false)
    expect(() => second.reserve(s, 1, turn, 'steer', 'interrupt', 'detail')).toThrow(/payload/u)
    host.append(s, 1, turn, 'approval', 'Ask', 'request')
    expect(() => host.append(s, 1, turn, 'answered', 'yes', 'late')).toThrow()
    host.append(s, 1, turn, 'answered', 'yes', 'request')
    host.enqueue(s, 1, 'second', 'second')
    second.enqueue(s, 1, 'third', 'third')
    host.finish(s, 1, turn, 'completed', 'done')
    const next = second.claim(s, 1)
    expect(next?.text).toBe('second')
    host.settle(s, 1, turn, 'steer', 'accepted', 'detail')
    expect(host.get(s).turnId).toBe(next?.turnId)
    expect(() => host.finish(s, 1, turn, 'failed', 'late')).toThrow()
    expect(host.read(s, 0).queuedMessages).toEqual([{ operationId: 'third', text: 'third' }])
  })
  it('rolls back the sequence and event if the operation write fails', () => {
    const host = createSessionStore(db)
    host.create(create)
    db.exec(
      `CREATE TRIGGER fail BEFORE INSERT ON native_operations BEGIN SELECT RAISE(ABORT,'fail'); END`,
    )
    expect(() => host.enqueue(s, 1, 'try', 'message')).toThrow()
    expect(host.read(s, 0)).toMatchObject({ events: [], queuedMessages: [], nextSeq: 0 })
  })
  it('fences former hosts after a crash and never retries a possibly delivered operation', () => {
    const { host, turn } = start()
    host.enqueue(s, 1, 'second', 'queued')
    host.append(s, 1, turn, 'approval', 'approve?', 'old')
    const next = createSessionStore(db)
    next.recover()
    expect(next.read(s, 0)).toMatchObject({
      session: { status: 'uncertain', epoch: 2, turnId: null, queued: 1 },
      pendingRequestId: null,
    })
    expect(
      db.prepare("SELECT status FROM native_operations WHERE operation_id='first'").pluck().get(),
    ).toBe('uncertain')
    expect(() => host.enqueue(s, 2, 'late', 'oops')).toThrow(/ownership/u)
    expect(() => host.recover()).toThrow(/ownership/u)
    expect(() => next.append(s, 1, turn, 'answered', 'yes', 'old')).toThrow(/epoch/u)
    expect(next.claim(s, 2)).toBeNull()
    next.enqueue(s, 2, 'first', 'hello')
    next.resume(s, 2)
    expect(next.claim(s, 2)?.text).toBe('queued')
    expect(next.get(s).queued).toBe(0)
  })
  it('retains a pre-send queued intent across restart and pauses on interrupt', () => {
    const host = createSessionStore(db)
    host.create(create)
    host.enqueue(s, 1, 'original', 'one')
    host.recover()
    const claimed = host.claim(s, 2)
    if (!claimed) throw Error('Expected a turn')
    host.accept(s, 2, claimed.turnId, 'provider')
    host.enqueue(s, 2, 'next', 'two')
    host.finish(s, 2, claimed.turnId, 'interrupted', 'stopped')
    expect(host.get(s).status).toBe('paused')
    expect(host.claim(s, 2)).toBeNull()
    host.resume(s, 2)
    expect(host.claim(s, 2)?.text).toBe('two')
  })
  it('bounds the queue, pages replay and preserves snapshot and dedupe information after compaction', () => {
    const { host, turn } = start()
    host.append(s, 1, turn, 'approval', 'question', 'approval')
    for (let i = 0; i < 64; i++) host.enqueue(s, 1, 'op' + String(i), 'queued')
    expect(() => host.enqueue(s, 1, 'full', 'queued')).toThrow(/full/u)
    for (let i = 0; i < 1030; i++) host.append(s, 1, turn, 'delta', 'a')
    const page = host.read(s, 0)
    expect(page).toMatchObject({
      reset: true,
      hasMore: true,
      pendingRequestId: 'approval',
      session: { turnId: turn, queued: 64 },
    })
    expect(page.queuedMessages).toHaveLength(64)
    expect(page.events).toHaveLength(128)
    expect(host.read(s, page.nextSeq).events[0]?.seq).toBe(page.nextSeq + 1)
    host.enqueue(s, 1, 'first', 'hello')
    expect(host.get(s).seq).toBe(page.session.seq)
    const text = 'a'.repeat(65535) + '😀' + 'x'.repeat(65536) + '好'.repeat(220000)
    host.append(s, 1, turn, 'delta', text)
    const p = host.read(s, page.session.seq)
    expect(p.hasMore).toBe(true)
    expect([...p.events, ...host.read(s, p.nextSeq).events].map((e) => e.text).join('')).toBe(text)
  })
})

it('preserves a queued message on environment changes and deduplicates explicit recovery', () => {
  const host = createNativeSessionRepository(db)
  host.create(create)
  host.enqueue(s, 1, 'send', 'pending')
  host.pause(s, 1, 'changed')
  expect(host.claim(s, 1)).toBeNull()
  host.resume(s, 1, 'once', 'verified')
  host.resume(s, 1, 'once', 'stale')
  expect(host.guard(s)).toEqual(JSON.stringify({ fingerprint: 'verified' }))
  expect(host.claim(s, 1)?.text).toBe('pending')
  expect(() => host.resume(s, 1, 'send')).toThrow()
})

function inbox() {
  const { host, turn } = start()
  const service = createDecisionService({
    decisions: createDecisionRepository(db),
    events: createEventBus(),
  })
  const bridge = turnApprovals(service, host, host.get(s), turn, () => {})
  return { bridge, service, host, turn }
}

it('routes only one decision per request and records the provider receipt separately', async () => {
  const { bridge, service, host, turn } = inbox()
  try {
    const answer = bridge.ask({ id: 'tool', text: 'Confirm?' })
    expect(await bridge.ask({ id: 'other', text: 'stale' })).toBe(false)
    expect(() => bridge.reply('other', true, 'wrong')).toThrow()
    bridge.reply('tool', true, 'one')
    bridge.reply('tool', true, 'one')
    expect(() => bridge.reply('tool', false, 'two')).toThrow()
    expect(await answer).toBe(true)
    expect(host.read(s, 0).pendingRequestId).toBeNull()
    bridge.settled('tool', 'uncertain')
    const events = host.read(s, 0).events
    expect(events.filter((e) => e.kind === 'answered')).toHaveLength(1)
    expect(events.at(-1)?.kind).toBe('approval_delivery_uncertain')
    expect(host.get(s).turnId).toBe(turn)
    expect(db.prepare('SELECT count(*) FROM agent_runs').pluck().get()).toBe(1)
  } finally {
    bridge.dispose()
    service.dispose()
  }
})

it('denies expired or disconnected requests and ignores late approvals', async () => {
  const { bridge, service, host } = inbox()
  try {
    const answer = bridge.ask({ id: 'x', text: 'timeout' })
    service.expire('2099-01-01T00:00:00.000Z')
    expect(await answer).toBe(false)
    const next = bridge.ask({ id: 'y', text: 'other' })
    expect(() => bridge.reply('x', true, 'late')).toThrow()
    bridge.cancel()
    expect(await next).toBe(false)
    expect(host.read(s, 0).pendingRequestId).toBeNull()
  } finally {
    bridge.dispose()
    service.dispose()
  }
})

it('restores only provider process reservations and drops them at hibernation', () => {
  const host = createNativeSessionRepository(db)
  host.create(create)
  host.saveGuard(s, 1, JSON.stringify({ pid: 321, terminal: true, fingerprint: 'v' }))
  expect(host.recordedProcesses()).toEqual([])
  expect(host.recordedProcesses(true)).toEqual([{ id: s, pid: 321 }])
  host.saveGuard(s, 1, JSON.stringify({ pid: 123, fingerprint: 'v' }))
  host.recover()
  expect(host.recordedProcesses()).toEqual([{ id: s, pid: 123 }])
  host.saveGuard(s, 2, JSON.stringify({ fingerprint: 'v' }))
  expect(host.recordedProcesses()).toEqual([])
})

it('binds direct execution only to a trusted ordinary folder, never to an orchestrated task', () => {
  const host = createNativeSessionRepository(db)
  const direct = {
    id: s,
    workspaceId: 'w',
    agentType: 'agent',
    title: 'Session',
    identity: 'host/home',
    worktreeId: 'folder:w',
    direct: true as const,
    fingerprint: '0'.repeat(64),
  }
  expect(() => host.create(direct)).toThrow('trusted')
  db.exec("UPDATE workspaces SET trust_level='trusted' WHERE id='w'")
  expect(() => host.create({ ...direct, worktreeId: 'folder:other' })).toThrow('trusted')
  expect(() => host.create({ ...direct, taskId: 'task' })).toThrow('trusted')
  expect(() => host.create({ ...direct, worktreeId: 'wt' })).toThrow('trusted')
  expect(() => host.create({ ...direct, fingerprint: '' })).toThrow('folder binding')
  const session = host.create(direct)
  expect(session.direct).toBe(true)
  host.enqueue(s, session.epoch, 'op', 'hello')
  db.exec("UPDATE workspaces SET git_root='/a' WHERE id='w'")
  expect(() => host.claim(s, session.epoch)).toThrow('trusted')
  expect(host.get(s).queued).toBe(1)
})

it('closes withdrawn approvals immediately and checks deadlines even if timers are delayed', async () => {
  vi.useFakeTimers()
  const { bridge, service, host } = inbox()
  try {
    const first = bridge.ask({ id: 'first', text: 'withdrawn' })
    bridge.settled('first', 'rejected')
    expect(await first).toBe(false)
    const second = bridge.ask({ id: 'second', text: 'active' })
    bridge.settled('first', 'rejected')
    expect(host.read(s, 0).pendingRequestId).toBe('second')
    vi.setSystemTime(Date.now() + 61000)
    expect(() => bridge.reply('second', true, 'too-late')).toThrow()
    expect(await second).toBe(false)
    expect(host.read(s, 0).pendingRequestId).toBeNull()
  } finally {
    bridge.dispose()
    service.dispose()
    vi.useRealTimers()
  }
})
