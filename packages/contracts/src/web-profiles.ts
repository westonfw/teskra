import { z } from 'zod'
import type { AccountProfileStatus } from './agent-account'
import { ipcIdSchema as id } from './limits'

const agent = { agentType: id }
export const webProfileRequests = {
  profileList: z.strictObject(agent),
  profileChange: z.discriminatedUnion('action', [
    z.strictObject({
      ...agent,
      action: z.literal('create'),
      name: z
        .string()
        .trim()
        .min(1)
        .max(48)
        .regex(/^[\p{L}\p{M}\p{N} _-]+$/u),
    }),
    z.strictObject({
      ...agent,
      action: z.enum(['enable', 'disable', 'detect', 'setDefault', 'clearDefault']),
      profileId: id,
    }),
  ]),
}

export interface WebProfile {
  id: string
  name: string
  enabled: boolean
  isDefault: boolean
  status: AccountProfileStatus
  limitedUntil?: string
  // Only for managed profiles. No external paths, CLI override, secrets or login transcript.
  setup?: {
    shell: 'powershell' | 'posix'
    homeVariable: string
    home: string
    launch: string
  }
}

export interface WebProfileResponses {
  profileList: { supported: boolean; profiles: WebProfile[] }
  profileChange: void
}
