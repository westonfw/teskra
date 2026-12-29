import { it, expect, vi } from 'vitest'
import { createEventBus } from '@teskra/runtime/events/event-bus'
import { createWorkspaceRuntime, hostWorkspaceRef } from '@teskra/runtime/workspace/runtime'
import { createWebTerminals } from './terminal'

it('caps replay, serializes writers across tabs and devices, and invalidates stale cursors', async () => {
  const events = createEventBus()
  const releaseTerminal = vi.fn(async () => {})
  const write = vi.fn(() => ({ ok: true as const, data: undefined }))
  let processId = ''
  const tty = createWebTerminals(
    {
      events,
      runtimeFor: createWorkspaceRuntime,
      processManager: {
        start(request) {
          processId = request.id
          return {
            ok: true,
            data: { id: request.id, pid: 999, startedAt: new Date().toISOString() },
          }
        },
        write,
        async stop(id) {
          const exit = { processId: id, exitCode: 0 }
          events.emit('process.exited', exit)
          return { ok: true, data: { exit, stage: 'interrupt' } }
        },
      },
    },
    {
      get: (id) => ({
        id,
        workspaceId: 'w',
        worktreeId: 'wt',
        agentType: 'test',
        epoch: 1,
        queued: 0,
        seq: 0,
        turnId: null,
        title: 'test',
        status: 'idle',
      }),
      workspace: () => ({ runtime: hostWorkspaceRef() }),
      tree: () => ({ path: '/work' }),
      lockTerminal: async () => () => {},
      releaseTerminal,
    },
  )
  const tab = { sessionId: 's', clientId: 'tab' }
  try {
    expect((await tty.handle({ ...tab, action: 'read' }, 'one')).closed).toBe(true)
    expect(processId).toBe('')
    await tty.handle({ ...tab, action: 'claim' }, 'one')
    await expect(tty.handle({ ...tab, action: 'claim' }, 'two')).rejects.toThrow()
    await expect(
      tty.handle({ ...tab, clientId: 'another', action: 'write', text: 'x' }, 'one'),
    ).rejects.toThrow()
    await tty.handle({ ...tab, action: 'write', text: 'line' }, 'one')
    expect(write).toHaveBeenCalledTimes(1)
    events.emit('process.output', { processId, data: 'x'.repeat(200000) })
    const old = await tty.handle({ ...tab, action: 'read', after: 2 }, 'two')
    expect(old).toMatchObject({ reset: true, cursor: 200000, owner: false })
    expect(old.data.length).toBe(128 * 1024)
    await tty.handle({ ...tab, action: 'release' }, 'one')
    expect(releaseTerminal).toHaveBeenCalledWith('s')
    await tty.handle({ ...tab, action: 'claim' }, 'two')
    events.emit('process.output', { processId, data: 'new' })
    expect(await tty.handle({ ...tab, action: 'read', after: old.cursor }, 'one')).toMatchObject({
      data: 'new',
      reset: true,
      owner: false,
    })
    tty.revoke('two')
    await expect(tty.handle({ ...tab, action: 'write', text: 'x' }, 'two')).rejects.toThrow()
  } finally {
    await tty.dispose()
  }
})
