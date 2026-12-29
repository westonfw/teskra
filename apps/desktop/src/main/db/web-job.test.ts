import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runMigrations } from './migrate'
import { MIGRATIONS, migrateDatabase } from './migrations'
import { createWebJobRepository } from './repositories/web-job-repository'

const input = {
  id: 'job',
  workspaceId: 'a',
  operationId: 'start',
  requestKey: 'original',
  payload: { mode: 'team', tasks: [{ taskId: 't', status: 'queued' }] },
}
let db: Database.Database

beforeEach(() => {
  db = new Database(':memory:')
  db.pragma('foreign_keys=ON')
  expect(
    runMigrations(
      db,
      MIGRATIONS.filter((m) => m.version <= 23),
    ).ok,
  ).toBe(true)
  db.exec(`
    INSERT INTO workspaces(id,name,runtime_kind,path,created_at,updated_at)
      VALUES ('a','A','windows','/a','2026-12-29','2026-12-29'),
             ('b','B','windows','/b','2026-12-29','2026-12-29');`)
  expect(migrateDatabase(db)).toMatchObject({
    ok: true,
    data: { fromVersion: 23, applied: [24, 25] },
  })
})

afterEach(() => db.close())

describe('Web job storage', () => {
  it('scopes operation IDs, reads and retention to a single workspace', () => {
    const jobs = createWebJobRepository(db)
    const first = jobs.create(input)
    expect(first).toMatchObject({ ...input, version: 1, updatedAt: first.createdAt })
    expect(jobs.byOperation('a', 'start')).toEqual(first)
    expect(jobs.byOperation('b', 'start')).toBeNull()
    expect(jobs.get('b', first.id)).toBeNull()
    expect(() => jobs.create({ ...input, id: 'duplicate' })).toThrow(/UNIQUE/)
    const second = jobs.create({ ...input, id: 'other', workspaceId: 'b' })
    db.prepare('DELETE FROM workspaces WHERE id=?').run('a')
    expect(jobs.list('a')).toEqual([])
    expect(jobs.list('b')).toEqual([second])
  })

  it('rejects stale updates without changing operation identity or workspace', () => {
    const jobs = createWebJobRepository(db)
    const first = jobs.create(input)
    const payload = { tasks: [{ taskId: 't', status: 'running' }] }
    const changed = jobs.update('a', first.id, first.version, payload)
    expect(changed).toMatchObject({ ...input, createdAt: first.createdAt, version: 2, payload })
    expect(() => jobs.update('a', first.id, 1, {})).toThrow(/Stale/)
    expect(() => jobs.update('b', first.id, 2, {})).toThrow(/Stale/)
    expect(jobs.byOperation('a', 'start')).toEqual(changed)
  })

  it('rolls back a whole submission including nested writes on failure', () => {
    const jobs = createWebJobRepository(db)
    expect(() =>
      jobs.transaction(() => {
        jobs.create(input)
        jobs.update('a', input.id, 1, {})
        throw new Error('Injected failure')
      }),
    ).toThrow(/Injected failure/)
    expect(jobs.byOperation('a', 'start')).toBeNull()
    expect(() =>
      db
        .prepare(
          `INSERT INTO web_jobs
      VALUES ('bad','a','start','key',1,'not-json','now','now')`,
        )
        .run(),
    ).toThrow(/CHECK/)
  })

  it('keeps the full reconciliation history and fences the previous host on restart', () => {
    const jobs = createWebJobRepository(db)
    jobs.transaction(() => {
      for (let i = 0; i < 130; i++) {
        jobs.create({ ...input, id: String(i), operationId: 'op-' + String(i) })
      }
    })
    db.exec('UPDATE native_session_host SET epoch=epoch+1 WHERE id=1')
    expect(() => jobs.create(input)).toThrow(/host changed/)
    expect(() => jobs.update('a', '0', 1, {})).toThrow(/host changed/)
    const current = createWebJobRepository(db)
    const history = current.list('a')
    expect(history).toHaveLength(130)
    expect(history[0]?.id).toBe('129')
    expect(history.at(-1)?.id).toBe('0')
    expect(current.update('a', '0', 1, { status: 'interrupted' }).version).toBe(2)
  })
})
