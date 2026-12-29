import {
  workerHandoffSchema,
  type CriterionResult,
  type CriterionScoreRecord,
  type IpcResult,
} from '@teskra/contracts'
import { computeCriteriaReviewOutcome } from '@teskra/shared'

import type { ReviewPanelService } from '../agents/review-panel-service'
import type { CriteriaRepository } from '../db/repositories/criteria-repository'
import type { HandoffRepository } from '../db/repositories/handoff-repository'
import type { ReviewRepository } from '../db/repositories/review-repository'
import type { WorkflowStepExecution, WorkflowStepExecutor } from './workflow-engine'
import type { WorkflowRunStore } from './workflow-run-store'

/**
 * CriteriaGateStepExecutor (TASK-063) — resolves a workflow definition's
 * `criteria-gate` node automatically instead of parking it for an external
 * resolveStep: the gate evaluates the persisted criterion scores
 * (TASK-053/054, written by the ReviewCollector when the review panel
 * converged) against the run's anchored criteria set via
 * `computeCriteriaReviewOutcome`.
 *
 * Outcome mapping (WORKFLOW_CONDITION_OUTCOMES allows 'pass' | 'fail'):
 * 'pass' only when EVERY criterion of the anchored set scored 'pass'; a
 * required 'fail', an unreviewed criterion, or a missing criteria set all
 * yield 'fail' — an unverifiable gate never auto-passes. The full workflow's
 * gate sits behind a conditional `on: 'approve'` edge, so it runs only after
 * the review panel approved the round; the IterationController then folds the
 * gate's outcome into the round verdict.
 */

/** Latest score per criterion wins (scores are append-only per run). */
export function latestCriterionScores(
  scores: readonly { criterionId: string; result: CriterionResult; createdAt: string }[],
): { criterionId: string; result: CriterionResult }[] {
  const latest = new Map<string, { result: CriterionResult; createdAt: string }>()
  for (const score of scores) {
    const existing = latest.get(score.criterionId)
    if (existing === undefined || score.createdAt >= existing.createdAt) {
      latest.set(score.criterionId, { result: score.result, createdAt: score.createdAt })
    }
  }
  return [...latest.entries()].map(([criterionId, score]) => ({
    criterionId,
    result: score.result,
  }))
}

export type RoundScoreReader = (runId: string) => IpcResult<CriterionScoreRecord[]>

/**
 * ReviewCollector attributes every round's scores to the same worktree
 * owner. A task-wide latest score cannot prove that the reviewers in this
 * pass actually supplied a valid handoff. Use the same evidence for the
 * gate and the run summary, including when a cap advanced currentIteration.
 */
export function createRoundScoreReader(deps: {
  readonly runs: Pick<WorkflowRunStore, 'getRun'>
  readonly panels: Pick<ReviewPanelService, 'getPanel'>
  readonly handoffs: Pick<HandoffRepository, 'getByRunId'>
  readonly reviews: Pick<ReviewRepository, 'listScoresByTask'>
}): RoundScoreReader {
  return (runId) => {
    const empty = { ok: true as const, data: [] }
    const detail = deps.runs.getRun(runId)
    if (!detail.ok) return detail
    if (!detail.data?.run.taskId) return empty
    const { run, steps } = detail.data
    const iteration = steps.reduce((latest, step) => Math.max(latest, step.iteration), 0)
    const target = steps.find(
      (step) => step.iteration === 0 && step.nodeType === 'agent' && step.status !== 'skipped',
    )?.result?.['agentRunId']
    const panelId = steps.find(
      (step) =>
        step.iteration === iteration &&
        step.nodeType === 'review-panel' &&
        step.status === 'completed',
    )?.result?.['panelId']
    if (typeof panelId !== 'string' || typeof target !== 'string') return empty
    const found = deps.panels.getPanel(panelId)
    if (!found.ok) return found
    if (
      !found.data ||
      found.data.panel.workflowRunId !== runId ||
      found.data.panel.criteriaSetId !== run.criteriaSetId
    )
      return empty
    const { panel, members } = found.data
    if (panel.consensus === 'approve' && panel.aggregate?.verdict !== 'pass') return empty
    const stored = deps.reviews.listScoresByTask(detail.data.run.taskId)
    if (!stored.ok) return stored
    // Scores are upserted by (runId, criterionId), preserving the FIRST
    // createdAt. The current panel's handoff is the time boundary.
    const rows = stored.data
    const evidence = new Map<string, CriterionScoreRecord[]>()
    for (const { member } of members) {
      const record = deps.handoffs.getByRunId(member.runId)
      if (!record.ok) return record
      if (record.data?.parseStatus !== 'ok') return empty
      const parsed = workerHandoffSchema.safeParse(record.data.payload)
      if (
        !parsed.success ||
        parsed.data.runId !== member.runId ||
        parsed.data.type !== 'review' ||
        (parsed.data.targetRunId !== undefined && parsed.data.targetRunId !== target)
      )
        return empty
      const scoreRunId = parsed.data.targetRunId ?? member.runId
      const reported = new Map(
        parsed.data.criterionScores?.map((score) => [score.criterionId, score.result]),
      )
      for (const [id, result] of reported) {
        const row = rows.find(
          (row) => row.runId === scoreRunId && row.criterionId === id && row.result === result,
        )
        if (!row) continue
        const votes = evidence.get(id) ?? []
        votes.push(row)
        evidence.set(id, votes)
      }
    }
    // A later pass cannot override another reviewer's explicit failure.
    const selected: CriterionScoreRecord[] = []
    for (const votes of evidence.values()) {
      const verdict =
        votes.find((row) => row.result === 'fail') ??
        votes.find((row) => row.result === 'unknown') ??
        (votes.length === members.length ? votes[0] : undefined)
      if (verdict) selected.push(verdict)
    }
    return { ok: true, data: selected }
  }
}

