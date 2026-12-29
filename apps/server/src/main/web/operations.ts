import type {
  NativeSession,
  WebApi,
  WebAuditRisk,
  WebDiagnostics,
  WebPendingApproval,
  Workspace,
} from '@teskra/contracts'
import type { TeskraRuntime } from '@teskra/runtime/runtime/facade'
import { requireWeb, unwrap } from './common'

// Decision details can include command lines, paths or input. The cross-project
// snapshot only carries a pointer to the still-active, visible turn. Delivery
// and expiry checks remain exclusively in the native session command handler.
export function pendingApprovals(
  runtime: Pick<TeskraRuntime, 'decision'>,
  sessions: readonly NativeSession[],
  now = Date.now(),
): WebPendingApproval[] {
  const active = new Map(
    sessions.filter((s) => !s.merged && s.status === 'working' && s.turnId).map((s) => [s.id, s]),
  )
  if (!active.size) return []
  const pending = unwrap(runtime.decision.list({ kind: 'native_approval', status: 'open' }))
  const result: WebPendingApproval[] = []
  for (const { workspaceId, status, detail, expiresAt } of pending) {
    if (status !== 'open' || detail.kind !== 'native_approval') continue
    const session = active.get(detail.sessionId)
    if (
      !session ||
      session.workspaceId !== workspaceId ||
      session.epoch !== detail.epoch ||
      session.turnId !== detail.turnId ||
      (expiresAt !== undefined && !(Date.parse(expiresAt) > now))
    )
      continue
    result.push({ sessionId: session.id, ...(expiresAt && { expiresAt }) })
    active.delete(session.id)
  }
  return result
}

type Runtime = Pick<TeskraRuntime, 'recovery' | 'permission' | 'system'>
type Report = WebApi['operations']['response']
type Request = WebApi['operations']['request']

function displayVersion(raw: string | undefined) {
  return raw?.match(/^v?(\d{1,6}\.\d{1,6}\.\d{1,6})(?:[-.][A-Za-z0-9.-]+)?$/u)?.[1] ?? null
}

async function diagnose(runtime: Runtime): Promise<WebDiagnostics> {
  const info = unwrap(runtime.system.info())
  // Omitting the workspace skips repository-specific tool probes. Only
  // project-independent checks can be cached or sent to the browser.
  const result = unwrap(await runtime.system.doctor())
  const check = (id: string) => result.checks.find((c) => c.id === id)
  const git = check('git')
  return {
    appVersion: displayVersion(info.appVersion),
    nodeVersion: displayVersion(info.runtimeVersion),
    checkedAt: result.generatedAt,
    git: git?.outcome ?? 'skipped',
    gitVersion:
      git?.outcome === 'pass' ? displayVersion(git.detail?.replace(/^git version /u, '')) : null,
    database: check('database')?.outcome ?? 'skipped',
    dataDirectory: check('data-directory')?.outcome ?? 'skipped',
  }
}

function auditRisk(value: string): WebAuditRisk {
  switch (value) {
    case 'READ_ONLY':
    case 'WORKSPACE_WRITE':
    case 'NETWORK_WRITE':
    case 'SYSTEM_WRITE':
    case 'DESTRUCTIVE':
      return value
    default:
      return 'UNKNOWN'
  }
}

export function createWebOperations(runtime: Runtime, workspace: (id: string) => Workspace) {
  // Share only the global checks. Revalidate project membership on both
  // sides of each asynchronous scan, even when the device is still paired.
  let probe: Promise<WebDiagnostics> | undefined
  let validUntil = 0
  function hostChecks() {
    if (!probe || Date.now() >= validUntil) {
      validUntil = Infinity
      probe = diagnose(runtime).then(
        (info) => {
          validUntil = Date.now() + 15_000
          return info
        },
        (error: unknown) => {
          probe = undefined
          throw error
        },
      )
    }
    return probe
  }
  return async ({ workspaceId }: Request): Promise<Report> => {
    if (!workspaceId) return { host: await hostChecks() }
    const selected = workspace(workspaceId)
    const sameProject = () => {
      const current = workspace(workspaceId)
      requireWeb(
        current.path === selected.path && current.gitRoot === selected.gitRoot,
        '项目已变化，请刷新。',
      )
    }
    const host = await hostChecks()
    sameProject()
    const report = selected.gitRoot ? await runtime.recovery.list({ workspaceId }) : undefined
    sameProject()
    const recovery =
      report?.ok && report.data.workspaceId === workspaceId
        ? {
            interrupted_run: 0,
            broken_worktree: 0,
            dirty_worktree: 0,
            conflict: 0,
            stale_process: 0,
          }
        : null
    if (recovery && report?.ok) {
      for (const item of report.data.issues) {
        if (item.workspaceId === workspaceId && Object.hasOwn(recovery, item.kind))
          recovery[item.kind]++
      }
    }
    const audit = runtime.permission.listAudit({ workspaceId, limit: 32 })
    return {
      host,
      project: {
        workspaceId,
        recovery,
        audit: audit.ok
          ? audit.data
              .slice(0, 32)
              .map(({ riskLevel, detectedAt }) => ({ risk: auditRisk(riskLevel), detectedAt }))
          : null,
      },
    }
  }
}
