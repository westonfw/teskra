import { describe, expect, it } from 'vitest'
import type { ReviewPanelResult } from '@teskra/contracts'
import type { Handoff } from '../db/repositories/handoff-repository'
import {
  assessTestReviews,
  implementationTestFailure,
  reviewTestInstructions,
} from './test-strategy'

const createdAt = '2026-12-29T00:00:00.000Z'
const reviewers = ['one', 'two']
const panel: ReviewPanelResult = {
  panel: { id: 'panel', taskId: 'task', status: 'completed', createdAt },
  members: reviewers.map((id) => ({
    member: { id, runId: id, panelId: 'panel', agentId: id, verdict: 'approve', createdAt },
    findings: [],
  })),
}
function assess(second: unknown, result = panel, { degraded = false, withheld = false } = {}) {
  return assessTestReviews(
    {
      getByRunId(runId) {
        const row: Handoff = {
          id: runId,
          runId,
          type: 'review',
          parseStatus: runId === 'two' && degraded ? 'degraded' : 'ok',
          createdAt,
          payload: {
            runId,
            type: 'review',
            summary: 'Review',
            testVerification:
              runId === 'one' ? { runId: 'fix', verdict: 'pass', reason: 'checked' } : second,
          },
        }
        return { ok: true, data: row }
      },
    },
    result,
    reviewers,
    'fix',
    withheld,
  )
}
const vote = { runId: 'fix', verdict: 'pass', reason: 'verified' }
describe('independent verification of agent test evidence', () => {
  it('requires all reviewer runs to verify the current implementation', () => {
    expect(assess(vote)).toMatchObject({ data: { testVerdict: 'pass' } })
    for (const evidence of [
      undefined,
      { ...vote, runId: 'earlier' },
      { ...vote, verdict: 'unknown' },
    ]) {
      expect(assess(evidence)).toMatchObject({ data: { testVerdict: 'unknown' } })
    }
    const first = panel.members[0]!
    for (const members of [[], [first], [first, first]]) {
      expect(assess(vote, { ...panel, members })).toMatchObject({
        data: { testVerdict: 'unknown' },
      })
    }
  })
  it('rejects a structured degraded reviewer handoff even if the partial vote would pass', () => {
    expect(assess(vote, panel, { degraded: true })).toMatchObject({ data: { testVerdict: 'fail' } })
  })
  it('cannot approve oversized withheld evidence, but preserves a failure', () => {
    const { prompt, withheld } = reviewTestInstructions('fix', {
      type: 'implementation',
      runId: 'fix',
      summary: 'Done',
      testReport: {
        commands: Array.from({ length: 10 }, () => ({
          command: 'npm test',
          exitCode: 0,
          detail: 'x'.repeat(900),
        })),
        uncovered: [],
      },
    })
    expect(withheld).toBe(true)
    expect(prompt).not.toContain('npm test')
    expect(assess(vote, panel, { withheld })).toMatchObject({ data: { testVerdict: 'unknown' } })
    expect(assess({ ...vote, verdict: 'fail' }, panel, { withheld })).toMatchObject({
      data: { testVerdict: 'fail' },
    })
  })
  it('preserves explicit failure, with secrets removed from reasons and evidence', () => {
    const failed = assess({ ...vote, verdict: 'fail', reason: 'failed with ghp_testtoken' })
    expect(failed).toMatchObject({
      data: { testVerdict: 'fail', testReason: 'failed with [redacted]\nchecked' },
    })
    const { prompt } = reviewTestInstructions('fix', {
      type: 'implementation',
      runId: 'fix',
      summary: 'Done',
      testReport: {
        commands: [{ command: 'npm test ghp_testtoken', exitCode: 1, detail: 'failed' }],
        uncovered: [],
      },
    })
    expect(prompt).toContain('npm test [redacted]')
    expect(prompt).not.toContain('ghp_testtoken')
  })
})

describe('implementation test veto', () => {
  const row: Handoff = {
    id: 'id',
    runId: 'run',
    type: 'implementation',
    parseStatus: 'ok',
    createdAt,
    payload: {
      runId: 'run',
      type: 'implementation',
      summary: 'Done',
      testReport: {
        commands: [{ command: 'npm test', exitCode: 0, detail: 'success' }],
        uncovered: [],
      },
    },
  }
  const check = (fields: Record<string, unknown>) =>
    implementationTestFailure({ ...row, payload: { ...row.payload, ...fields } }, 'run')
  it('vetoes blockers, explicit failures and invalid structured handoffs', () => {
    for (const fields of [
      { runId: 'other' },
      { type: 'review' },
      { blockers: ['unresolved'] },
      { tests: [{ name: 'smoke', passed: false }] },
      { testVerification: { runId: 'run', verdict: 'fail', reason: 'failed' } },
      {
        testReport: {
          commands: [{ command: 'npm test', exitCode: 1, detail: 'failed' }],
          uncovered: [],
        },
      },
    ])
      expect(check(fields)).toBeTruthy()
    expect(implementationTestFailure({ ...row, parseStatus: 'degraded' }, 'run')).toBeTruthy()
    expect(implementationTestFailure({ ...row, type: 'blocker' }, 'run')).toBeTruthy()
    expect(
      implementationTestFailure(
        { ...row, parseStatus: 'missing', payload: { summary: 'terminal log' } },
        'run',
      ),
    ).toBeUndefined()
    expect(implementationTestFailure(null, 'run')).toBeUndefined()
  })
  it('compares only the latest exit code of a command reported as a final check', () => {
    const failed = { command: 'npm test', exitCode: 1 }
    expect(check({ commandsRun: [failed] })).toContain('不一致')
    expect(check({ commandsRun: [failed, { ...failed, exitCode: 0 }] })).toBeUndefined()
    expect(check({ commandsRun: [{ command: 'git status', exitCode: 1 }] })).toBeUndefined()
  })
})
