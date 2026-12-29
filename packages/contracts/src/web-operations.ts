import { z } from 'zod'
import { ipcIdSchema } from './limits'
import type { DoctorOutcome } from './doctor'
import type { RecoveryIssueKind } from './recovery'

export const webOperationRequests = {
  operations: z.strictObject({ workspaceId: ipcIdSchema.optional() }),
}

// Only the existing session view may fetch or answer an approval request.
export interface WebPendingApproval {
  sessionId: string
  expiresAt?: string
}

export type WebAuditRisk =
  'READ_ONLY' | 'WORKSPACE_WRITE' | 'NETWORK_WRITE' | 'SYSTEM_WRITE' | 'DESTRUCTIVE' | 'UNKNOWN'

export interface WebDiagnostics {
  appVersion: string | null
  nodeVersion: string | null
  checkedAt: string
  git: DoctorOutcome
  gitVersion: string | null
  database: DoctorOutcome
  dataDirectory: DoctorOutcome
}

export interface WebOperationResponses {
  operations: {
    host: WebDiagnostics
    project?: {
      workspaceId: string
      recovery: Record<RecoveryIssueKind, number> | null
      audit: { risk: WebAuditRisk; detectedAt: string }[] | null
    }
  }
}
