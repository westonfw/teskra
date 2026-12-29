import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  IPC_TEXT_MAX,
  ipcIdSchema,
  ipcTextSchema,
  nativePageSchema,
  nativeSessionSchema,
  type NativeEvent,
  type NativePage,
  type NativeSession,
} from '@teskra/contracts'
import { nowIso } from './common'

const MAX_EVENTS = 1024
const PAGE_BYTES = 512 * 1024
const PAGE_SIZE = 128
const QUEUE_SIZE = 64

type CreateSession = Pick<
  NativeSession,
  | 'id'
  | 'workspaceId'
  | 'worktreeId'
  | 'taskId'
  | 'agentType'
  | 'model'
  | 'accountProfileId'
  | 'title'
> & { identity: string; emptyOperationId?: string } & (
    { direct: true; fingerprint: string } | { direct?: undefined }
  )
type Outcome = 'completed' | 'interrupted' | 'failed' | 'uncertain'
type Delivery = 'accepted' | 'rejected' | 'uncertain'
interface Receipt {
  kind: string
  text: string
  turnId: string | null
  status: string
}
interface Binding {
  identity: string
  pendingRequestId: string | null
}

const projection = `
 SELECT s.id, s.workspace_id AS workspaceId, s.worktree_id AS worktreeId,
   s.task_id AS taskId, s.agent_type AS agentType, s.model, s.account_profile_id AS accountProfileId,
   s.provider_session_id AS providerSessionId, h.epoch, s.title, s.status, s.seq,
   EXISTS(SELECT 1 FROM worktrees w WHERE w.id=s.worktree_id
          AND w.workspace_id=s.workspace_id AND w.run_id=s.id AND w.state='merged') AS merged,
   t.id AS turnId, (SELECT COUNT(*) FROM native_operations o
       WHERE o.session_id=s.id AND o.status='queued') AS queued
 FROM native_sessions s CROSS JOIN native_session_host h
 LEFT JOIN native_turns t ON t.session_id=s.id AND t.status='working'`

// native_sessions.worktree_id is an opaque resource key. Folder sessions
// share one key per workspace and never create a Git worktree record.
export function folderResource(workspaceId: string) {
  return 'folder:' + workspaceId
}

function project(row: Record<string, unknown>): NativeSession {
  const { accountProfileId, taskId, model, providerSessionId, merged, ...fields } = row
  return nativeSessionSchema.parse({
    ...fields,
    ...(merged === 1 && { merged: true }),
    ...(row.worktreeId === folderResource(String(row.workspaceId)) && { direct: true }),
    accountProfileId: accountProfileId ?? undefined,
    taskId: taskId ?? undefined,
    model: model ?? undefined,
    providerSessionId: providerSessionId ?? undefined,
  })
}

