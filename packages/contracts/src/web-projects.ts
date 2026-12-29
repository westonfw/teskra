import { z } from 'zod'
import { ipcIdSchema as id, ipcPathSchema } from './limits'
import type { WorktreeState } from './git'

const path = ipcPathSchema.refine((s) => s.trim().length > 0 && !/[\p{Cc}]/u.test(s))
const workspace = { workspaceId: id }
const at = z.strictObject({ path })
const kind = z.enum(['git', 'folder'])
export const webProjectRequests = {
  projectList: z.strictObject({ workspaceId: id.optional() }),
  projectPickDirectory: z.strictObject({}),
  projectGrant: z.discriminatedUnion('action', [
    z.strictObject({
      action: z.literal('allow'),
      path,
      remember: z.boolean(),
      confirm: z.literal(true),
    }),
    z.strictObject({ action: z.literal('revoke'), path, confirm: z.literal(true) }),
  ]),
  projectBrowse: at,
  projectInspect: at,
  projectGitPreview: z.strictObject(workspace),
  projectGitApply: z.strictObject({
    ...workspace,
    token: z.string().regex(/^[a-f0-9]{64}$/),
    confirm: z.literal(true),
    selected: z
      .array(z.int().min(0).max(511))
      .max(512)
      .refine((items) => new Set(items).size === items.length),
    createIgnore: z.boolean(),
    branch: z.string().min(1).max(255).optional(),
  }),
  projectScan: at,
  projectAdd: z.strictObject({ paths: z.array(path).min(1).max(50), trust: z.literal(true) }),
  projectCreate: z
    .strictObject({
      parent: path,
      name: z.string().trim().min(1).max(128),
      kind,
      url: z.string().trim().min(1).max(2048).optional(),
      trust: z.literal(true),
    })
    .refine((input) => !input.url || input.kind === 'git'),
  projectChange: z.strictObject({
    ...workspace,
    action: z.enum(['hide', 'restore', 'remove']),
    confirm: z.literal(true),
  }),
  projectTrees: z.strictObject(workspace),
  projectArchive: z.strictObject({ ...workspace, worktreeId: id, archived: z.boolean() }),
}
export interface WebProjectGrant {
  path: string
  remembered: boolean
  state: 'active' | 'changed' | 'inactive'
}
export interface WebProjectDirectory {
  path: string
  parent?: string
  entries: { name: string; path: string }[]
  truncated: boolean
}
export interface WebGitPreview {
  path: string
  state: 'folder' | 'unborn' | 'detached' | 'ready' | 'missing'
  token: string
  files: { path: string; size: number }[]
  ignoreTemplate?: string
  skipped: number
  branch?: string
  head?: string
  branches: string[]
}
export interface WebProjectCandidate {
  path: string
  name: string
  kind: 'git' | 'folder'
  ready: boolean
  gitState?: 'unborn' | 'detached' | 'missing'
}
export interface WebProject extends Omit<WebProjectCandidate, 'path'> {
  id: string
  path?: string
  hidden: boolean
  unavailable?: boolean
}
export interface WebProjectTree {
  id: string
  branch: string
  baseBranch: string
  state: WorktreeState
  archived: boolean
  canArchive: boolean
  sessionId?: string
  title?: string
}
interface AddedProject {
  id: string
  name: string
}
export interface WebProjectResponses {
  projectList: {
    roots: string[]
    projects: WebProject[]
    // Only a paired control device on the local listener receives these fields.
    grants?: WebProjectGrant[]
    grantWarning?: string
    directoryPicker?: boolean
    pathStyle?: 'windows' | 'posix'
  }
  projectPickDirectory: string | null
  projectGrant: void
  projectBrowse: WebProjectDirectory
  projectInspect: WebProjectCandidate & { containing?: true }
  projectGitPreview: WebGitPreview
  projectGitApply: void
  projectScan: WebProjectCandidate[]
  projectAdd: AddedProject[]
  projectCreate: AddedProject
  projectChange: void
  projectTrees: WebProjectTree[]
  projectArchive: void
}
