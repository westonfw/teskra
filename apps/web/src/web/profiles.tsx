import { Drawer } from 'antd'
import type { NativeSession, WebProfile, WebSnapshot } from '@teskra/contracts'
import { useEffect, useState } from 'react'
import { call, errorMessage, operation, type RequestOf, type ResponseOf } from './client'
import { choose, refresh, useDesk } from './store'
import { AccountAndModel, Connection, useToolPicker } from './tool-picker'
import './profiles.css'

const states = {
  ready: '已检测到登录配置',
  'login-required': '待在主机登录',
  limited: '额度受限',
  expired: '登录已过期',
  unknown: '状态未知',
}

function Setup({ setup }: { setup: NonNullable<WebProfile['setup']> }) {
  const { home, homeVariable, launch, shell } = setup
  // Show the host's values as data, never interpolate an arbitrary path into a command.
  return (
    <details className="tool-path">
      <summary>查看主机登录步骤</summary>
      <p>
        在执行主机新开一个 {shell === 'powershell' ? 'PowerShell' : '终端'} 窗口，先运行下方命令。
      </p>
      <code>
        {shell === 'powershell'
          ? '$env:' + homeVariable + " = Read-Host 'CLI Home'"
          : 'export ' + homeVariable + ' && IFS= read -r ' + homeVariable}
      </code>
      <p>在等待输入时粘贴下方目录，按回车确认。</p>
      <code>{home}</code>
      <p>在同一窗口运行下面的命令并按提示登录。若工具未加入 PATH，使用它在主机上的实际路径。</p>
      <code>{launch}</code>
      <p>完成后关闭该窗口，回到这里点击「检测状态」。请勿将密钥或登录码填入网页。</p>
    </details>
  )
}

type Management = { agentType: string; enabled: boolean; revision: number }

export function ProfilePanel({ agentType, enabled, revision }: Management) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [data, setData] = useState<ResponseOf<'profileList'>>()
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState('')
  const [reload, setReload] = useState(0)

  useEffect(() => {
    if (!open || !enabled) return
    const controller = new AbortController()
    const { signal } = controller
    setIssue('')
    void call('profileList', { agentType }, { signal }).then(
      (result) => {
        if (!signal.aborted) setData(result)
      },
      (e) => {
        if (!signal.aborted) setIssue(errorMessage(e))
      },
    )
    return () => controller.abort()
  }, [open, enabled, agentType, revision, reload])

  const disabled = busy || !enabled
  async function change(input: RequestOf<'profileChange'>) {
    if (disabled) return
    if (
      input.action === 'disable' &&
      !window.confirm('停用后，绑定该账号的会话需要重新启用账号才能继续。确认停用吗？')
    )
      return
    if (
      (input.action === 'setDefault' || input.action === 'clearDefault') &&
      !window.confirm('更改执行主机的默认账号会影响之后启动的会话和任务。确认更改吗？')
    )
      return
    setBusy(true)
    setIssue('')
    try {
      await call('profileChange', input)
      if (input.action === 'create') setName('')
      setReload((n) => n + 1)
      refresh()
    } catch (e) {
      setIssue(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="web-profiles">
      <button
        type="button"
        data-action="profiles"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        {open ? '收起账号档案' : '管理账号档案'}
      </button>
      {open && (
        <>
          {issue && (
            <p role="alert" className="error">
              {issue}
            </p>
          )}
          {!data && !issue && <p role="status">正在读取主机账号…</p>}
          {data && !data.supported && <p>该工具暂不支持托管账号，请沿用主机 CLI 配置。</p>}
          {data?.supported && (
            <>
              <p>
                已配置的 CLI
                和自定义模型可直接使用。需要多个账号时再添加档案，每个档案使用主机分配的独立目录，单独登录和配置工具。
              </p>
              <p>
                默认账号只影响之后启动的会话和任务。状态检测只检查本地配置，无法确认剩余额度或模型可用性。
              </p>
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  if (name.trim()) void change({ agentType, action: 'create', name: name.trim() })
                }}
              >
                <input
                  aria-label="账号名称"
                  placeholder="账号名称，如工作账号"
                  disabled={disabled}
                  required
                  maxLength={48}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
                <button
                  type="submit"
                  data-action="profileCreate"
                  disabled={disabled || !name.trim()}
                >
                  添加档案
                </button>
              </form>
              <p>仅填写名称，可用中英文、数字、空格、下划线和短横线。</p>
              {data.profiles.map((p) => {
                const target = { agentType, profileId: p.id }
                const selectable = p.enabled && (p.status === 'ready' || p.status === 'unknown')
                return (
                  <article key={p.id}>
                    <b>
                      {p.name}
                      {p.isDefault && ' · 默认'}
                    </b>
                    <p>
                      {!p.enabled && '已停用 · '}
                      {states[p.status]}
                      {p.status === 'limited' &&
                        p.limitedUntil &&
                        ' · 预计恢复 ' + new Date(p.limitedUntil).toLocaleString()}
                    </p>
                    <div className="tool-actions">
                      {p.enabled && (
                        <button
                          disabled={disabled || p.status === 'limited'}
                          data-action="profileDetect"
                          onClick={() => void change({ ...target, action: 'detect' })}
                        >
                          检测状态
                        </button>
                      )}
                      {(selectable || p.isDefault) && (
                        <button
                          disabled={disabled}
                          data-action="profileDefault"
                          onClick={() =>
                            void change({
                              ...target,
                              action: p.isDefault ? 'clearDefault' : 'setDefault',
                            })
                          }
                        >
                          {p.isDefault ? '恢复主机 CLI 默认' : '设为默认账号'}
                        </button>
                      )}
                      <button
                        disabled={disabled}
                        data-action={p.enabled ? 'profileDisable' : 'profileEnable'}
                        onClick={() =>
                          void change({ ...target, action: p.enabled ? 'disable' : 'enable' })
                        }
                      >
                        {p.enabled ? '停用' : '启用'}
                      </button>
                    </div>
                    {p.setup && <Setup setup={p.setup} />}
                  </article>
                )
              })}
            </>
          )}
        </>
      )}
    </section>
  )
}

