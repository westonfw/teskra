import type { NativeSession } from '@teskra/contracts'
import type { DecisionService } from '@teskra/runtime/decisions/decision-service'
import type { createSessionStore } from './session-store'
import { requireWeb, unwrap } from '../web/common'

type Pending = {
  decisionId: string
  deadline: number
  requestId: string
  resolve: (accepted: boolean) => void
  timer: NodeJS.Timeout
}

/** One instance per turn. A decision and evidence of delivery have distinct lifetimes. */
export function turnApprovals(
  service: DecisionService,
  store: ReturnType<typeof createSessionStore>,
  s: NativeSession,
  turn: string,
  wake: () => void,
) {
  const { id, epoch } = s
  let current: Pending | undefined
  const deliveries = new Map<string, string>()
  const seen = new Set<string>()
  const off = service.onResolved('native_approval', (decision) => {
    const active = current
    if (!active || decision.id !== active.decisionId) return
    const detail = decision.detail
    if (
      detail.kind !== 'native_approval' ||
      detail.sessionId !== id ||
      detail.turnId !== turn ||
      detail.epoch !== epoch ||
      detail.requestId !== active.requestId
    )
      return
    current = undefined
    clearTimeout(active.timer)
    let allow = false
    try {
      const accepted =
        decision.resolution?.optionId === 'allow' && decision.resolution.decidedBy === 'user'
      store.append(
        id,
        epoch,
        turn,
        'answered',
        accepted ? '已选择允许' : '已选择拒绝',
        active.requestId,
      )
      allow = accepted
      wake()
    } finally {
      active.resolve(allow)
    }
  })
  function cancel() {
    const pending = current
    if (!pending) return
    service.resolve(pending.decisionId, 'deny', 'system')
    if (current === pending) {
      clearTimeout(pending.timer)
      current = undefined
      pending.resolve(false)
    }
  }
  return {
    async ask({ id: requestId, text }: { id: string; text: string }): Promise<boolean> {
      if (current || seen.has(requestId)) return false
      seen.add(requestId)
      const detail = {
        kind: 'native_approval' as const,
        sessionId: id,
        epoch,
        turnId: turn,
        requestId,
        text,
      }
      const decision = unwrap(
        service.open({
          workspaceId: s.workspaceId,
          ...(!s.direct && { worktreeId: s.worktreeId }),
          kind: detail.kind,
          detail,
          severity: 'blocking',
          title: '原生工具审批',
          options: [
            { id: 'deny', label: '拒绝' },
            { id: 'allow', label: '允许本次', danger: true },
          ],
          dedupeKey: JSON.stringify([detail.kind, id, epoch, turn, requestId]),
          timeoutMs: 60000,
        }),
      )
      try {
        store.append(id, epoch, turn, 'approval', text, requestId)
      } catch (error) {
        service.resolve(decision.id, 'deny', 'system')
        throw error
      }
      return new Promise((resolve) => {
        current = {
          decisionId: decision.id,
          requestId,
          resolve,
          deadline: decision.expiresAt ? Date.parse(decision.expiresAt) : Date.now() + 60000,
          timer: setTimeout(cancel, 60000),
        }
        wake()
      })
    },
    reply(requestId: string, allow: boolean, operationId: string) {
      if (
        !store.reserve(
          id,
          epoch,
          turn,
          operationId,
          'approval_delivery',
          JSON.stringify([requestId, allow]),
        )
      )
        return
      try {
        if (current && Date.now() >= current.deadline) cancel()
        requireWeb(current && current.requestId === requestId, '审批已失效。')
        deliveries.set(requestId, operationId)
        unwrap(service.resolve(current.decisionId, allow ? 'allow' : 'deny', 'user'))
      } catch (error) {
        if (deliveries.get(requestId) === operationId) deliveries.delete(requestId)
        store.settle(id, epoch, turn, operationId, 'rejected', '审批已失效。')
        throw error
      }
    },
    settled(requestId: string, status: 'accepted' | 'rejected' | 'uncertain') {
      const op = deliveries.get(requestId)
      if (!op) {
        // The provider withdrew a request before the user could answer it.
        if (current?.requestId === requestId) cancel()
        return
      }
      store.settle(
        id,
        epoch,
        turn,
        op,
        status,
        status === 'accepted'
          ? '提供方已确认审批。'
          : status === 'uncertain'
            ? '无法确认审批是否送达。'
            : '提供方未接受审批。',
      )
      deliveries.delete(requestId)
      wake()
    },
    cancel,
    dispose() {
      cancel()
      off()
      for (const op of deliveries.values())
        store.settle(id, epoch, turn, op, 'uncertain', '无法确认审批是否送达。')
      deliveries.clear()
    },
  }
}
