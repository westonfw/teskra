import { describe, expect, it } from 'vitest'
import { createSimulator } from './simulator'

const scope = { sessionId: 'lab', epoch: 1 }
const send = { ...scope, type: 'send', operationId: '1', text: 'first' }
const target = { ...scope, turnId: 'T1' }
const ask = { ...target, type: 'ask', operationId: 'q', requestId: 'r', text: 'run?' }
const reply = { ...target, type: 'reply', operationId: 'a', requestId: 'r', allow: false }
const complete = { ...target, type: 'complete', operationId: 'done', text: 'done' }
const steer = { ...target, type: 'steer', operationId: 's', text: 'now' }

function open(canSteer = true) {
  const sim = createSimulator(scope, canSteer)
  expect(sim.command(send).ok).toBe(true)
  const read = (seq = 0) => {
    const result = sim.read({ ...scope, seq })
    if (!result.ok) throw Error(result.error.message)
    return result.data
  }
  return { ...sim, read }
}

describe('native session simulator', () => {
  it('returns the original receipt after a missed response, never re-executes even after completion', () => {
    const host = open()
    const receipt = host.command(send)
    expect(host.signal(complete).ok).toBe(true)
    expect(host.command(send)).toEqual(receipt)
    expect(host.command({ ...send, text: 'other' }).ok).toBe(false)
    expect(host.read().turnId).toBeNull()
    expect(host.read().events.filter((e) => e.kind === 'user')).toHaveLength(1)
  })
  it('delivers a steer to the original turn, drains queued sends FIFO and rejects late steering', () => {
    const host = open()
    for (const text of ['B', 'C']) host.command({ ...send, operationId: text, text })
    expect(host.command(steer).ok).toBe(true)
    expect(host.read().queued).toEqual(['B', 'C'])
    const { cursor } = host.read()
    host.signal(complete)
    expect(host.read(cursor).events.map((e) => e.kind)).toEqual([
      'assistant',
      'completed',
      'started',
      'user',
    ])
    expect(host.read().events.at(-1)).toMatchObject({ turnId: 'T2', text: 'B' })
    expect(host.command({ ...steer, operationId: 'late' }).ok).toBe(false)
    expect(host.read().queued).toEqual(['C'])
  })
  it('rejects mismatched scopes, forged completion and unsupported capabilities without writes', () => {
    const host = open(false)
    for (const bad of [{ ...send, epoch: 2 }, { ...send, sessionId: 'foreign' }, complete]) {
      expect(host.command(bad).ok).toBe(false)
    }
    expect(host.command(steer)).toMatchObject({
      ok: false,
      error: { code: 'CAPABILITY_NOT_AVAILABLE' },
    })
    expect(host.read().cursor).toBe(2)
  })
  it('binds a decision to the pending request; only one client wins', () => {
    const host = open()
    expect(host.signal(ask).ok).toBe(true)
    expect(host.signal(complete).ok).toBe(false)
    expect(host.command(steer).ok).toBe(false)
    expect(host.command({ ...reply, requestId: 'wrong' }).ok).toBe(false)
    expect(host.command(reply).ok).toBe(true)
    expect(host.command({ ...reply, operationId: 'other', allow: true }).ok).toBe(false)
    expect(host.signal({ ...ask, operationId: 'repeat' }).ok).toBe(false)
    expect(host.signal(complete).ok).toBe(true)
    expect(host.read().events.filter((e) => e.kind === 'answered')).toHaveLength(1)
  })
  it('requires explicit resume after interrupt and fences late approvals', () => {
    const host = open()
    host.signal(ask)
    host.command({ ...send, operationId: 'second' })
    host.command({ ...target, type: 'interrupt', operationId: 'i' })
    host.command({ ...send, operationId: 'third' })
    expect(host.read()).toMatchObject({ turnId: null, requestId: null, queued: ['first', 'first'] })
    expect(host.command({ ...scope, type: 'resume', operationId: 'go' }).ok).toBe(true)
    expect(host.command(reply).ok).toBe(false)
    expect(host.read().turnId).toBe('T2')
  })
  it('binds history to the original session even when the caller reuses its scope object', () => {
    const mutable = { ...scope }
    const host = createSimulator(mutable)
    expect(host.command(send).ok).toBe(true)
    mutable.sessionId = 'other'
    mutable.epoch++
    expect(host.read({ ...mutable, seq: 0 }).ok).toBe(false)
    expect(host.read({ ...scope, seq: 0 })).toMatchObject({ ok: true, data: { cursor: 2 } })
  })

  it('never replays into another session or epoch and rejects future cursors', () => {
    const host = createSimulator(scope)
    for (const patch of [{ epoch: 2 }, { sessionId: 'elsewhere' }, { seq: 1 }]) {
      expect(host.read({ ...scope, seq: 0, ...patch }).ok).toBe(false)
    }
  })
  it('bounds retained operations without evicting receipts', () => {
    const host = open()
    for (let i = 1; i < 256; i++)
      expect(host.command({ ...steer, operationId: 'steer' + String(i) }).ok).toBe(true)
    expect(host.command(steer).ok).toBe(false)
    expect(host.command(send)).toEqual({ ok: true, data: { operationId: '1', seq: 2 } })
  })
})
