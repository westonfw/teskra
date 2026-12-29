import { randomUUID } from 'node:crypto'
import type { WebApi, WebDeliveryResponses } from '@teskra/contracts'
import type { createNativeController } from '../native/controller'
import { checkGuard } from '../native/resources'
import type { RuntimeServices } from '@teskra/runtime/runtime/compose'
import type { TeskraRuntime } from '@teskra/runtime/runtime/facade'
import { containsSecretValue } from '@teskra/runtime/redact'
import { requireWeb, unwrap } from './common'
import { deliveryHeads } from './delivery-guard'
import type { createWebReview } from './review'

type Selection = WebApi['sessionPreview']['request']
type Receipt = Selection & {
  worktreeId: string
  seq: number
  branch: string
  baseBranch: string
  revision: string
  base: string
  fingerprint: string
  expiresAt: number
}
const stale = '分支、会话或工作树已变化，请重新预览。'
const occupied = '工作树正在使用中，请先结束执行、排队消息或终端。'

// Only the host resolves paths, source branch, and target. The browser can
// present one short-lived receipt; it cannot supply a SHA or request force.
export function createSessionDelivery(
  runtime: TeskraRuntime,
  services: RuntimeServices,
  sessions: ReturnType<typeof createNativeController>,
  review: ReturnType<typeof createWebReview>,
  wake: () => void,
  merging: Set<string>,
) {
  const receipts = new Map<string, Receipt>()

  function context(r: Selection) {
    const s = sessions.get(r.sessionId)
    requireWeb(
      !s.direct && !s.merged && s.workspaceId === r.workspaceId && s.epoch === r.epoch,
      stale,
    )
    requireWeb(s.status === 'idle' && !s.queued, '只有空闲且没有排队消息的会话可以合并。')
    const root = sessions.workspace(r.workspaceId)
    const tree = sessions.tree(s)
    requireWeb(
      root.gitRoot === root.path &&
        tree.isolation === 'worktree' &&
        tree.branch !== tree.baseBranch,
      stale,
    )
    requireWeb(
      !containsSecretValue(tree.branch) && !containsSecretValue(tree.baseBranch),
      '分支名称包含敏感信息，请在主机处理。',
    )
    return { s, root, tree }
  }

  async function snapshot(r: Selection) {
    const { s, root, tree } = context(r)
    // A user may have committed manually in their own terminal. Preview
    // accepts that revision but never updates the session's resume guard.
    const fingerprint = await checkGuard(services, sessions.store, s, root, tree, true)
    const { revision, base } = await deliveryHeads(services, root, tree)
    requireWeb(revision !== base, '没有需要合并的新提交。')
    return {
      revision,
      base,
      fingerprint,
      seq: s.seq,
      worktreeId: s.worktreeId,
      branch: tree.branch,
      baseBranch: tree.baseBranch,
    }
  }

  async function preview(
    r: Selection,
    authorize: () => void,
  ): Promise<WebDeliveryResponses['sessionPreview']> {
    authorize()
    const { s, tree } = context(r)
    requireWeb(!merging.has(r.workspaceId) && !sessions.busy(r.workspaceId, s.worktreeId), occupied)
    const pin = await snapshot(r)
    const preflight = unwrap(await runtime.worktree.preflight({ worktreeId: tree.id }))
    requireWeb(
      preflight.worktreeId === tree.id && preflight.status === 'pass',
      preflight.checks.some((c) => c.blocker?.code === 'BASE_BRANCH_MISMATCH')
        ? '目标分支已有新提交。请先在会话工作树合入目标分支，解决冲突并提交，再重新预览。'
        : '合并预检未通过，请先检查工作区及未完成的 Git 操作。',
    )
    const { text: patch } = await review.diff(tree, { from: pin.base, to: pin.revision })
    authorize()
    const current = context(r)
    requireWeb(
      current.s.seq === pin.seq &&
        current.tree.id === tree.id &&
        !sessions.busy(r.workspaceId, tree.id),
      stale,
    )
    const token = randomUUID()
    const expiresAt = Date.now() + 5 * 60_000
    for (const [key, entry] of receipts)
      if (entry.expiresAt <= Date.now() || receipts.size >= 128) receipts.delete(key)
    receipts.set(token, { ...r, ...pin, expiresAt })
    return {
      branch: pin.branch,
      baseBranch: pin.baseBranch,
      revision: pin.revision,
      base: pin.base,
      patch,
      token,
      expiresAt,
    }
  }

  async function merge(
    r: WebApi['sessionMerge']['request'],
    authorize: () => void,
  ): Promise<WebDeliveryResponses['sessionMerge']> {
    authorize()
    const saved = receipts.get(r.token)
    requireWeb(
      r.confirm &&
        saved &&
        saved.epoch === r.epoch &&
        saved.sessionId === r.sessionId &&
        saved.workspaceId === r.workspaceId &&
        saved.expiresAt > Date.now(),
      '预览已失效，请重新预览。',
    )
    const { s, tree } = context(r)
    requireWeb(tree.id === saved.worktreeId && s.seq === saved.seq, stale)
    requireWeb(!merging.has(r.workspaceId), '项目正在合并，请稍后重新预览。')
    receipts.delete(r.token)
    merging.add(r.workspaceId)
    try {
      return await sessions.withDelivery(s, async () => {
        const result = await runtime.worktree.merge(
          { worktreeId: tree.id },
          {
            revision: saved.revision,
            async authorize(record) {
              const pin = await snapshot(r)
              const current = context(r)
              requireWeb(
                record.id === tree.id &&
                  record.workspaceId === r.workspaceId &&
                  record.path === current.tree.path &&
                  pin.worktreeId === saved.worktreeId &&
                  current.s.seq === saved.seq &&
                  pin.branch === saved.branch &&
                  pin.baseBranch === saved.baseBranch &&
                  pin.base === saved.base &&
                  pin.revision === saved.revision &&
                  pin.fingerprint === saved.fingerprint &&
                  saved.expiresAt > Date.now(),
                stale,
              )
              authorize()
            },
          },
        )
        requireWeb(
          result.ok && result.data.worktreeId === tree.id && result.data.outcome === 'merged',
          '未确认合并成功。请在主机核对分支、提交与冲突状态，再重新预览。',
        )
        return { revision: saved.revision, baseBranch: saved.baseBranch }
      })
    } finally {
      merging.delete(r.workspaceId)
      wake()
    }
  }
  return { preview, merge }
}
