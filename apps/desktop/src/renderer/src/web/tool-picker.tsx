import { ReloadOutlined } from '@ant-design/icons'
import type { NativeSession, WebSnapshot, WebProviderInfo } from '@teskra/contracts'
import { useEffect, useState } from 'react'
import { call, errorMessage } from './client'

export type ToolChoice = Pick<NativeSession, 'agentType' | 'accountProfileId' | 'model'>
export function useToolPicker(
  host: WebSnapshot,
  workspaceId: string,
  agent: string,
  active: boolean,
  initial?: ToolChoice,
) {
  const selected = initial?.agentType === agent ? initial : undefined
  const [account, setAccount] = useState(selected?.accountProfileId ?? '')
  const [model, setModel] = useState(selected?.model ?? '')
  const [probe, setProbe] = useState<{ key: string; info?: WebProviderInfo; error?: string }>()
  const [retry, setRetry] = useState(0)
  const profiles = host.profiles.filter((p) => p.agentType === agent)
  const defaultProfile = profiles.find((p) => p.isDefault)
  const available = host.agents.some((a) => a.agentType === agent)
  const validAccount = account
    ? profiles.some((p) => p.id === account && p.available)
    : defaultProfile?.available !== false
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
        ...(account ? { accountProfileId: account } : {}),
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
  }, [key, canProbe, workspaceId, agent, account, retry])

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
          (info?.connected === false
            ? '连接失败，请检查主机上的 CLI'
            : info?.login === 'authenticated'
              ? '已登录'
              : info?.login === 'unauthenticated'
                ? '未登录，请在执行主机登录'
                : '登录状态未知')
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
    usable:
      canProbe &&
      hasModel &&
      !pending &&
      !current?.error &&
      info?.connected !== false &&
      info?.login !== 'unauthenticated',
    request: {
      workspaceId,
      agentType: agent,
      ...(account ? { accountProfileId: account } : {}),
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
          value={p.account}
          disabled={disabled || !p.available}
          onChange={(e) => p.changeAccount(e.target.value)}
        >
          <option value="">
            {p.defaultProfile ? '默认 · ' + p.defaultProfile.name : '主机 CLI 账号'}
          </option>
          {p.account && !p.profiles.some((q) => q.id === p.account) && (
            <option value={p.account} disabled>
              账号不可用
            </option>
          )}
          {p.profiles.map((q) => (
            <option value={q.id} key={q.id} disabled={!q.available}>
              {q.name}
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
          <option value="">{p.pending ? '正在读取…' : '工具默认模型'}</option>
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
  const ready = p.info?.login === 'authenticated'
  return (
    <div className="tool-connection">
      <span role="status" className={ready ? 'ready' : ''}>
        <i />
        {p.status}
        {p.info?.connected &&
          (p.info.models.length
            ? ' · ' + String(p.info.models.length) + ' 个模型'
            : ' · 未返回模型列表')}
      </span>
      <button disabled={disabled || p.pending} data-action="inspect" onClick={p.retry}>
        <ReloadOutlined spin={p.pending} />
        检查连接
      </button>
    </div>
  )
}
