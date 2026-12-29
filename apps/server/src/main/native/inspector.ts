import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { webModelIdSchema, type WebProviderInfo } from '@teskra/contracts'
import { containsSecretValue } from '@teskra/runtime/redact'
import type { RuntimeServices } from '@teskra/runtime/runtime/compose'
import { requireWeb } from '../web/common'
import { probeNativeProvider } from './providers'
import type { AgentTarget, bindAccount } from './resources'

type Account = Awaited<ReturnType<typeof bindAccount>>

// Never pass through raw account objects, CLI paths, SDK diagnostics or home identifiers.
function publicInfo(info: WebProviderInfo): WebProviderInfo {
  const models = new Map<string, string>()
  if (info.connected !== false) {
    for (const { id, name } of info.models) {
      if (models.size >= 128) break
      if (!webModelIdSchema.safeParse(id).success || containsSecretValue(id)) continue
      const label = name.trim().replace(/\s+/gu, ' ')
      models.set(id, label && label.length <= 120 && !containsSecretValue(label) ? label : id)
    }
  }
  return {
    connected: info.connected !== false,
    login: info.connected === false ? 'unknown' : info.login,
    models: Array.from(models, ([id, name]) => ({ id, name })),
  }
}

export function createAgentInspector(
  processes: Pick<RuntimeServices['processManager'], 'startPipe' | 'stop'>,
  probe = probeNativeProvider,
) {
  // Discovery replaces the target objects, invalidating previous path/version results.
  const cache = new WeakMap<
    AgentTarget,
    Map<string, { until: number; result: Promise<WebProviderInfo> }>
  >()
  let running = 0
  async function check(target: AgentTarget, bound: Account) {
    running++
    try {
      const cwd = await mkdtemp(join(tmpdir(), 'teskra-inspect-'))
      try {
        return publicInfo(
          await probe({
            processes,
            cwd,
            runtime: bound.runtime,
            env: bound.env,
            protocol: target.protocol,
            command: target.command,
            args: target.args,
            onApproval: () => Promise.resolve(false),
            onDisconnect() {},
            onDelta() {},
          }),
        )
      } finally {
        await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
      }
    } finally {
      running--
    }
  }
  return async (target: AgentTarget, bound: Account, refresh = false) => {
    const entries =
      cache.get(target) ?? new Map<string, { until: number; result: Promise<WebProviderInfo> }>()
    cache.set(target, entries)
    const key = bound.identity
    const previous = entries.get(key)
    if (previous && (previous.until === Infinity || (!refresh && Date.now() < previous.until)))
      return previous.result
    requireWeb(running < 4, '正在检测其他工具，请稍后重试。')
    const current = { until: Infinity, result: check(target, bound) }
    entries.set(key, current)
    try {
      const info = await current.result
      current.until = Date.now() + (info.connected ? 60000 : 5000)
      return info
    } catch (error) {
      entries.delete(key)
      throw error
    }
  }
}