type Continuation = { host: WebSnapshot; session: NativeSession; enabled: boolean }

function SwitchForm({ host, session, enabled }: Continuation) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState('')
  const [submit] = useState(operation)
  const p = useToolPicker(host, session.workspaceId, session.agentType, enabled, session)
  const disabled = busy || !enabled
  const other = p.chosen !== session.accountProfileId
  const valid = !disabled && other && p.usable && !!text.trim()
  async function start() {
    if (
      !valid ||
      !window.confirm(
        (session.direct ? '将直接修改主工作区，未做隔离。' : '') +
          '确认使用所选账号创建新会话并发送接续说明吗？会消耗模型额度，离开原会话将清空未发送的草稿。',
      )
    )
      return
    setBusy(true)
    setIssue('')
    try {
      const created = await submit('create', {
        ...p.request,
        ...(session.direct && { direct: true as const }),
        title: text.trim(),
      })
      if (useDesk.getState().sessionId === session.id) choose(session.workspaceId, created.id)
      else refresh()
    } catch (e) {
      setIssue(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="switch-profile">
      <p>
        额度用尽时可另选账号继续。原会话保留，只有下方填写的接续说明会发送给新会话。历史对话、草稿和排队消息不会复制。
      </p>
      <p className="notice">
        {session.direct
          ? '将直接修改主工作区，未做隔离。'
          : '会从项目基线创建新工作树，原工作树未合并的修改不会带入。'}
      </p>
      <div className="selectors">
        <AccountAndModel picker={p} disabled={disabled} />
      </div>
      <Connection picker={p} disabled={disabled} />
      {!other && <p>请切换执行账号。也可以在「设置 / AI 工具」中添加账号档案。</p>}
      <label>
        接续说明
        <textarea
          rows={6}
          maxLength={1024}
          placeholder="说明目标、已完成的工作和下一步…"
          disabled={disabled}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      {issue && (
        <p role="alert" className="error">
          {issue}
        </p>
      )}
      <button
        className="primary"
        disabled={!valid}
        data-action="continueAccount"
        onClick={() => void start()}
      >
        {busy ? '正在创建…' : '新建会话并发送'}
      </button>
    </section>
  )
}

export function SwitchAccount(props: Continuation) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button data-action="switchAccount" disabled={!props.enabled} onClick={() => setOpen(true)}>
        换号接续
      </button>
      {open && (
        <Drawer open size="min(510px, 100vw)" title="换号接续" onClose={() => setOpen(false)}>
          <SwitchForm {...props} />
        </Drawer>
      )}
    </>
  )
}
