import { z } from 'zod'
import { ipcIdSchema, ipcNameSchema, ipcTextSchema } from './limits'

// TASK-148: host identity, authentication, prompts awaiting delivery and
// adapter handles must not leak through the public session projection.
const seq = z.int().nonnegative()
export const nativeSessionSchema = z.strictObject({
  id: ipcIdSchema,
  workspaceId: ipcIdSchema,
  worktreeId: ipcIdSchema,
  direct: z.literal(true).optional(),
  merged: z.literal(true).optional(),
  agentType: ipcIdSchema,
  model: ipcIdSchema.optional(),
  accountProfileId: ipcIdSchema.optional(),
  taskId: ipcIdSchema.optional(),
  providerSessionId: ipcIdSchema.optional(),
  epoch: z.int().positive(),
  status: z.enum(['idle', 'working', 'paused', 'uncertain']),
  turnId: ipcIdSchema.nullable(),
  queued: seq,
  seq,
  title: ipcNameSchema,
})
export type NativeSession = z.infer<typeof nativeSessionSchema>

export const nativeEventSchema = z.strictObject({
  seq: z.int().positive(),
  kind: ipcIdSchema,
  text: ipcTextSchema,
  turnId: ipcIdSchema.nullable(),
  requestId: ipcIdSchema.optional(),
})
export type NativeEvent = z.infer<typeof nativeEventSchema>

export const nativePageSchema = z.strictObject({
  session: nativeSessionSchema,
  pendingRequestId: ipcIdSchema.nullable(),
  queuedMessages: z
    .array(z.strictObject({ operationId: ipcIdSchema, text: ipcTextSchema }))
    .max(64),
  events: z.array(nativeEventSchema).max(128),
  nextSeq: seq,
  hasMore: z.boolean(),
  reset: z.boolean(),
})
export type NativePage = z.infer<typeof nativePageSchema>
