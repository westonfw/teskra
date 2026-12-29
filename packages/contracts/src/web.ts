import type { WEB_PROTOCOL_VERSION } from './web-protocol'
import { z } from 'zod'
import { ipcIdSchema as id, ipcTextSchema as text, IPC_PATH_MAX } from './limits'
import type { NativePage, NativeSession } from './native-session'
import { webJobPartSchema, webJobRequests, type WebJobResponses } from './web-jobs'
import { webDeliveryRequests, type WebDeliveryResponses } from './web-delivery'
import { webProfileRequests, type WebProfileResponses } from './web-profiles'
import {
  webOperationRequests,
  type WebOperationResponses,
  type WebPendingApproval,
} from './web-operations'
import { webProjectRequests, type WebProject, type WebProjectResponses } from './web-projects'

import { mailDispatchInputSchema, type MailDispatch } from './mailbox'
const mail = { workspaceId: id, id, attempt: z.int().positive() }
const session = { sessionId: id }
const epoch = z.int().positive()
const after = z.int().nonnegative()
const path = z.string().max(IPC_PATH_MAX)
const message = text.refine((t) => t.trim().length > 0)
export const webModelIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/+[\]-]{0,127}$/)
export interface WebProviderInfo {
  connected?: boolean
  login: 'authenticated' | 'unauthenticated' | 'unknown'
  models: { id: string; name: string }[]
}
const selection = {
  workspaceId: id,
  agentType: id,
  accountProfileId: id.optional(),
  hostCli: z.literal(true).optional(),
}
export const webRequests = {
  ...webDeliveryRequests,
  ...webProfileRequests,
  ...webOperationRequests,
  ...webProjectRequests,
  ...webJobRequests,
  mailTasks: z.strictObject({ workspaceId: id }),
  mailList: z.strictObject({ workspaceId: id }),
  mailCreate: webJobPartSchema.extend({
    workspaceId: id,
    operationId: id,
    confirm: z.literal(true),
  }),
  mailDispatch: mailDispatchInputSchema,
  mailRetry: z.strictObject(mail),
  mailExecute: z.strictObject({ ...mail, reviewers: z.array(id).min(1).max(4).optional() }),
  pair: z.strictObject({ code: id }),
  state: z.strictObject({}),
  detectAgents: z.strictObject({}),
  inspectAgent: z.strictObject({ ...selection, refresh: z.boolean().optional() }),
  setDefaultAgent: z.strictObject({ agentType: id.nullable() }),
  logout: z.strictObject({}),
  create: z
    .strictObject({
      ...selection,
      title: message,
      operationId: id,
      model: webModelIdSchema.optional(),
      direct: z.literal(true).optional(),
      empty: z.literal(true).optional(),
    })
    .refine((value) => !(value.direct && value.empty)),
  read: z.strictObject({ ...session, after }),
  command: z.strictObject({
    ...session,
    epoch,
    operationId: id,
    type: z.enum(['send', 'steer', 'interrupt', 'reply', 'resume']),
    text: message.optional(),
    turnId: id.optional(),
    requestId: id.optional(),
    allow: z.boolean().optional(),
  }),
  terminal: z.strictObject({
    ...session,
    clientId: id,
    action: z.enum(['read', 'claim', 'write', 'release']),
    after: after.optional(),
    text: text.optional(),
  }),
  files: z.strictObject({ ...session, path }),
  diff: z.strictObject(session),
  feedback: z.strictObject({
    ...session,
    path,
    version: id,
    line: z.int().positive(),
    text: message,
    operationId: id,
    epoch,
  }),
}
export type WebRole = 'control' | 'read'
/** Safe diagnostics only. Never send executable paths, raw CLI output or login details. */
export interface WebAgentCheck {
  agentType: string
  name: string
  status: 'ready' | 'not-found' | 'check-failed' | 'unsupported' | 'no-adapter'
  version?: string
  minimum?: string
  overridden?: boolean
  native: boolean
  headless: boolean
}
export interface WebSnapshot {
  version: typeof WEB_PROTOCOL_VERSION
  role: WebRole
  credentialAvailable: boolean
  defaultAgent: string | null
  toolRevision: number
  workspaces: (Pick<WebProject, 'id' | 'name'> &
    Partial<Pick<WebProject, 'kind' | 'ready' | 'gitState'>>)[]
  agents: { agentType: string; name: string; canSteer: boolean }[]
  agentChecks: WebAgentCheck[]
  profiles: {
    id: string
    name: string
    agentType: string
    isDefault: boolean
    available: boolean
  }[]
  pendingApprovals?: WebPendingApproval[]
  sessions: NativeSession[]
}
interface Responses
  extends
    WebJobResponses,
    WebProjectResponses,
    WebDeliveryResponses,
    WebProfileResponses,
    WebOperationResponses {
  mailTasks: { id: string; title: string; confirmed: boolean }[]
  mailCreate: MailDispatch
  mailList: MailDispatch[]
  mailDispatch: MailDispatch
  mailRetry: MailDispatch
  mailExecute: MailDispatch
  pair: WebSnapshot
  state: WebSnapshot
  detectAgents: void
  inspectAgent: WebProviderInfo
  setDefaultAgent: void
  logout: void
  create: NativeSession
  read: NativePage
  command: void
  terminal: { cursor: number; reset: boolean; data: string; owner: boolean; closed: boolean }
  files: { entries: { name: string; directory: boolean }[]; text?: string; version?: string }
  diff: { text: string; preflight: string[] }
  feedback: void
}
export type WebApi = {
  [K in keyof typeof webRequests]: {
    request: z.infer<(typeof webRequests)[K]>
    response: Responses[K]
  }
}
