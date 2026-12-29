import { z } from 'zod'
import type { AgentRun } from './agent'
import { ipcIdSchema as id } from './limits'
import { testStrategySchema, type WorkflowStep } from './workflow'
import { agentTestReportSchema } from './handoff'

const field = (size: number) => z.string().trim().min(1).max(size)
const agents = z
  .array(id)
  .min(1)
  .max(4)
  .refine((a) => new Set(a).size === a.length)
const criteria = z.array(field(500)).min(1).max(12)
export const webJobPartSchema = z.strictObject({
  title: field(160),
  instruction: field(4000),
  worker: id,
  criteria,
})
export type WebJobPart = z.infer<typeof webJobPartSchema>
export const webJobPlanSchema = z.array(webJobPartSchema).min(1).max(4)
export const webJobSpecSchema = z.strictObject({
  mode: z.enum(['task', 'team']),
  goal: field(4000),
  criteria: z.array(field(500)).max(12).default([]),
  workers: agents,
  reviewers: agents,
  leader: id.optional(),
  testStrategy: testStrategySchema.optional(),
  testCommand: field(1024)
    .refine((s) => !s.includes('\0') && !/[\r\n]/u.test(s))
    .optional(),
  maxRounds: z.int().min(1).max(3),
})
export type WebJobSpec = z.infer<typeof webJobSpecSchema>
const workspace = { workspaceId: id }
const job = { ...workspace, id }
const mutation = { ...job, version: z.int().positive() }
const index = z.int().min(0).max(3)
export const webJobRequests = {
  jobCreate: webJobSpecSchema
    .extend({ ...workspace, operationId: id })
    .refine(
      (s) =>
        s.testStrategy === undefined ||
        (s.testStrategy === 'command') === (s.testCommand !== undefined),
    )
    .refine((s) => (s.mode === 'task' ? s.workers.length === 1 && !s.leader : !!s.leader)),
  jobList: z.strictObject(workspace),
  jobActivity: z.strictObject(job),
  jobStart: z.strictObject({ ...mutation, parts: webJobPlanSchema }),
  jobCancel: z.strictObject(mutation),
  jobConfirmTests: z.strictObject({
    ...mutation,
    index: z.int().min(0).max(4),
    confirm: z.literal(true),
  }),
  jobDetail: z.strictObject({ ...job, index }),
  jobMerge: z.strictObject({ ...mutation, index, token: id, confirm: z.literal(true) }),
}
export interface WebJobStep extends Pick<
  WorkflowStep,
  'nodeId' | 'status' | 'iteration' | 'startedAt' | 'finishedAt'
> {
  note?: string
}
export const webJobTestSchema = agentTestReportSchema.extend({
  round: z.int().min(1),
  outcome: z.enum(['passed', 'failed', 'unverified', 'confirmed', 'skipped']),
  summary: z.string(),
})
export type WebJobTest = z.infer<typeof webJobTestSchema>
export interface WebJobItem extends WebJobPart {
  tests?: WebJobTest[]
  status:
    | 'needs_confirmation'
    | 'queued'
    | 'running'
    | 'passed'
    | 'failed'
    | 'cancelled'
    | 'merged'
    | 'conflict'
  taskId?: string
  runId?: string
  branch?: string
  baseBranch?: string
  rounds?: number
  message?: string
  steps: WebJobStep[]
}
export interface WebJob extends WebJobSpec {
  id: string
  workspaceId: string
  version: number
  createdAt: string
  updatedAt: string
  status:
    | 'integrating'
    | 'needs_confirmation'
    | 'planning'
    | 'planned'
    | 'running'
    | 'passed'
    | 'failed'
    | 'cancelled'
    | 'merged'
    | 'conflict'
  message?: string
  integration?: WebJobTest
  parts: WebJobItem[]
}
export interface WebJobDetail {
  branch: string
  baseBranch: string
  diff: string
  checks: { label: string; outcome: 'pass' | 'skipped' | 'failed'; reason?: string }[]
  scores: { description: string; result: string }[]
  token?: string
}
// Observations are informational. They never change a job version or authorize delivery.
export interface WebJobActivityEntry {
  at: string
  kind: 'progress' | 'tool' | 'notice' | 'warning'
  text: string
}
export interface WebJobActivityRun extends Pick<
  AgentRun,
  | 'agentType'
  | 'status'
  | 'queuedReason'
  | 'createdAt'
  | 'startedAt'
  | 'finishedAt'
  | 'lastOutputAt'
> {
  phase: 'planning' | 'implement' | 'fix' | 'review' | 'integrating'
  index?: number
  entries: WebJobActivityEntry[]
  alert?: string
}
export interface WebJobActivity {
  job: WebJob
  observedAt: string
  runs: WebJobActivityRun[]
}
export interface WebJobResponses {
  jobCreate: WebJob
  jobList: WebJob[]
  jobActivity: WebJobActivity
  jobStart: WebJob
  jobConfirmTests: WebJob
  jobCancel: WebJob
  jobDetail: WebJobDetail
  jobMerge: WebJob
}
