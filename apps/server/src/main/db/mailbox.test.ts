import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMailbox } from '../native/mailbox'
import { createSessionStore } from '../native/session-store'
import { createMailboxRepository } from '@teskra/runtime/db/repositories/mailbox-repository'
import { migrateDatabase } from '@teskra/runtime/db/migrations'

let db: Database.Database
const at = '2026-12-28T00:00:00.000Z'
const task = {
  workspaceId: 'w',
  taskId: 't',
  operationId: 'op',
  agentType: 'agent',
  prompt: '实现',
}
const failure = { status: 'failed', text: '请核对工作树' } as const

beforeEach(() => {
  db = new Database(':memory:')
  db.pragma('foreign_keys=ON')
  expect(migrateDatabase(db).ok).toBe(true)
  db.exec(`
    INSERT INTO workspaces(id,name,runtime_kind,path,created_at,updated_at)
      VALUES ('w','a','windows','/a','${at}','${at}'),('x','b','windows','/b','${at}','${at}');
    INSERT INTO tasks(id,workspace_id,title,status,created_at,updated_at)
      VALUES ('t','w','Task','ready','${at}','${at}'),('u','x','Other','ready','${at}','${at}');
  `)
})
afterEach(() => db.close())

function evidence(n: number) {
  db.exec(`
    INSERT INTO worktrees(id,workspace_id,branch,base_branch,path,state,isolation,created_at,updated_at)
      VALUES ('wt${n}','w','branch${n}','main','/wt${n}','dirty','worktree','${at}','${at}');
    INSERT INTO agent_runs(id,task_id,workspace_id,worktree_id,agent_type,status,execution_mode,prompt,run_dir,created_at,updated_at)
      VALUES ('run${n}','t','w','wt${n}','agent','completed','orchestrated','实现','runs/run${n}','${at}','${at}');
    INSERT INTO workflow_runs(id,task_id,workflow_definition_id,definition_json,status,created_at)
      VALUES ('wf${n}','t','dispatch','{}','completed','${at}');
    INSERT INTO workflow_steps(id,workflow_run_id,node_id,node_type,status,result_json,created_at)
      VALUES ('step${n}','wf${n}','implement','agent','completed','{"agentRunId":"run${n}"}','${at}');
    INSERT INTO review_panels(id,task_id,workflow_run_id,status,consensus,aggregate_json,created_at)
      VALUES ('panel${n}','t','wf${n}','completed','approve','{"verdict":"pass"}','${at}');
    INSERT INTO artifacts(id,task_id,run_id,type,name,file_path,created_at)
      VALUES ('artifact${n}','t','run${n}','implementation','plan','runs/run${n}/artifacts/plan','${at}');
  `)
}

