import { z } from 'zod'

// Stdio only. No entry in webRequests or the legacy preload bridge.
export const localOrigin = 'http://127.0.0.1:7331'
export const companionRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('allow'), path: z.string().min(1).max(4096) }),
  z.strictObject({ action: z.literal('pair'), role: z.enum(['control', 'read']) }),
  z.strictObject({ action: z.literal('revoke'), device: z.string().min(1).max(256) }),
  z.strictObject({ action: z.literal('devices') }),
  z.strictObject({ action: z.literal('quit') }),
])
export type CompanionRequest = z.infer<typeof companionRequest>
export const companionEnvelope = z.strictObject({ id: z.uuid(), request: companionRequest })
export const companionFrame = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready') }),
  z.strictObject({ type: z.literal('pending'), count: z.int().nonnegative() }),
  z.strictObject({
    type: z.literal('response'),
    id: z.uuid(),
    ok: z.boolean(),
    devices: z
      .array(z.strictObject({ id: z.uuid(), role: z.enum(['read', 'control']) }))
      .max(32)
      .optional(),
    code: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{43}$/)
      .optional(),
  }),
])
export type CompanionFrame = z.infer<typeof companionFrame>
export const companionPrefix = 'TESKRA-CONTROL/1 '
