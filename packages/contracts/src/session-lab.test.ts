import { describe, expect, it } from 'vitest'
import { IPC_TEXT_MAX, IPC_ID_MAX } from './limits'
import { labCommandSchema, labCursorSchema, labSignalSchema } from './session-lab'

const scope = { sessionId: 's', epoch: 1 }
const op = { ...scope, operationId: 'o' }

describe('session lab protocol', () => {
  it('keeps client commands and provider input separate', () => {
    const complete = { ...op, type: 'complete', turnId: 't', text: 'ok' }
    expect(labSignalSchema.parse(complete)).toEqual(complete)
    expect(labCommandSchema.safeParse(complete).success).toBe(false)
    const reply = { ...op, type: 'reply', turnId: 't', requestId: 'r', allow: false }
    expect(labCommandSchema.parse(reply)).toEqual(reply)
    expect(labSignalSchema.safeParse(reply).success).toBe(false)
  })

  it.each([
    { type: 'send', text: '   ' },
    { type: 'send', text: 'x'.repeat(IPC_TEXT_MAX + 1) },
    { type: 'send', text: 'ok', accountProfileId: 'other' },
    { type: 'send', text: 'ok', operationId: 'x'.repeat(IPC_ID_MAX + 1) },
    { type: 'steer', text: 'missing target' },
    { type: 'reply', turnId: 't', allow: true },
    { type: 'reply', turnId: 't', requestId: 'r', allow: 'false' },
    { type: 'interrupt', turnId: '' },
  ])('rejects malformed or oversized input %#', (message) => {
    expect(labCommandSchema.safeParse({ ...op, ...message }).success).toBe(false)
  })

  it('rejects invalid epochs and unsafe sequence numbers', () => {
    expect(labCursorSchema.parse({ ...scope, seq: 0 }).seq).toBe(0)
    for (const seq of [-1, 0.2, Number.MAX_SAFE_INTEGER + 1]) {
      expect(labCursorSchema.safeParse({ ...scope, seq }).success).toBe(false)
    }
    expect(labCursorSchema.safeParse({ ...scope, epoch: 0, seq: 0 }).success).toBe(false)
  })
})
