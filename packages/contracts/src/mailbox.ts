import { z } from 'zod'
import { ipcIdSchema, ipcTextSchema } from './limits'

const attempt = z.int().positive()
const input = {
  workspaceId: ipcIdSchema,
  taskId: ipcIdSchema,
  agentType: ipcIdSchema,
  operationId: ipcIdSchema,
  prompt: ipcTextSchema.refine((s) => s.trim().length > 0),
  parentId: ipcIdSchema.optional(),
  parentAttempt: attempt.optional(),
}

export const mailDispatchInputSchema = z
  .strictObject(input)
  .refine(
    (v) => (v.parentId === undefined) === (v.parentAttempt === undefined),
    'Parent and attempt must be supplied together.',
  )
export type MailDispatchInput = z.infer<typeof mailDispatchInputSchema>

const source = {
  runId: ipcIdSchema.optional(),
  workflowRunId: ipcIdSchema.optional(),
  panelId: ipcIdSchema.optional(),
}

export const mailReportSchema = z
  .strictObject({
    ...source,
    status: z.enum(['completed', 'failed']),
    text: ipcTextSchema,
  })
  .refine(
    (v) =>
      (v.runId !== undefined && v.workflowRunId !== undefined) ||
      (v.status === 'failed' && v.runId === undefined && v.workflowRunId === undefined),
    'Completion requires both execution records.',
  )
export type MailReport = z.infer<typeof mailReportSchema>

export const mailDispatchSchema = z.strictObject({
  ...input,
  ...source,
  id: ipcIdSchema,
  attempt,
  depth: z.int().nonnegative(),
  status: z.enum(['queued', 'running', 'completed', 'failed']),
  text: ipcTextSchema.optional(),
})
export type MailDispatch = z.infer<typeof mailDispatchSchema>