describe('persistent dispatch mailbox', () => {
  it('deduplicates commands, isolates workspaces, and fences superseded attempts and hosts', () => {
    const old = createMailboxRepository(db)
    const first = old.dispatch(task)
    const id = first.id
    expect(old.dispatch(task)).toEqual(first)
    expect(() => old.dispatch({ ...task, prompt: '不同' })).toThrow(/Conflicting/u)
    expect(() => old.dispatch({ ...task, operationId: 'x', taskId: 'u' })).toThrow(/workspace/u)
    expect(() => old.get('x', id)).toThrow()
    expect(old.list('x')).toEqual([])
    old.claim('w', id, 1)
    expect(() => old.claim('w', id, 1)).toThrow()
    const child = old.dispatch({ ...task, operationId: 'child', parentId: id, parentAttempt: 1 })
    createSessionStore(db).recover()
    const host = createMailboxRepository(db)
    host.recover()
    expect(host.get('w', id).status).toBe('failed')
    expect(host.get('w', child.id).status).toBe('failed')
    expect(() => old.retry('w', id, 1)).toThrow(/host/u)
    host.retry('w', id, 1)
    host.claim('w', id, 2)
    expect(() => old.report('w', id, 1, failure)).toThrow(/host/u)
    expect(() => host.report('w', id, 1, failure)).toThrow(/Stale/u)
    expect(() => host.report('x', id, 2, failure)).toThrow()
    host.report('w', id, 2, failure)
    host.retry('w', id, 2)
    host.claim('w', id, 3)
    host.report('w', id, 3, failure)
    expect(() => host.retry('w', id, 3)).toThrow(/exhausted/u)
  })

  it('caps recursive depth, per-workspace concurrency and total attempts per dispatch tree', () => {
    const m = createMailboxRepository(db)
    const root = m.dispatch(task)
    let parent = m.claim('w', root.id, 1)
    for (let i = 1; i <= 3; i++) {
      const job = m.dispatch({
        ...task,
        operationId: String(i),
        parentId: parent.id,
        parentAttempt: 1,
      })
      parent = m.claim('w', job.id, 1)
    }
    expect(() =>
      m.dispatch({ ...task, operationId: 'deep', parentId: parent.id, parentAttempt: 1 }),
    ).toThrow(/depth/u)
    const next = m.dispatch({ ...task, operationId: 'next' })
    expect(() => m.claim('w', next.id, 1)).toThrow(/concurrency/u)
    const other = m.dispatch({ ...task, workspaceId: 'x', taskId: 'u' })
    expect(m.claim('x', other.id, 1).status).toBe('running')
    for (let i = 4; i < 16; i++) {
      m.dispatch({ ...task, operationId: String(i), parentId: root.id, parentAttempt: 1 })
    }
    expect(() =>
      m.dispatch({ ...task, operationId: 'excess', parentId: root.id, parentAttempt: 1 }),
    ).toThrow(/budget/u)
    m.report('w', parent.id, 1, failure)
    expect(() => m.retry('w', parent.id, 1)).toThrow(/budget/u)
    m.report('w', root.id, 1, failure)
    expect(() => m.retry('w', root.id, 1)).toThrow(/child/u)
    expect(m.claim('w', next.id, 1).status).toBe('running')
  })

  it('refuses mismatched workflow steps, stale success, or reuse of the same run in a retry', () => {
    evidence(1)
    evidence(2)
    const m = createMailboxRepository(db)
    const { id } = m.dispatch(task)
    m.claim('w', id, 1)
    expect(() => m.bind('w', id, 1, 'run1', 'wf2')).toThrow()
    m.bind('w', id, 1, 'run1', 'wf1')
    const report = {
      status: 'completed',
      text: 'done',
      runId: 'run1',
      workflowRunId: 'wf1',
      panelId: 'panel1',
    } as const
    expect(() => m.report('w', id, 1, { ...report, panelId: 'panel2' })).toThrow()
    m.report('w', id, 1, failure)
    m.retry('w', id, 1)
    m.claim('w', id, 2)
    expect(() => m.bind('w', id, 2, 'run1', 'wf1')).toThrow()
    m.bind('w', id, 2, 'run2', 'wf2')
    expect(() => m.report('w', id, 1, report)).toThrow()
    expect(() => m.report('w', id, 2, report)).toThrow()
    expect(m.get('w', id)).toMatchObject({ status: 'running', attempt: 2, runId: 'run2' })
  })

  it('reviews each isolated worktree and gates against only its own scores and artifacts', async () => {
    let n = 0
    const set = { id: 'set', status: 'confirmed', taskId: 't', version: 1 }
    const criteria = [{ id: 'criterion', required: true, description: '通过测试' }]
    const dispatch = vi.fn(() => {
      n++
      evidence(n)
      return {
        ok: true,
        data: {
          agentRun: { id: 'run' + n, status: 'completed', worktreeId: 'wt' + n },
          run: { id: 'wf' + n, status: 'completed' },
          worktree: { id: 'wt' + n, workspaceId: 'w' },
          handoff: { runId: 'run' + n },
        },
      }
    })
    const startPanel = vi.fn(() => ({
      ok: true,
      data: {
        panel: {
          id: 'panel' + n,
          workflowRunId: 'wf' + n,
          taskId: 't',
          criteriaSetId: 'set',
          status: 'completed',
          consensus: 'approve',
          aggregate: { verdict: 'pass' },
        },
        members: [{ member: { panelId: 'panel' + n, runId: 'review' + n, verdict: 'approve' } }],
      },
    }))
    const runtime = {
      worktree: {
        validate: () => ({
          ok: true,
          data: { state: 'ready', id: 'wt' + n, workspaceId: 'w', runId: 'run' + n },
        }),
      },
      workflow: {
        dispatch,
        fullLaunchDefaults: () => ({ ok: true, data: { reviewers: ['reviewer'] } }),
      },
      review: {
        startPanel,
        listCriterionScores: () => ({
          ok: true,
          data: [
            {
              runId: n === 2 ? 'run1' : 'run' + n,
              criterionId: 'criterion',
              result: 'pass',
              createdAt: at,
            },
          ],
        }),
      },
      handoff: {
        get: ({ runId }: { runId: string }) => ({
          ok: true,
          data: {
            runId,
            parseStatus: 'ok',
            payload: {
              runId,
              type: 'review',
              summary: '测试通过',
              targetRunId: n === 3 ? 'run1' : 'run' + n,
              criterionScores: [{ criterionId: 'criterion', result: 'pass' }],
            },
          },
        }),
      },
      criteria: {
        listSets: () => ({ ok: true, data: [set] }),
        getSet: () => ({ ok: true, data: { set, criteria } }),
      },
    } as unknown as Parameters<typeof createMailbox>[1]
    const mailbox = createMailbox(db, runtime, { waitForRun: () => Promise.resolve() })
    for (const round of [1, 2]) {
      const { id } = mailbox.dispatch({ ...task, operationId: 'round' + round })
      const result = await mailbox.execute('w', id, 1)
      expect(() => mailbox.execute('w', id, 1)).toThrow(/Stale/u)
      expect(result).toMatchObject({
        status: round === 1 ? 'completed' : 'failed',
        runId: 'run' + round,
        panelId: 'panel' + round,
      })
      expect(dispatch).toHaveBeenLastCalledWith(
        expect.objectContaining({
          isolation: 'worktree',
          prompt: expect.stringContaining('通过测试'),
        }),
      )
      expect(startPanel).toHaveBeenLastCalledWith(
        expect.objectContaining({
          targetRunId: 'run' + round,
          targetWorktreeId: 'wt' + round,
          workflowRunId: 'wf' + round,
        }),
      )
    }
    expect(
      db
        .prepare(
          `SELECT a.file_path FROM mail_attempts m JOIN artifacts a ON a.run_id=m.run_id ORDER BY a.run_id`,
        )
        .pluck()
        .all(),
    ).toEqual(['runs/run1/artifacts/plan', 'runs/run2/artifacts/plan'])
    const stale = mailbox.dispatch({ ...task, operationId: 'stale' })
    expect(await mailbox.execute('w', stale.id, 1)).toMatchObject({
      status: 'failed',
      text: '评审交付记录的运行目标不匹配。',
    })
    set.status = 'draft'
    const { id } = mailbox.dispatch({ ...task, operationId: 'draft' })
    expect((await mailbox.execute('w', id, 1)).status).toBe('failed')
    expect(dispatch).toHaveBeenCalledTimes(3)
    expect(db.pragma('foreign_key_check')).toEqual([])
  })
})
