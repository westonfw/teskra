import { describe, expect, it, vi } from 'vitest'
import type { NativeSession, Workspace } from '@teskra/contracts'
import type { TeskraRuntime } from '@teskra/runtime/runtime/facade'
import { createWebOperations, pendingApprovals } from './operations'

const checkedAt = '2026-12-01T08:01:00.000Z'
const expiresAt = '2026-12-01T08:02:00.000Z'

it('only exposes an unexpired approval for the visible active turn, never its text or request id', () => {
  const session: NativeSession = {
    id: 'current',
    workspaceId: 'project',
    worktreeId: 'tree',
    agentType: 'agent',
    epoch: 3,
    turnId: 'turn',
    status: 'working',
    title: 'title',
    seq: 1,
    queued: 0,
  }
  const detail = {
    kind: 'native_approval',
    sessionId: session.id,
    epoch: 3,
    turnId: 'turn',
    requestId: 'secret',
    text: 'secret',
  }
  const current = { workspaceId: session.workspaceId, status: 'open', detail, expiresAt }
  const list = vi.fn(() => ({
    ok: true,
    data: [
      { ...current, workspaceId: 'hidden' },
      { ...current, detail: { ...detail, sessionId: 'other' } },
      { ...current, detail: { ...detail, epoch: 1 } },
      { ...current, detail: { ...detail, turnId: 'old-turn' } },
      { ...current, expiresAt: checkedAt },
      { ...current, status: 'resolved' },
    ],
  }))
  const runtime = { decision: { list } } as unknown as TeskraRuntime
  expect(pendingApprovals(runtime, [session], Date.parse(checkedAt))).toEqual([])
  list.mockReturnValue({ ok: true, data: [current] })
  expect(pendingApprovals(runtime, [session], Date.parse(expiresAt))).toEqual([])
  expect(pendingApprovals(runtime, [session], Date.parse(checkedAt))).toEqual([
    { sessionId: 'current', expiresAt },
  ])
  expect(list).toHaveBeenCalledWith({ kind: 'native_approval', status: 'open' })
  expect(
    pendingApprovals(runtime, [{ ...session, status: 'paused' }], Date.parse(checkedAt)),
  ).toEqual([])
  expect(
    pendingApprovals(runtime, [{ ...session, id: 'other-session' }], Date.parse(checkedAt)),
  ).toEqual([])
})

function setup() {
  const doctor = vi.fn(async () => ({
    ok: true,
    data: {
      generatedAt: checkedAt,
      checks: [
        { id: 'git', outcome: 'pass', detail: 'git version 2.28.0.windows.1' },
        { id: 'database', outcome: 'pass', detail: '/secret/db' },
        { id: 'data-directory', outcome: 'issue', detail: '/secret/home' },
        { id: 'credentials', outcome: 'issue', detail: 'secret' },
      ],
    },
  }))
  const recovery = vi.fn(async () => ({
    ok: true,
    data: {
      workspaceId: 'project',
      issues: [
        { workspaceId: 'project', kind: 'conflict', detail: 'secret' },
        { workspaceId: 'other', kind: 'conflict', detail: 'secret' },
      ],
    },
  }))
  const listAudit = vi.fn(() => ({
    ok: true,
    data: [{ riskLevel: 'secret', command: 'secret', cwd: '/secret', detectedAt: checkedAt }],
  }))
  const runtime = {
    system: {
      info: () => ({ ok: true, data: { appVersion: '1.2.3', runtimeVersion: 'v22.24.0' } }),
      doctor,
    },
    recovery: { list: recovery },
    permission: { listAudit },
  } as unknown as TeskraRuntime
  const workspace = vi.fn((id: string) => {
    if (id !== 'project') throw new Error('unauthorized')
    return { id, path: '/secret', gitRoot: '/secret' } as Workspace
  })
  return {
    doctor,
    recovery,
    listAudit,
    workspace,
    operations: createWebOperations(runtime, workspace),
  }
}

describe('operations diagnostics', () => {
  it('only caches the host projection and limits recovery and audit to the selected project', async () => {
    const { operations, doctor, recovery, listAudit } = setup()
    const project = { workspaceId: 'project' }
    const [global, scoped] = await Promise.all([operations({}), operations(project)])
    expect(doctor).toHaveBeenCalledTimes(1)
    expect(doctor).toHaveBeenCalledWith()
    expect(global).toEqual({
      host: {
        appVersion: '1.2.3',
        nodeVersion: '22.24.0',
        git: 'pass',
        gitVersion: '2.28.0',
        checkedAt,
        database: 'pass',
        dataDirectory: 'issue',
      },
    })
    expect(scoped.project?.recovery?.conflict).toBe(1)
    expect(scoped.project?.audit).toEqual([{ risk: 'UNKNOWN', detectedAt: checkedAt }])
    expect(JSON.stringify(scoped)).not.toContain('secret')
    expect(recovery).toHaveBeenCalledWith(project)
    expect(listAudit).toHaveBeenCalledWith({ ...project, limit: 32 })
    await operations(project)
    expect(recovery).toHaveBeenCalledTimes(2)
  })

  it('refuses an unauthorized project before any diagnostics', async () => {
    const { operations, doctor, recovery } = setup()
    await expect(operations({ workspaceId: 'other' })).rejects.toThrow('unauthorized')
    expect(doctor).not.toHaveBeenCalled()
    expect(recovery).not.toHaveBeenCalled()
  })

  it('discards a recovery report when authorization expires mid-scan', async () => {
    const { operations, recovery, listAudit, workspace } = setup()
    recovery.mockImplementationOnce(async () => {
      workspace.mockImplementation(() => {
        throw new Error('revoked')
      })
      return { ok: true, data: { workspaceId: 'project', issues: [] } }
    })
    await expect(operations({ workspaceId: 'project' })).rejects.toThrow('revoked')
    expect(listAudit).not.toHaveBeenCalled()
  })
})
