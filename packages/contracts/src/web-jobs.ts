import { z } from 'zod'
import { ipcIdSchema as id } from './limits'
import type { WorkflowStep } from './workflow'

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
  criteria,
  workers: agents,
  reviewers: agents,
  leader: id.optional(),
  testCommand: field(1024).refine((s) => !s.includes('\0') && !/[\r\n]/u.test(s)),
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
    .refine((s) => (s.mode === 'task' ? s.workers.length === 1 && !s.leader : !!s.leader)),
  jobList: z.strictObject(workspace),
  jobStart: z.strictObject({ ...mutation, parts: webJobPlanSchema }),
  jobCancel: z.strictObject(mutation),
  jobDetail: z.strictObject({ ...job, index }),
  jobMerge: z.strictObject({ ...mutation, index, token: id, confirm: z.literal(true) }),
}
export interface WebJobStep extends Pick<WorkflowStep, 'nodeId' | 'status' | 'iteration'> {
  note?: string
}
export interface WebJobItem extends WebJobPart {
  status: 'queued' | 'running' | 'passed' | 'failed' | 'cancelled' | 'merged' | 'conflict'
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
    'planning' | 'planned' | 'running' | 'passed' | 'failed' | 'cancelled' | 'merged' | 'conflict'
  message?: string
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
export interface WebJobResponses {
  jobCreate: WebJob
  jobList: WebJob[]
  jobStart: WebJob
  jobCancel: WebJob
  jobDetail: WebJobDetail
  jobMerge: WebJob
}
