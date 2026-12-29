import type Database from 'better-sqlite3'
import { nowIso } from './common'

export interface WebJobRecord {
  id: string
  workspaceId: string
  operationId: string
  requestKey: string
  version: number
  payload: unknown
  createdAt: string
  updatedAt: string
}

type NewJob = Omit<WebJobRecord, 'version' | 'createdAt' | 'updatedAt'>
type Row = Omit<WebJobRecord, 'payload'> & { payloadJson: string }
const columns = `id, workspace_id AS workspaceId, operation_id AS operationId,
  request_key AS requestKey, version, payload_json AS payloadJson,
  created_at AS createdAt, updated_at AS updatedAt`

function project({ payloadJson, ...row }: Row): WebJobRecord {
  // The service validates the task/team payload before using its contents.
  return { ...row, payload: JSON.parse(payloadJson) as unknown }
}

export function createWebJobRepository(db: Database.Database) {
  const epoch = db.prepare<[], number>('SELECT epoch FROM native_session_host WHERE id=1').pluck()
  const host = epoch.get()
  const select = `SELECT ${columns} FROM web_jobs WHERE workspace_id=?`
  const byId = db.prepare<[string, string], Row>(select + ' AND id=?')
  const byOperation = db.prepare<[string, string], Row>(select + ' AND operation_id=?')
  const list = db.prepare<[string], Row>(select + ' ORDER BY created_at DESC, rowid DESC')
  const insert = db.prepare<unknown[], Row>(`INSERT INTO web_jobs
    (id,workspace_id,operation_id,request_key,version,payload_json,created_at,updated_at)
    VALUES (?,?,?,?,1,?,?,?) RETURNING ${columns}`)
  const update = db.prepare<unknown[], Row>(`UPDATE web_jobs SET
    version=version+1, payload_json=?, updated_at=?
    WHERE workspace_id=? AND id=? AND version=? RETURNING ${columns}`)

  // Also fences a service transaction that creates related tasks and criteria.
  function transaction<T>(fn: () => T): T {
    return db
      .transaction(() => {
        if (!host || epoch.get() !== host) throw new Error('Web job host changed.')
        return fn()
      })
      .immediate()
  }

  return {
    transaction,
    get(workspaceId: string, id: string) {
      const row = byId.get(workspaceId, id)
      return row ? project(row) : null
    },
    byOperation(workspaceId: string, operationId: string) {
      const row = byOperation.get(workspaceId, operationId)
      return row ? project(row) : null
    },
    list(workspaceId: string) {
      return list.all(workspaceId).map(project)
    },
    create({ id, workspaceId, operationId, requestKey, payload }: NewJob) {
      return transaction(() => {
        const at = nowIso()
        const row = insert.get(
          id,
          workspaceId,
          operationId,
          requestKey,
          JSON.stringify(payload),
          at,
          at,
        )
        if (!row) throw new Error('Web job not created.')
        return project(row)
      })
    },
    update(workspaceId: string, id: string, version: number, payload: unknown) {
      return transaction(() => {
        const row = update.get(JSON.stringify(payload), nowIso(), workspaceId, id, version)
        if (!row) throw new Error('Stale web job version.')
        return project(row)
      })
    },
  }
}
