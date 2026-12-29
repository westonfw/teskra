import { z } from 'zod'
import { ipcIdSchema } from './limits'

const session = {
  workspaceId: ipcIdSchema,
  sessionId: ipcIdSchema,
  epoch: z.int().positive(),
}

export const webDeliveryRequests = {
  sessionPreview: z.strictObject(session),
  sessionMerge: z.strictObject({
    ...session,
    token: z.uuid(),
    confirm: z.literal(true),
  }),
}

export interface WebDeliveryResponses {
  sessionPreview: {
    branch: string
    baseBranch: string
    revision: string
    base: string
    patch: string
    token: string
    expiresAt: number
  }
  sessionMerge: { revision: string; baseBranch: string }
}
