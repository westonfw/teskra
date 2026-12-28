import { describe, expect, it } from 'vitest'
import { createLab } from './controller'

describe('session lab browser controls', () => {
  it('reconnects without losing the queued turn or duplicating messages', () => {
    const { dispatch, snapshot } = createLab()
    dispatch({ type: 'send', text: 'queued' })
    dispatch({ type: 'steer', text: 'now' })
    dispatch({ type: 'disconnect' })
    const before = snapshot()
    dispatch({ type: 'complete' })
    expect(snapshot()).toEqual(before)
    dispatch({ type: 'complete' })
    expect(snapshot().error).toBeTruthy()
    dispatch({ type: 'reconnect' })
    const after = snapshot()
    expect(after.turnId).toBe('T2')
    expect(after.events.slice(before.cursor).map((e) => e.kind)).toEqual([
      'assistant',
      'completed',
      'started',
      'user',
    ])
    dispatch({ type: 'retry' })
    dispatch({ type: 'reconnect' })
    expect(snapshot()).toEqual(after)
  })
  it('recovers a lost receipt after the target turn ends without applying the steer twice', () => {
    const { dispatch, snapshot } = createLab()
    dispatch({ type: 'steer', text: 'lost receipt', dropReceipt: true })
    expect(snapshot().pendingReceipt).toBeTruthy()
    dispatch({ type: 'send', text: 'would overwrite the unresolved intent' })
    expect(snapshot().error).toBeTruthy()
    dispatch({ type: 'disconnect' })
    dispatch({ type: 'complete' })
    dispatch({ type: 'reconnect' })
    const prior = snapshot()
    expect(prior.turnId).toBeNull()
    expect(prior.pendingReceipt).toBeTruthy()
    dispatch({ type: 'retry' })
    expect(snapshot()).toEqual({ ...prior, pendingReceipt: null })
  })

  it('only accepts client responses once reconnected and expires stale decisions at reset', () => {
    const { dispatch, snapshot } = createLab()
    dispatch({ type: 'disconnect' })
    dispatch({ type: 'ask' })
    expect(snapshot().requestId).toBeNull()
    dispatch({ type: 'reply', allow: true })
    expect(snapshot().error).toBeTruthy()
    dispatch({ type: 'reconnect' })
    expect(snapshot().requestId).toBeTruthy()
    dispatch({ type: 'reply', allow: false })
    expect(snapshot().events.at(-1)?.kind).toBe('answered')
    dispatch({ type: 'reset' })
    dispatch({ type: 'retry' })
    expect(snapshot().events).toEqual([])
  })
})
