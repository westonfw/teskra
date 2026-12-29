import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  mailDispatchInputSchema,
  mailDispatchSchema,
  mailReportSchema,
  type MailDispatch,
  type MailDispatchInput,
  type MailReport,
} from '@teskra/contracts'
import { nowIso } from './common'

const projection = `SELECT d.id,d.workspace_id AS workspaceId,d.task_id AS taskId,d.agent_type AS agentType,
  d.prompt,d.operation_id AS operationId,d.parent_id AS parentId,d.parent_attempt AS parentAttempt,
  d.attempt,d.depth,a.status,a.run_id AS runId,a.workflow_run_id AS workflowRunId,a.panel_id AS panelId,a.text
 FROM mail_dispatches d JOIN mail_attempts a ON d.id=a.dispatch_id AND d.attempt=a.attempt
 WHERE d.workspace_id=?`
function project(row: Record<string, unknown> | undefined): MailDispatch {
  if (!row) throw Error('Dispatch not found.')
  return mailDispatchSchema.parse(
    Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null)),
  )
}

// Only the claimed attempt may bind execution evidence. The workflow engine
// links its AgentRun through the persisted step result (not agent_runs.workflow_run_id).
export function createMailboxRepository(db: Database.Database) {
  const lookup = db.prepare<[string, string], Record<string, unknown>>(projection + ' AND d.id=?')
  const byOperation = db.prepare<[string, string], Record<string, unknown>>(
    projection + ' AND d.operation_id=?',
  )
  const list = db.prepare<[string], Record<string, unknown>>(
    projection + ' ORDER BY d.created_at DESC,d.id LIMIT 128',
  )
  const confirmed = db
    .prepare<[string], string>(
      `SELECT t.id FROM tasks t
    WHERE t.workspace_id=? AND t.archived_at IS NULL AND EXISTS (
      SELECT 1 FROM acceptance_criteria_sets s
      JOIN acceptance_criteria c ON c.criteria_set_id=s.id
      WHERE s.task_id=t.id AND s.status='confirmed'
    )`,
    )
    .pluck()
  const epoch = db.prepare<[], number>('SELECT epoch FROM native_session_host WHERE id=1').pluck()
  const host = epoch.get()
  function verifyHost() {
    if (!host || host !== epoch.get()) throw Error('Dispatch host changed.')
  }
  const get = (workspace: string, id: string) => project(lookup.get(workspace, id))
  const rootOf = (id: string) => {
    const row = db
      .prepare<[string], string>('SELECT root_id FROM mail_dispatches WHERE id=?')
      .pluck()
      .get(id)
    if (!row) throw Error('No dispatch root.')
    return row
  }
  function expect(workspace: string, id: string, attempt: number, status: MailDispatch['status']) {
    verifyHost()
    const job = get(workspace, id)
    if (job.attempt !== attempt || job.status !== status) throw Error('Stale dispatch attempt.')
    if (
      status === 'running' &&
      !db
        .prepare(
          `SELECT 1 FROM mail_attempts
      WHERE dispatch_id=? AND attempt=? AND epoch=?`,
        )
        .get(id, attempt, host)
    )
      throw Error('Dispatch host changed.')
    return job
  }
  const checkBudget = (root: string) => {
    const count = db
      .prepare<[string], number>(
        'SELECT COALESCE(SUM(attempt),0) FROM mail_dispatches WHERE root_id=?',
      )
      .pluck()
      .get(root)
    if (count === undefined || count >= 16) throw Error('Dispatch tree budget exhausted.')
  }
  const insert = db.prepare(
    "INSERT INTO mail_attempts(dispatch_id,attempt,status,created_at) VALUES (?,?,'queued',?)",
  )
  const source = db.prepare(`SELECT 1 FROM agent_runs r JOIN workflow_runs w ON w.task_id=r.task_id
    JOIN workflow_steps s ON s.workflow_run_id=w.id AND s.node_type='agent'
    JOIN worktrees wt ON wt.id=r.worktree_id AND wt.workspace_id=r.workspace_id AND wt.isolation='worktree'
    WHERE r.id=? AND w.id=? AND r.workspace_id=? AND r.task_id=? AND r.agent_type=?
      AND r.execution_mode='orchestrated' AND w.workflow_definition_id='dispatch'
      AND json_extract(s.result_json,'$.agentRunId')=r.id
      AND (?=0 OR (w.status='completed' AND r.status='completed' AND s.status='completed'))`)
  return {
    get,
    verifyHost,
    confirmedTasks(workspaceId: string) {
      return new Set(confirmed.all(workspaceId))
    },
    // The task, its criteria and the queued dispatch share one commit. A
    // replay must resolve the operation before allocating another task ID.
    withOperation(
      workspaceId: string,
      operationId: string,
      create: (previous: MailDispatch | undefined) => MailDispatch,
    ) {
      return db
        .transaction(() => {
          verifyHost()
          const row = byOperation.get(workspaceId, operationId)
          return create(row ? project(row) : undefined)
        })
        .immediate()
    },
    list(workspace: string) {
      return list.all(workspace).map(project)
    },
    dispatch(input: MailDispatchInput) {
      const job = mailDispatchInputSchema.parse(input)
      const {
        workspaceId: ws,
        operationId,
        taskId,
        agentType,
        prompt,
        parentId,
        parentAttempt,
      } = job
      return db
        .transaction(() => {
          verifyHost()
          const old = byOperation.get(ws, operationId)
          if (old) {
            const prev = project(old)
            if (
              prev.taskId !== taskId ||
              prev.agentType !== agentType ||
              prev.prompt !== prompt ||
              prev.parentId !== parentId ||
              prev.parentAttempt !== parentAttempt
            )
              throw Error('Conflicting dispatch operation.')
            return prev
          }
          if (
            !db
              .prepare('SELECT 1 FROM tasks WHERE id=? AND workspace_id=? AND archived_at IS NULL')
              .get(taskId, ws)
          )
            throw Error('Task not available for this workspace.')
          const parent =
            parentId && parentAttempt ? expect(ws, parentId, parentAttempt, 'running') : undefined
          const id = randomUUID()
          const depth = parent ? parent.depth + 1 : 0
          if (depth > 3) throw Error('Dispatch depth exhausted.')
          const root = parent ? rootOf(parent.id) : id
          checkBudget(root)
          db.prepare(
            `INSERT INTO mail_dispatches
          (id,workspace_id,task_id,agent_type,operation_id,prompt,parent_id,parent_attempt,root_id,depth,attempt,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,1,?)`,
          ).run(
            id,
            ws,
            taskId,
            agentType,
            operationId,
            prompt,
            parentId ?? null,
            parentAttempt ?? null,
            root,
            depth,
            nowIso(),
          )
          insert.run(id, 1, nowIso())
          return get(ws, id)
        })
        .immediate()
    },
    retry(ws: string, id: string, attempt: number) {
      return db
        .transaction(() => {
          const prev = expect(ws, id, attempt, 'failed')
          if (attempt >= 3) throw Error('Dispatch attempts exhausted.')
          if (prev.parentId && prev.parentAttempt)
            expect(ws, prev.parentId, prev.parentAttempt, 'running')
          if (
            db
              .prepare(
                `WITH RECURSIVE children(id) AS (
            SELECT id FROM mail_dispatches WHERE parent_id=?
            UNION ALL SELECT d.id FROM mail_dispatches d JOIN children c ON d.parent_id=c.id
          ) SELECT 1 FROM children c JOIN mail_attempts a ON c.id=a.dispatch_id
            WHERE a.status='running'`,
              )
              .get(id)
          )
            throw Error('A child dispatch is still running.')
          checkBudget(rootOf(id))
          db.prepare('UPDATE mail_dispatches SET attempt=attempt+1 WHERE id=?').run(id)
          insert.run(id, attempt + 1, nowIso())
          return get(ws, id)
        })
        .immediate()
    },
    claim(ws: string, id: string, attempt: number) {
      return db
        .transaction(() => {
          const job = expect(ws, id, attempt, 'queued')
          if (job.parentId && job.parentAttempt)
            expect(ws, job.parentId, job.parentAttempt, 'running')
          const active = db
            .prepare<[string], number>(
              `SELECT COUNT(*) FROM mail_attempts a
          JOIN mail_dispatches d ON d.id=a.dispatch_id WHERE d.workspace_id=? AND a.status='running'`,
            )
            .pluck()
            .get(ws)
          if (active === undefined || active >= 4) throw Error('Dispatch concurrency limit.')
          if (
            !db
              .prepare('SELECT 1 FROM tasks WHERE id=? AND workspace_id=? AND archived_at IS NULL')
              .get(job.taskId, ws)
          )
            throw Error('Task is no longer available.')
          db.prepare(
            "UPDATE mail_attempts SET status='running',epoch=? WHERE dispatch_id=? AND attempt=?",
          ).run(host, id, attempt)
          return get(ws, id)
        })
        .immediate()
    },
    bind(ws: string, id: string, attempt: number, runId: string, workflowRunId: string) {
      return db
        .transaction(() => {
          const job = expect(ws, id, attempt, 'running')
          if (job.runId || !source.get(runId, workflowRunId, ws, job.taskId, job.agentType, 0))
            throw Error('Workflow result did not match this dispatch.')
          db.prepare(
            'UPDATE mail_attempts SET run_id=?,workflow_run_id=? WHERE dispatch_id=? AND attempt=?',
          ).run(runId, workflowRunId, id, attempt)
          return get(ws, id)
        })
        .immediate()
    },
    report(ws: string, id: string, attempt: number, input: MailReport) {
      const report = mailReportSchema.parse(input)
      return db
        .transaction(() => {
          const job = expect(ws, id, attempt, 'running')
          if (
            report.runId !== undefined &&
            (job.runId !== report.runId || job.workflowRunId !== report.workflowRunId)
          )
            throw Error('Execution evidence changed.')
          const panel = report.panelId
            ? db
                .prepare(
                  `SELECT 1 FROM review_panels WHERE id=? AND task_id=?
            AND workflow_run_id=? AND status='completed' AND consensus='approve'
            AND json_extract(aggregate_json,'$.verdict')='pass'`,
                )
                .get(report.panelId, job.taskId, job.workflowRunId)
            : undefined
          if (
            report.status === 'completed' &&
            (!panel || !source.get(job.runId, job.workflowRunId, ws, job.taskId, job.agentType, 1))
          )
            throw Error('Completion requires current workflow and approved review.')
          db.prepare(
            `UPDATE mail_attempts SET status=?,text=?,panel_id=?,finished_at=?
          WHERE dispatch_id=? AND attempt=?`,
          ).run(report.status, report.text, report.panelId ?? null, nowIso(), id, attempt)
          // Unclaimed children can no longer start once the parent has settled.
          db.prepare(
            `UPDATE mail_attempts SET status='failed',text=?,finished_at=?
            WHERE status='queued' AND dispatch_id IN (
              SELECT id FROM mail_dispatches WHERE parent_id=? AND parent_attempt=?)`,
          ).run('上级任务已结束。', nowIso(), id, attempt)
          return get(ws, id)
        })
        .immediate()
    },
    // Startup fences old callbacks. Retrying always requires a user action and a new attempt.
    recover() {
      db.transaction(() => {
        verifyHost()
        db.prepare(
          `UPDATE mail_attempts SET status='failed',finished_at=?,text=?
        WHERE status='running' AND epoch<>?`,
        ).run(nowIso(), '宿主已重启，重试前请先核实原执行结果。', host)
        db.prepare(
          `UPDATE mail_attempts SET status='failed',text=?,finished_at=?
          WHERE status='queued' AND dispatch_id IN (
            SELECT id FROM mail_dispatches d JOIN mail_attempts a
            ON d.parent_id=a.dispatch_id AND d.parent_attempt=a.attempt WHERE a.status!='running')`,
        ).run('上级任务已结束。', nowIso())
      }).immediate()
    },
  }
}
