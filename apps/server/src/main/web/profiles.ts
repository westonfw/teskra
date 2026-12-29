import { randomUUID } from 'node:crypto'
import type {
  AgentAccountProfile,
  NativeSession,
  WebApi,
  WebProfile,
  WorkspaceRuntimeRef,
} from '@teskra/contracts'
import { isRuntimeCompatible } from '@teskra/runtime/agents/accounts/account-profile-runtime-resolver'
import { containsSecretValue } from '@teskra/runtime/redact'
import type { RuntimeServices } from '@teskra/runtime/runtime/compose'
import type { TeskraRuntime } from '@teskra/runtime/runtime/facade'
import { requireWeb, unwrap } from './common'

// Login happens on the execution host. The paired controller may see the
// generated directory and the registry's public CLI name, but never the
// configured launcher path, external CLI homes, credentials or login output.
function setup(services: RuntimeServices, p: AgentAccountProfile): WebProfile['setup'] {
  if (!p.enabled || p.authType !== 'subscription' || !p.configHome) return
  const adapter = services.profileAdapters.get(p.agentId)
  const definition = services.registry.get(p.agentId)
  const homeVariable = adapter?.reservedEnvKeys[0]
  if (!adapter || !definition || !homeVariable || !/^\w+$/.test(homeVariable)) return
  const login = adapter.buildLoginCommand(p)
  if (!login.ok) return
  const argv = [definition.executable.command, ...login.data.args]
  if (
    !argv.every((arg) => /^[A-Za-z0-9_.-]+$/.test(arg)) ||
    /[\p{Cc}\p{Cf}]/u.test(p.configHome) ||
    containsSecretValue(p.configHome)
  )
    return
  return {
    homeVariable,
    home: p.configHome,
    launch: argv.join(' '),
    shell: p.runtime.kind === 'windows' ? 'powershell' : 'posix',
  }
}

export function createWebProfiles(
  services: RuntimeServices,
  runtime: TeskraRuntime,
  current: () => WorkspaceRuntimeRef,
  sessions: () => NativeSession[],
  busy: (workspaceId: string, worktreeId?: string) => boolean,
  changed: () => void,
) {
  const account = runtime.account
  const updating = new Set<string>()

  const supported = (agentId: string) =>
    services.registry.has(agentId) && services.profileAdapters.has(agentId)

  async function list(
    agentId: string,
    authorize: () => void,
  ): Promise<WebApi['profileList']['response']> {
    authorize()
    if (!supported(agentId)) return { supported: false, profiles: [] }
    const entries = unwrap(await account.list({ agentId }))
    const defaultId = unwrap(await account.getDefault({ agentId }))
    authorize()
    return {
      supported: true,
      profiles: entries
        .filter((p) => isRuntimeCompatible(p, current()))
        .map((p) => {
          const hint = setup(services, p)
          return {
            id: p.id,
            name: p.name,
            status: p.status,
            isDefault: p.id === defaultId,
            enabled: p.enabled,
            ...(p.limitedUntil && { limitedUntil: p.limitedUntil }),
            ...(hint && { setup: hint }),
          }
        }),
    }
  }

  async function change(input: WebApi['profileChange']['request'], authorize: () => void) {
    authorize()
    const { agentType: agentId, action } = input
    requireWeb(supported(agentId), '该工具暂不支持托管账号。')
    requireWeb(!updating.has(agentId), '账号设置正在更新，请稍后再试。')
    updating.add(agentId)
    try {
      if (action === 'create') {
        requireWeb(!containsSecretValue(input.name), '请使用不含凭据的账号名称。')
        const existing = unwrap(await account.list({ agentId }))
        const ref = current()
        requireWeb(unwrap(services.runtimeFor(ref)).hostNative)
        requireWeb(
          !existing.some(
            (p) => isRuntimeCompatible(p, ref) && p.name.toLowerCase() === input.name.toLowerCase(),
          ),
          '同名账号已存在，请使用已有账号或更换名称。',
        )
        authorize()
        unwrap(
          await account.create({
            agentId,
            name: input.name,
            runtime: ref,
            authType: 'subscription',
            slug: randomUUID().replaceAll('-', ''),
          }),
        )
      } else {
        const id = input.profileId
        const p = unwrap(await account.get({ id }))
        requireWeb(
          p && p.agentId === agentId && isRuntimeCompatible(p, current()),
          '账号与当前工具或主机环境不匹配。',
        )
        authorize()
        if (action === 'enable') {
          requireWeb(!p.enabled, '账号已启用，请刷新。')
          unwrap(await account.enable({ id }))
        } else if (action === 'clearDefault') {
          requireWeb(
            unwrap(await account.getDefault({ agentId })) === id,
            '默认账号已变化，请刷新。',
          )
          authorize()
          unwrap(await account.setDefault({ agentId, profileId: null }))
        } else {
          requireWeb(p.enabled, '账号已停用，请先启用。')
          if (action === 'setDefault') {
            requireWeb(p.status === 'ready' || p.status === 'unknown', '请先核对账号状态。')
            unwrap(await account.setDefault({ agentId, profileId: id }))
          } else if (action === 'disable') {
            requireWeb(
              !sessions().some(
                (s) => s.accountProfileId === id && busy(s.workspaceId, s.worktreeId),
              ) && ![...services.nativeSlots.values()].some((s) => s.accountProfileId === id),
              '账号仍有会话、终端或排队消息，请先结束相关操作。',
            )
            const result = await account.disable({ id })
            requireWeb(result.ok, '账号仍有运行中的任务或无法停用，请在主机核对。')
          } else {
            requireWeb(
              p.status !== 'limited',
              '登录检测不能解除用量限制，请等待额度恢复或切换账号。',
            )
            unwrap(await account.detect({ id }))
          }
        }
      }
      changed()
      authorize()
    } finally {
      updating.delete(agentId)
    }
  }
  return { list, change }
}