export function createCriteriaGateStepExecutor(deps: {
  readonly reviews: Pick<ReviewRepository, 'listScoresByTask'>
  readonly roundScores?: RoundScoreReader
  readonly criteria: Pick<CriteriaRepository, 'listSetsByTask' | 'listCriteria'>
}): WorkflowStepExecutor {
  return {
    execute({ run, node }: WorkflowStepExecution) {
      if (node.type !== 'criteria-gate') {
        return Promise.resolve({
          outcome: 'failure',
          result: { error: 'criteria-gate executor received a non-criteria-gate node' },
        })
      }
      if (run.taskId === undefined) {
        // Scores attach to a Task's runs; a task-less run (ADR-0006) has
        // nothing to evaluate and never auto-passes.
        return Promise.resolve({
          outcome: 'fail',
          result: {
            criteriaOutcome: 'unknown',
            reason: 'A criteria-gate node requires a task-bound workflow run.',
          },
        })
      }

      // The gate evaluates the set the run is anchored to; fall back to the
      // task's currently confirmed set for runs created before anchoring.
      let setId = run.criteriaSetId
      if (setId === undefined) {
        const sets = deps.criteria.listSetsByTask(run.taskId)
        if (!sets.ok) {
          return Promise.resolve({ outcome: 'failure', result: { error: sets.error.message } })
        }
        setId = sets.data
          .filter((set) => set.status === 'confirmed')
          .sort((a, b) => b.version - a.version)[0]?.id
      }
      if (setId === undefined) {
        return Promise.resolve({
          outcome: 'fail',
          result: { criteriaOutcome: 'unknown', reason: 'The task has no confirmed criteria set.' },
        })
      }

      const criteria = deps.criteria.listCriteria(setId)
      if (!criteria.ok) {
        return Promise.resolve({ outcome: 'failure', result: { error: criteria.error.message } })
      }
      const scores = deps.roundScores?.(run.id) ?? deps.reviews.listScoresByTask(run.taskId)
      if (!scores.ok) {
        return Promise.resolve({ outcome: 'failure', result: { error: scores.error.message } })
      }
      const criterionIds = new Set(criteria.data.map((criterion) => criterion.id))
      const latest = latestCriterionScores(
        scores.data.filter((score) => criterionIds.has(score.criterionId)),
      )
      const outcome = computeCriteriaReviewOutcome(criteria.data, latest)
      return Promise.resolve({
        outcome: outcome === 'pass' ? 'pass' : 'fail',
        result: {
          criteriaOutcome: outcome,
          criteriaSetId: setId,
          scored: latest.length,
          total: criteria.data.length,
        },
      })
    },
  }
}
