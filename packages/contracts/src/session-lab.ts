import { z } from 'zod'

import { IPC_TEXT_MAX, ipcIdSchema } from './limits'

// TASK-144: experimental contract only. No IPC channel, credentials or provider handles.
const scope = { sessionId: ipcIdSchema, epoch: z.int().positive() }
const text = z.string().max(IPC_TEXT_MAX).trim().min(1)
const operation = { ...scope, operationId: ipcIdSchema }
const target = { ...operation, turnId: ipcIdSchema }

export const labCommandSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...operation, type: z.literal('send'), text }),
  z.strictObject({ ...target, type: z.literal('steer'), text }),
  z.strictObject({ ...target, type: z.literal('interrupt') }),
  z.strictObject({ ...operation, type: z.literal('resume') }),
  z.strictObject({
    ...target,
    type: z.literal('reply'),
    requestId: ipcIdSchema,
    allow: z.boolean(),
  }),
])

// Only the simulator can request a decision or settle a turn. A user command
// must never be accepted as evidence of provider completion.
export const labSignalSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...target, type: z.literal('ask'), requestId: ipcIdSchema, text }),
  z.strictObject({ ...target, type: z.literal('complete'), text }),
])

export const labCursorSchema = z.strictObject({ ...scope, seq: z.int().nonnegative() })

export type LabCommand = z.infer<typeof labCommandSchema>
export type LabSignal = z.infer<typeof labSignalSchema>
export type LabCursor = z.infer<typeof labCursorSchema>
