import {
  ApiOutlined,
  CheckCircleOutlined,
  CodeOutlined,
  ExperimentOutlined,
  ReloadOutlined,
  StarFilled,
  StarOutlined,
} from '@ant-design/icons'
import { Drawer } from 'antd'
import type { WebAgentCheck, WebSnapshot } from '@teskra/contracts'
import { useState } from 'react'
import { call, errorMessage, operation } from './client'
import { choose, refresh, useDesk } from './store'
import { describe } from './agent-checks'
import { ProfilePanel } from './profiles'
import { AccountAndModel, Connection, useToolPicker, type ToolChoice } from './tool-picker'

const stateNames = {
  ready: '可对话',
  'not-found': '未检测到',
  'check-failed': '检测失败',
  unsupported: '版本不兼容',
  'no-adapter': '仅任务',
}
export function toolLabel(tool: WebAgentCheck) {
  return (
    tool.name +
    (tool.version ? ' CLI · ' + tool.version : '') +
    (tool.status === 'ready' ? '' : ' · ' + stateNames[tool.status])
  )
}

type Props = {
  host: WebSnapshot
  workspaceId: string
  enabled: boolean
  close: () => void
  selection: ToolChoice | undefined
}

function ToolDetails({
  host,
  workspaceId,
  enabled,
  close,
  tool,
  selection,
}: Props & { tool: WebAgentCheck }) {
  const project = host.workspaces.find((w) => w.id === workspaceId)
  const direct = project?.kind === 'folder'
  const canTest = !!project && (direct || project.ready !== false)
  const p = useToolPicker(host, workspaceId, tool.agentType, enabled && !!project, selection)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [submit] = useState(operation)
  const isDefault = host.defaultAgent === tool.agentType
  const disabled = !enabled || busy
  async function perform(action: 'test' | 'default') {
    if (disabled) return
    if (
      action === 'test' &&
      (!canTest ||
        !p.usable ||
        !window.confirm(
          direct
            ? '本次测试会在原文件夹中新建会话，直接修改主工作区，未做隔离。将向模型发送消息并消耗额度，未发送的草稿会清空。继续吗？'
            : '将为当前项目新建一个隔离会话，发送一条测试消息并打开对话。这会使用模型额度，离开当前页面时会清空未发送的草稿。继续吗？',
        ))
    )
      return
    setBusy(true)
    setError('')
    try {
      if (action === 'default') {
        await call('setDefaultAgent', { agentType: isDefault ? null : tool.agentType })
        refresh()
      } else {
        const created = await submit('create', {
          ...p.request,
          ...(direct && { direct: true as const }),
          title: '这是一次连接测试。不要使用任何工具，请只回复 OK。',
        })
        if (useDesk.getState().workspaceId === workspaceId) {
          choose(workspaceId, created.id)
          close()
        } else refresh()
      }
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="tool-detail">
      <div className="tool-diagnostic">
        <span>
          {tool.overridden ? '指定路径' : '自动查找'} · {describe(tool)}
        </span>
        {tool.headless && tool.status !== 'ready' && <span> 可用于收件箱任务。</span>}
      </div>
      {p.available && !project && <p>请先添加或选择项目，再检查连接和测试对话。</p>}
      {p.available && project && (
        <>
          <div className="selectors">
            <AccountAndModel picker={p} disabled={disabled} />
          </div>
          <Connection picker={p} disabled={disabled} />
          <p>使用自定义模型时，选择「跟随 CLI 配置」即可沿用工具设置，无需额外登录官方账号。</p>
          <p>检查连接只验证 CLI 握手。真实对话测试会创建会话并向模型发送消息，可能消耗额度。</p>
        </>
      )}
      <div className="tool-actions">
        {(p.available || isDefault) && (
          <button
            data-action="defaultAgent"
            onClick={() => void perform('default')}
            disabled={disabled}
          >
            {isDefault ? <StarFilled /> : <StarOutlined />}
            {isDefault ? '取消默认' : '设为默认'}
          </button>
        )}
        {p.available && (
          <button
            className="primary"
            data-action="testAgent"
            onClick={() => void perform('test')}
            disabled={!canTest || !p.usable || disabled}
          >
            <ExperimentOutlined />
            真实对话测试
          </button>
        )}
      </div>
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      <ProfilePanel agentType={tool.agentType} enabled={!disabled} revision={host.toolRevision} />
      <details className="tool-path">
        <summary>配置可执行文件</summary>
        <p>
          在运行 Web 服务的主机控制台输入下列命令。将占位内容替换为可信 CLI
          的绝对路径，设置保存在主机上。
        </p>
        <code>path {tool.agentType} &lt;可执行文件绝对路径&gt;</code>
        <p>恢复自动查找</p>
        <code>path {tool.agentType} --clear</code>
        <p>
          如启动时使用了 --agent-path，请先移除对应参数再重启。可以选择已有账号档案，或直接使用主机
          CLI 配置。
        </p>
      </details>
    </div>
  )
}

export function ToolsPanel(props: Props) {
  const { host, enabled, close } = props
  const [active, setActive] = useState(
    props.selection?.agentType ||
      host.defaultAgent ||
      host.agents[0]?.agentType ||
      host.agentChecks[0]?.agentType,
  )
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function rescan() {
    setError('')
    setPending(true)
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
    <Drawer
      open
      title="设置 / AI 工具"
      onClose={close}
      size="min(560px, 100vw)"
      className="tools-panel"
    >
      <div className="tool-heading">
        <div>
          <h3>命令行工具</h3>
          <p>默认工具用于新会话，保存在执行主机上。</p>
        </div>
        <button
          data-action="scanTools"
          disabled={!enabled || pending}
          onClick={() => void rescan()}
        >
          <ReloadOutlined spin={pending} />
          重新检测
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {host.agentChecks.map((tool) => (
        <section key={tool.agentType} className="tool-option">
          <button
            className="tool-summary"
            aria-expanded={active === tool.agentType}
            onClick={() => setActive(active === tool.agentType ? undefined : tool.agentType)}
          >
            <CodeOutlined />
            <b>{tool.name} CLI</b>
            {host.defaultAgent === tool.agentType && <StarFilled aria-label="默认工具" />}
            <small>{tool.version}</small>
            <span className={tool.status === 'ready' ? 'ready' : ''}>
              {tool.status === 'ready' && <CheckCircleOutlined />} {stateNames[tool.status]}
            </span>
          </button>
          {active === tool.agentType && (
            <ToolDetails {...props} enabled={enabled && !pending} tool={tool} />
          )}
        </section>
      ))}
      <section className="unsupported-tools">
        <h3>
          <ApiOutlined /> 其他接入方式
        </h3>
        <p>本机安装的桌面应用不会被当作命令行工具。</p>
        <dl>
          <dt>其他 CLI</dt>
          <dd>Gemini CLI 暂未接入原生对话</dd>
          <dt>桌面应用</dt>
          <dd>ChatGPT Desktop、Claude Desktop 暂未接入</dd>
          <dt>模型 API</dt>
          <dd>暂不支持直接配置 API 密钥</dd>
        </dl>
      </section>
    </Drawer>
  )
}
