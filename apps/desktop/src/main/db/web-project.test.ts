import Database from 'better-sqlite3'
import { expect, it, onTestFinished } from 'vitest'
import { runMigrations } from './migrate'
import { MIGRATIONS, migrateDatabase } from './migrations'
import { createWebProjectRepository } from './repositories/web-project-repository'

it('upgrades 024 without exposing desktop workspaces and rolls back a rejected batch', () => {
  const db = new Database(':memory:')
  onTestFinished(() => {
    db.close()
  })
  db.pragma('foreign_keys=ON')
  expect(
    runMigrations(
      db,
      MIGRATIONS.filter((m) => m.version <= 24),
    ).ok,
  ).toBe(true)
  db.exec(`INSERT INTO workspaces(id,name,runtime_kind,path,created_at,updated_at,trust_level)
 VALUES ('a','A','windows','/a','2026-12-29','2026-12-29','trusted')`)
  expect(migrateDatabase(db)).toMatchObject({ ok: true, data: { fromVersion: 24, applied: [25] } })
  const repo = createWebProjectRepository(db)
  expect(repo.list()).toEqual([])
  expect(() =>
    repo.transaction(() => {
      repo.save('a', 'git', 'one')
      repo.save('unknown', 'folder', 'two')
    }),
  ).toThrow()
  expect(repo.list()).toEqual([])
  repo.save('a', 'git', 'one')
  repo.hide('a', true)
  expect(repo.list()).toEqual([{ workspaceId: 'a', kind: 'git', identity: 'one', hidden: 1 }])
  repo.save('a', 'git', 'two')
  expect(repo.list()).toEqual([{ workspaceId: 'a', kind: 'git', identity: 'two', hidden: 0 }])
  repo.remove('a')
  expect(repo.list()).toEqual([])
  repo.save('a', 'git', 'two')
  db.exec("DELETE FROM workspaces WHERE id='a'")
  expect(repo.list()).toEqual([])
})
