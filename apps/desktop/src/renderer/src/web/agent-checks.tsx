import { ReloadOutlined } from '@ant-design/icons'
import type { WebAgentCheck, WebSnapshot } from '@teskra/contracts'
import { useState } from 'react'
import { call, errorMessage } from './client'
import { refresh } from './store'

function describe(check: WebAgentCheck) {
  switch (check.status) {
    case 'ready':
      return '已检测到，可新建对话'
    case 'not-found':
      return '没找到命令，请检查主机安装和 PATH'
    case 'check-failed':
      return '检测失败，请在主机检查可执行文件和版本命令'
    case 'unsupported':
      return (
        (check.version ? '版本不兼容' : '无法识别版本') +
        '，对话需要 ' +
        check.minimum +
        ' 或同一主版本的更新稳定版'
      )
    case 'no-adapter':
      return '尚未接入原生对话'
  }
}

export function AgentChecks({
  host,
  enabled,
  expanded,
}: {
  host: WebSnapshot
  enabled: boolean
  expanded: boolean
}) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [open, setOpen] = useState(expanded)
  async function detect() {
    if (pending || !enabled) return
    setOpen(true)
    setPending(true)
    setError('')
    try {
      await call('detectAgents', {})
      refresh()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setPending(false)
    }
  }
  return (
    <div className="agent-checks">
      <div>
        <button aria-expanded={open} onClick={() => setOpen(!open)}>
          {host.agents.length ? 'AI 工具检测' : '暂无可用的对话工具'} · {open ? '收起' : '查看详情'}
        </button>
        <button data-action="detect" disabled={!enabled || pending} onClick={() => void detect()}>
          <ReloadOutlined spin={pending} />
          {pending ? '检测中…' : '重新检测'}
        </button>
      </div>
      {open && (
        <div className="check-list" aria-live="polite">
          {host.agentChecks.map((check) => (
            <div key={check.agentType}>
              <strong>
                {check.name} {check.version}
              </strong>
              <span>
                {describe(check)}
                {check.headless && check.status !== 'ready' && '，可用于收件箱任务'}
              </span>
            </div>
          ))}
          <p>
            在启动 Web 服务的主机上安装并登录 CLI。修改 PATH
            后请重启服务。检测只检查工具和版本，登录状态会在发送时验证。
          </p>
        </div>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}
