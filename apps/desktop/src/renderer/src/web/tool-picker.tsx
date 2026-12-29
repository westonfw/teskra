import { ReloadOutlined } from '@ant-design/icons'
import type { NativeSession, WebSnapshot, WebProviderInfo } from '@teskra/contracts'
import { useEffect, useState } from 'react'
import { call, errorMessage } from './client'

export type ToolChoice = Pick<NativeSession, 'agentType' | 'accountProfileId' | 'model'> & {
  hostCli?: true
}
const HOST_CLI = '@host-cli'
export function useToolPicker(
  host: WebSnapshot,
  workspaceId: string,
  agent: string,
  active: boolean,
  initial?: ToolChoice,
) {
  const selected = initial?.agentType === agent ? initial : undefined
  const [account, setAccount] = useState(selected?.accountProfileId ?? (selected ? HOST_CLI : ''))
  const [model, setModel] = useState(selected?.model ?? '')
  const [probe, setProbe] = useState<{ key: string; info?: WebProviderInfo; error?: string }>()
  const [retry, setRetry] = useState(0)
  const profiles = host.profiles.filter((p) => p.agentType === agent)
  const defaultProfile = profiles.find((p) => p.isDefault)
  const available = host.agents.some((a) => a.agentType === agent)
  const usingCli = account === HOST_CLI
  // Pin the resolved picker target for both handshake and create. Older
  // clients omitting both values still follow the host's per-tool default.
  const chosen = usingCli ? undefined : account || defaultProfile?.id
  const validAccount = usingCli || !chosen || profiles.some((p) => p.id === chosen && p.available)

  const canProbe = active && available && validAccount && host.role === 'control'
  const key = JSON.stringify([
    workspaceId,
    agent,
    account,
    defaultProfile?.id,
    host.toolRevision,
    retry,
  ])
  const current = canProbe && probe?.key === key ? probe : undefined
  const info = current?.info
  const pending = canProbe && !current
  const hasModel = !model || !!info?.models.some((m) => m.id === model)
  useEffect(() => {
    if (!canProbe) {
      // Settings can refresh the host's login/model cache while the composer
      // is covered. Read it again on return without discarding the draft.
      setProbe(undefined)
      setRetry(0)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    void call(
      'inspectAgent',
      {
        workspaceId,
        agentType: agent,
        ...(chosen ? { accountProfileId: chosen } : { hostCli: true as const }),
        refresh: retry > 0,
      },
      { signal },
    ).then(
      (info) => {
        if (!signal.aborted) setProbe({ key, info })
      },
      (e) => {
        if (!signal.aborted) setProbe({ key, error: errorMessage(e) })
      },
    )
    return () => controller.abort()
  }, [key, canProbe, workspaceId, agent, chosen, retry])

  function changeAccount(next: string) {
    setAccount(next)
    setModel('')
    setRetry(0)
  }
  const status = !available
    ? '工具不可用'
    : !validAccount
      ? '账号不可用，请切换账号'
      : pending
        ? '正在检查连接…'
        : current?.error ||
          (!info
            ? '等待检查连接'
            : info.connected === false
              ? '连接失败，请检查主机上的 CLI'
              : info.login === 'authenticated'
                ? 'CLI 已连接 · 已登录'
                : 'CLI 已连接 · 使用主机配置')
  return {
    pending,
    available,
    profiles,
    account,
    model,
    info,
    status,
    hasModel,
    defaultProfile,
    chosen,
    // Custom endpoints can work without an account login or a model catalog.
    usable: canProbe && hasModel && !!info && info.connected !== false,
    request: {
      workspaceId,
      agentType: agent,
      ...(chosen ? { accountProfileId: chosen } : { hostCli: true as const }),
      ...(model ? { model } : {}),
    },
    changeAccount,
    setModel,
    retry: () => setRetry((r) => r + 1),
  }
}

type Props = { picker: ReturnType<typeof useToolPicker>; disabled: boolean }

export function AccountAndModel({ picker: p, disabled }: Props) {
  return (
    <>
      <label>
        执行账号
        <select
          value={p.chosen ?? HOST_CLI}
          disabled={disabled || !p.available}
          onChange={(e) => p.changeAccount(e.target.value)}
        >
          <option value={HOST_CLI}>主机 CLI 配置{!p.defaultProfile && ' · 默认'}</option>
          {p.account && p.account !== HOST_CLI && !p.profiles.some((q) => q.id === p.account) && (
            <option value={p.account} disabled>
              账号不可用
            </option>
          )}
          {p.profiles.map((q) => (
            <option value={q.id} key={q.id} disabled={!q.available}>
              {q.name}
              {q.isDefault && ' · 默认'}
              {!q.available && ' · 不可用'}
            </option>
          ))}
        </select>
      </label>
      <label>
        模型
        <select
          aria-label="模型"
          value={p.model}
          disabled={disabled || !p.available || p.pending || (!p.info?.models.length && !p.model)}
          onChange={(e) => p.setModel(e.target.value)}
        >
          <option value="">{p.pending ? '正在读取…' : '跟随 CLI 配置（含自定义模型）'}</option>
          {!p.hasModel && (
            <option disabled value={p.model}>
              模型不可用，请重选
            </option>
          )}
          {p.info?.models.map((m) => (
            <option key={m.id} value={m.id} title={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      </label>
    </>
  )
}

export function Connection({ picker: p, disabled }: Props) {
  const ready = p.info?.connected
  return (
    <div className="tool-connection">
      <span role="status" className={ready ? 'ready' : ''}>
        <i />
        {p.status}
        {ready && !!p.info?.models.length && ' · ' + String(p.info.models.length) + ' 个模型'}
      </span>
      <button disabled={disabled || p.pending} data-action="inspect" onClick={p.retry}>
        <ReloadOutlined spin={p.pending} />
        检查连接
      </button>
    </div>
  )
}