function ensure(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

// All writes run synchronously under BEGIN IMMEDIATE, including their preconditions.
// This internal exception boundary rolls back on any conflict. The Runtime returns
// IpcResult at its public boundary, never passing SQL errors to a client.
export function createNativeSessionRepository(db: Database.Database) {
  const epochStmt = db
    .prepare<[], number>('SELECT epoch FROM native_session_host WHERE id=1')
    .pluck()
  let hostEpoch = epochStmt.get()
  const lookup = db.prepare<[string], Record<string, unknown>>(projection + ' WHERE s.id=?')
  const list = db.prepare<[string, number], Record<string, unknown>>(
    projection +
      ` WHERE s.workspace_id=? AND (? OR NOT EXISTS (
      SELECT 1 FROM worktrees w WHERE w.id=s.worktree_id AND w.archived_at IS NOT NULL
    )) ORDER BY s.created_at DESC,s.id`,
  )
  const binding = db.prepare<[string], Binding>(
    'SELECT identity, pending_request_id AS pendingRequestId FROM native_sessions WHERE id=?',
  )
  const worktree = db.prepare(`SELECT 1 FROM worktrees WHERE id=? AND workspace_id=?
     AND state IN ('ready','dirty') AND archived_at IS NULL`)
  const folder = db.prepare(`SELECT 1 FROM workspaces WHERE id=? AND git_root IS NULL
     AND trust_level='trusted'`)
  const account = db.prepare(
    'SELECT 1 FROM agent_account_profiles WHERE id=? AND agent_id=? AND enabled=1',
  )
  const receipt = db.prepare<[string, string], Receipt>(
    'SELECT kind, text, turn_id AS turnId, status FROM native_operations WHERE session_id=? AND operation_id=?',
  )
  const record = db.prepare(`INSERT INTO native_operations
    (session_id,operation_id,epoch,seq,kind,text,turn_id,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
  const advance = db
    .prepare<[string], number>('UPDATE native_sessions SET seq=seq+1 WHERE id=? RETURNING seq')
    .pluck()
  const appendEvent = db.prepare(`INSERT INTO native_events
    (session_id,seq,kind,text,turn_id,request_id,created_at) VALUES (?,?,?,?,?,?,?)`)
  const trim = db.prepare('DELETE FROM native_events WHERE session_id=? AND seq<=?')
  const events = db.prepare<[string, number, number], NativeEvent & { requestId: string | null }>(`
    SELECT seq,kind,text,turn_id AS turnId,request_id AS requestId FROM native_events
    WHERE session_id=? AND seq>? ORDER BY seq LIMIT ?`)
  const queued = db.prepare<[string], { operationId: string; text: string }>(`
    SELECT operation_id AS operationId,text FROM native_operations
    WHERE session_id=? AND status='queued' ORDER BY seq`)

  function get(id: string): NativeSession {
    const row = lookup.get(id)
    ensure(row, 'Session not found.')
    return project(row)
  }
  function guardHost() {
    ensure(hostEpoch !== undefined && epochStmt.get() === hostEpoch, 'Host ownership expired.')
  }
  function target(session: NativeSession, turnId: string) {
    ensure(session.status === 'working' && session.turnId === turnId, 'Turn is no longer active.')
  }
  function checkResources(session: NativeSession | CreateSession) {
    if (session.direct) {
      ensure(
        session.worktreeId === folderResource(session.workspaceId) &&
          session.taskId === undefined &&
          folder.get(session.workspaceId),
        'Direct access requires a trusted non-Git folder without an orchestrated task.',
      )
    } else {
      ensure(
        !session.worktreeId.startsWith('folder:') &&
          worktree.get(session.worktreeId, session.workspaceId),
        'Worktree is unavailable for this workspace.',
      )
    }
    if (session.accountProfileId !== undefined)
      ensure(
        account.get(session.accountProfileId, session.agentType),
        'Account is unavailable for this agent.',
      )
  }
  function mutate<T>(id: string, epoch: number, fn: (session: NativeSession) => T) {
    return db
      .transaction(() => {
        guardHost()
        const session = get(id)
        ensure(session.epoch === epoch, 'Session epoch expired.')
        return fn(session)
      })
      .immediate()
  }

  function emit(id: string, turn: string | null, kind: string, text: string, requestId?: string) {
    ipcIdSchema.parse(kind)
    if (requestId !== undefined) ipcIdSchema.parse(requestId)
    ipcTextSchema.parse(text)
    const seq = advance.get(id)
    ensure(seq, 'Missing session sequence.')
    appendEvent.run(id, seq, kind, text, turn, requestId ?? null, nowIso())
    if (seq > MAX_EVENTS) trim.run(id, seq - MAX_EVENTS)
    return seq
  }

  function seen(id: string, op: string, kind: string, text: string, turn?: string) {
    ipcIdSchema.parse(op)
    ipcTextSchema.parse(text)
    const old = receipt.get(id, op)
    if (!old) return false
    ensure(
      old.kind === kind && old.text === text && (turn === undefined || turn === old.turnId),
      'Operation ID reused with a different payload.',
    )
    return true
  }

  function closeTurn(id: string, turn: string, status: Outcome, text: string) {
    db.prepare('UPDATE native_turns SET status=?,finished_at=? WHERE session_id=? AND id=?').run(
      status,
      nowIso(),
      id,
      turn,
    )
    const state = status === 'completed' ? 'idle' : status === 'uncertain' ? 'uncertain' : 'paused'
    db.prepare('UPDATE native_sessions SET status=?,pending_request_id=NULL WHERE id=?').run(
      state,
      id,
    )
    // Keep evidence of commands whose transport acknowledgement raced the final event.
    db.prepare(
      `UPDATE native_operations SET status='uncertain'
      WHERE session_id=? AND turn_id=? AND status='sending'`,
    ).run(id, turn)
    emit(id, turn, status, text)
  }

  const read = db.transaction((id: string, after: number): NativePage => {
    z.int().nonnegative().parse(after)
    const session = get(id)
    const floor = Math.max(0, session.seq - MAX_EVENTS)
    const reset = after < floor || after > session.seq
    let nextSeq = reset ? floor : after
    let bytes = 0
    const page: NativeEvent[] = []
    for (const row of events.iterate(id, nextSeq, PAGE_SIZE)) {
      bytes += Buffer.byteLength(row.text)
      if (bytes > PAGE_BYTES) break
      page.push({ ...row, requestId: row.requestId ?? undefined })
      nextSeq = row.seq
    }
    return nativePageSchema.parse({
      session,
      reset,
      events: page,
      nextSeq,
      hasMore: nextSeq < session.seq,
      queuedMessages: queued.all(id),
      pendingRequestId: binding.get(id)?.pendingRequestId ?? null,
    })
  })

  return {
    get,
    list(workspaceId: string, includeArchived = true) {
      return list.all(workspaceId, Number(includeArchived)).map(project)
    },
    read(id: string, after: number) {
      return read(id, after)
    },
    create(input: CreateSession): NativeSession {
      return db
        .transaction(() => {
          guardHost()
          ipcTextSchema.refine((v) => v.trim().length > 0).parse(input.identity)
          checkResources(input)
          if (input.taskId !== undefined)
            ensure(
              db
                .prepare('SELECT 1 FROM tasks WHERE id=? AND workspace_id=?')
                .get(input.taskId, input.workspaceId),
              'Task does not belong to the workspace.',
            )
          if (input.direct)
            ensure(
              input.emptyOperationId === undefined && /^[0-9a-f]{64}$/.test(input.fingerprint),
              'Invalid folder binding.',
            )
          db.prepare(
            `INSERT INTO native_sessions
          (id,workspace_id,worktree_id,task_id,account_profile_id,agent_type,model,title,identity,guard_json,status,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,'idle',?)`,
          ).run(
            input.id,
            input.workspaceId,
            input.worktreeId,
            input.taskId ?? null,
            input.accountProfileId ?? null,
            input.agentType,
            input.model ?? null,
            input.title,
            input.identity,
            input.direct ? JSON.stringify({ fingerprint: input.fingerprint }) : null,
            nowIso(),
          )
          if (input.emptyOperationId !== undefined) {
            ipcIdSchema.parse(input.emptyOperationId)
            record.run(
              input.id,
              input.emptyOperationId,
              hostEpoch,
              0,
              'empty',
              input.title,
              null,
              'accepted',
              nowIso(),
            )
          }
          return get(input.id)
        })
        .immediate()
    },
    createdEmpty(id: string, operationId: string, title: string) {
      return seen(id, operationId, 'empty', title)
    },
    verify(id: string, identity: string) {
      guardHost()
      ensure(binding.get(id)?.identity === identity, 'Session identity mismatch.')
      checkResources(get(id))
    },
    recordedProcesses(includeTerminals = false) {
      guardHost()
      return db
        .prepare<[number], { id: string; pid: number }>(
          `
        SELECT id,json_extract(guard_json,'$.pid') AS pid FROM native_sessions
        WHERE json_type(guard_json,'$.pid')='integer' AND json_extract(guard_json,'$.pid')>0
        AND (? OR json_extract(guard_json,'$.terminal') IS NOT 1)`,
        )
        .all(Number(includeTerminals))
    },
    guard(id: string): string | null {
      const value = db
        .prepare<[string], string | null>('SELECT guard_json FROM native_sessions WHERE id=?')
        .pluck()
        .get(id)
      ensure(value !== undefined, 'Session not found.')
      if (value !== null) z.json().parse(JSON.parse(value))
      return value
    },
    saveGuard(id: string, epoch: number, json: string) {
      mutate(id, epoch, () => {
        z.json().parse(JSON.parse(json))
        db.prepare('UPDATE native_sessions SET guard_json=? WHERE id=?').run(json, id)
      })
    },
    recover() {
      hostEpoch = db
        .transaction(() => {
          guardHost()
          db.prepare('UPDATE native_session_host SET epoch=epoch+1 WHERE id=1').run()
          const active = db
            .prepare<[], { id: string; session: string }>(
              "SELECT id, session_id AS session FROM native_turns WHERE status='working'",
            )
            .all()
          for (const turn of active)
            closeTurn(
              turn.session,
              turn.id,
              'uncertain',
              '宿主重启，需核实上一轮的投递与执行结果。',
            )
          return epochStmt.get()
        })
        .immediate()
    },
    enqueue(id: string, epoch: number, operationId: string, text: string) {
      mutate(id, epoch, (s) => {
        if (seen(id, operationId, 'send', text)) return
        ensure(text.trim().length, 'Empty message.')
        const size = queued
          .all(id)
          .reduce((n, item) => n + Buffer.byteLength(item.text), Buffer.byteLength(text))
        ensure(s.queued < QUEUE_SIZE && size <= PAGE_BYTES, 'Session queue full.')
        const seq = emit(id, null, 'queued', text)
        record.run(id, operationId, epoch, seq, 'send', text, null, 'queued', nowIso())
      })
    },
    claim(id: string, epoch: number) {
      return mutate(id, epoch, (s) => {
        if (s.status !== 'idle' || !s.queued) return null
        checkResources(s)
        const head = queued.get(id)
        ensure(head, 'Missing queued operation.')
        const turnId = randomUUID()
        db.prepare(
          "INSERT INTO native_turns(id,session_id,status,started_at) VALUES (?,?,'working',?)",
        ).run(turnId, id, nowIso())
        db.prepare("UPDATE native_sessions SET status='working' WHERE id=?").run(id)
        db.prepare(
          `UPDATE native_operations SET turn_id=?, status='sending'
          WHERE session_id=? AND operation_id=?`,
        ).run(turnId, id, head.operationId)
        emit(id, turnId, 'user', head.text)
        return { turnId, text: head.text, operationId: head.operationId }
      })
    },
    accept(id: string, epoch: number, turnId: string, providerSessionId: string) {
      mutate(id, epoch, (s) => {
        target(s, turnId)
        ipcIdSchema.parse(providerSessionId)
        ensure(
          s.providerSessionId === undefined || s.providerSessionId === providerSessionId,
          'Provider session mismatch.',
        )
        db.prepare('UPDATE native_sessions SET provider_session_id=? WHERE id=?').run(
          providerSessionId,
          id,
        )
        const updated = db
          .prepare(
            `UPDATE native_operations SET status='accepted'
          WHERE session_id=? AND turn_id=? AND kind='send' AND status='sending'`,
          )
          .run(id, turnId)
        if (updated.changes) emit(id, turnId, 'accepted', '提供方已接收。')
      })
    },
    append(
      id: string,
      epoch: number,
      turnId: string,
      kind: string,
      text: string,
      requestId?: string,
    ) {
      mutate(id, epoch, (s) => {
        target(s, turnId)
        if (kind === 'approval' || kind === 'answered') {
          ipcIdSchema.parse(requestId)
          const active = binding.get(id)?.pendingRequestId
          ensure(
            kind === 'approval' ? active === null : active === requestId,
            'Request is no longer current.',
          )
          db.prepare('UPDATE native_sessions SET pending_request_id=? WHERE id=?').run(
            kind === 'approval' ? requestId : null,
            id,
          )
        }
        // Split oversized provider output without separating a UTF-16 surrogate pair.
        while (text.length > IPC_TEXT_MAX) {
          const n = IPC_TEXT_MAX - (text.charCodeAt(IPC_TEXT_MAX - 1) >> 10 === 0x36 ? 1 : 0)
          emit(id, turnId, kind, text.slice(0, n), requestId)
          text = text.slice(n)
        }
        emit(id, turnId, kind, text, requestId)
      })
    },
    finish(id: string, epoch: number, turnId: string, status: Outcome, text: string) {
      mutate(id, epoch, (s) => {
        target(s, turnId)
        closeTurn(id, turnId, status, text)
      })
    },
    pause(id: string, epoch: number, message: string) {
      mutate(id, epoch, (s) => {
        ensure(s.status === 'idle', 'Session is busy.')
        db.prepare("UPDATE native_sessions SET status='paused' WHERE id=?").run(id)
        emit(id, null, 'failed', message)
      })
    },
    resume(id: string, epoch: number, operationId?: string, fingerprint?: string) {
      mutate(id, epoch, (s) => {
        if (operationId && seen(id, operationId, 'resume', '')) return
        ensure(s.status === 'paused' || s.status === 'uncertain', 'Session is not paused.')
        checkResources(s)
        db.prepare("UPDATE native_sessions SET status='idle' WHERE id=?").run(id)
        if (fingerprint)
          db.prepare('UPDATE native_sessions SET guard_json=? WHERE id=?').run(
            JSON.stringify({ fingerprint }),
            id,
          )
        const seq = emit(id, null, 'resumed', '恢复队列，不重发上一轮。')
        if (operationId)
          record.run(id, operationId, epoch, seq, 'resume', '', null, 'accepted', nowIso())
      })
    },
    reserve(
      id: string,
      epoch: number,
      turnId: string,
      operationId: string,
      kind: string,
      text: string,
    ) {
      return mutate(id, epoch, (s) => {
        ensure(kind !== 'send', 'Use enqueue for messages.')
        if (seen(id, operationId, kind, text, turnId)) return false
        target(s, turnId)
        const seq = emit(id, turnId, 'sending', kind)
        record.run(id, operationId, epoch, seq, kind, text, turnId, 'sending', nowIso())
        return true
      })
    },
    settle(
      id: string,
      epoch: number,
      turnId: string,
      operationId: string,
      status: Delivery,
      text: string,
    ) {
      mutate(id, epoch, () => {
        const prior = receipt.get(id, operationId)
        ensure(
          prior && prior.kind !== 'send' && prior.turnId === turnId,
          'Unknown operation for turn.',
        )
        if (prior.status === status) return
        ensure(
          prior.status === 'sending' || prior.status === 'uncertain',
          'Delivery is already final.',
        )
        db.prepare(
          'UPDATE native_operations SET status=? WHERE session_id=? AND operation_id=?',
        ).run(status, id, operationId)
        emit(id, turnId, status === 'accepted' ? prior.kind : prior.kind + '_' + status, text)
      })
    },
    associateRun(id: string, epoch: number, turnId: string, runId: string) {
      mutate(id, epoch, (s) => {
        const match = db
          .prepare(
            `SELECT 1 FROM agent_runs WHERE id=? AND workspace_id=? AND worktree_id=?
          AND task_id IS ?`,
          )
          .get(runId, s.workspaceId, s.worktreeId, s.taskId ?? null)
        ensure(match, 'Run does not belong to this session.')
        ensure(
          db
            .prepare(
              `UPDATE native_turns SET run_id=? WHERE id=? AND session_id=?
          AND (run_id IS NULL OR run_id=?)`,
            )
            .run(runId, turnId, id, runId).changes,
          'Turn already linked or missing.',
        )
      })
    },
  }
}
