import type Database from 'better-sqlite3'
import { nowIso } from './common'

interface SavedProject {
  workspaceId: string
  kind: 'git' | 'folder'
  identity: string
  hidden: number
}

export function createWebProjectRepository(db: Database.Database) {
  const list = db.prepare<
    [],
    SavedProject
  >(`SELECT workspace_id AS workspaceId,kind,directory_identity AS identity,hidden
    FROM web_projects ORDER BY added_at,rowid`)
  const save =
    db.prepare(`INSERT INTO web_projects(workspace_id,kind,directory_identity,hidden,added_at)
    VALUES(?,?,?,0,?) ON CONFLICT(workspace_id) DO UPDATE SET
    kind=excluded.kind,directory_identity=excluded.directory_identity,hidden=0`)
  const hide = db.prepare('UPDATE web_projects SET hidden=? WHERE workspace_id=?')
  const remove = db.prepare('DELETE FROM web_projects WHERE workspace_id=?')
  return {
    list: () => list.all(),
    save(id: string, kind: SavedProject['kind'], identity: string) {
      save.run(id, kind, identity, nowIso())
    },
    hide(id: string, hidden: boolean) {
      hide.run(Number(hidden), id)
    },
    remove(id: string) {
      remove.run(id)
    },
    transaction<T>(body: () => T) {
      return db.transaction(body).immediate()
    },
  }
}
