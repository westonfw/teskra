import {
  ApiOutlined,
  AppstoreOutlined,
  BranchesOutlined,
  CheckSquareOutlined,
  CodeOutlined,
  DisconnectOutlined,
  FileSearchOutlined,
  FolderOpenOutlined,
  InboxOutlined,
  LockOutlined,
  LogoutOutlined,
  MenuOutlined,
  MessageOutlined,
  PlusOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  TeamOutlined,
} from '@ant-design/icons'
import { Drawer, Spin } from 'antd'
import type { NativeSession, WebSnapshot } from '@teskra/contracts'
import { lazy, Suspense, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Chat, NewSession } from './chat'
import { ToolsPanel } from './tools-panel'
import type { ToolChoice } from './tool-picker'
import { errorMessage } from './client'
import { choose, connect, logout, pair, refresh, useDesk } from './store'
import './style.css'

const Terminal = lazy(() => import('./terminal'))
const Review = lazy(() => import('./review'))
const Mailbox = lazy(() => import('./mailbox'))
const Jobs = lazy(() => import('./jobs'))
const modes = [
  ['chat', '会话', 'modeChat', <MessageOutlined key="chat" />],
  ['task', '任务', 'modeTask', <CheckSquareOutlined key="task" />],
  ['team', '团队', 'modeTeam', <TeamOutlined key="team" />],
] as const
type Mode = (typeof modes)[number][0]
const tabs = [
  ['chat', '对话', <MessageOutlined key="chat" />],
  ['files', '文件', <FolderOpenOutlined key="files" />],
  ['diff', '变更', <FileSearchOutlined key="diff" />],
  ['terminal', '终端', <CodeOutlined key="terminal" />],
  ['mailbox', '收件箱', <InboxOutlined key="mailbox" />],
] as const
type Tab = (typeof tabs)[number][0]

function Brand() {
  return (
    <div className="brand">
      <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true">
        <path fill="currentColor" d="M2 4h29l-5 7H2zM12 14h8v11l-8 5z" />
      </svg>
      Teskra
    </div>
  )
}

function Pairing({ issue }: { issue: string | null }) {
  const [code, setCode] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function submit() {
    if (pending || !code.trim()) return
    setPending(true)
    setError('')
    try {
      await pair(code.trim())
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setCode('')
      setPending(false)
    }
  }

  return (
    <main className="pairing">
      <section className="pair-shell">
        <div className="hero">
          <Brand />
          <div>
            <span className="eyebrow">AGENT WORKBENCH</span>
            <h1>连接开发工作台</h1>
            <p>在浏览器里接续对话、派发开发任务，或组建 AI 团队并行开发。</p>
          </div>
          <span className="host">
            <ApiOutlined />
            {location.host}
          </span>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <div className="key">
            <LockOutlined />
          </div>
          <h2>配对此设备</h2>
          <p>请先确认主机地址可信，再输入执行主机提供的一次性配对码。</p>
          <label htmlFor="code">配对码</label>
          <input
            id="code"
            autoFocus
            value={code}
            type="password"
            autoComplete="one-time-code"
            spellCheck={false}
            required
            disabled={pending}
            onChange={(e) => setCode(e.target.value)}
            placeholder="粘贴一次性配对码"
          />
          <button
            data-action="pair"
            className="primary"
            type="submit"
            disabled={pending || !code.trim()}
          >
            {pending ? '正在配对…' : '配对'}
          </button>
          {(error || issue) && (
            <p role="alert" className="error">
              {error || issue}
            </p>
          )}
          <small>
            <SafetyCertificateOutlined />
            Agent 凭据保留在执行主机上
          </small>
        </form>
      </section>
    </main>
  )
}

const statusLabels = { idle: '空闲', working: '执行中', paused: '已暂停', uncertain: '待核对' }
function Navigation({
  host,
  close,
  openPanel,
}: {
  host: WebSnapshot
  close: () => void
  openPanel: (panel: 'settings' | 'advanced') => void
}) {
  const { workspaceId, sessionId, issue } = useDesk()
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('')
  const sessions = host.sessions.filter((s) => s.workspaceId === workspaceId)
  const shown = sessions.filter((s) => s.title.toLowerCase().includes(filter.trim().toLowerCase()))
  const title = (s: NativeSession) =>
    host.agents.find((a) => a.agentType === s.agentType)?.name ?? s.agentType
  function select(id: string) {
    choose(workspaceId, id)
    close()
  }

  return (
    <nav className="left" aria-label="工作区与会话">
      <Brand />
      <label className="caption" htmlFor="workspace">
        工作区
      </label>
      <select
        id="workspace"
        value={workspaceId}
        disabled={!host.workspaces.length}
        onChange={(e) => {
          const id = e.target.value
          setFilter('')
          choose(id, host.sessions.find((s) => s.workspaceId === id)?.id)
          close()
        }}
      >
        {!host.workspaces.length && <option value="">没有可用工作区</option>}
        {host.workspaces.map((w) => (
          <option key={w.id} value={w.id}>
            {w.name}
          </option>
        ))}
      </select>
      {host.role === 'control' && (
        <button
          className="new"
          data-action="new"
          disabled={!workspaceId}
          onClick={() => select('')}
        >
          <PlusOutlined />
          新建会话
        </button>
      )}
      <div className="caption">
        会话<span>{sessions.length}</span>
      </div>
      {sessions.length > 4 && (
        <input
          className="search"
          aria-label="筛选会话"
          type="search"
          value={filter}
          placeholder="搜索会话"
          onChange={(e) => setFilter(e.target.value)}
        />
      )}
      <div className="sessions">
        {!shown.length && <p>{filter ? '未找到匹配的会话' : '暂无会话'}</p>}
        {shown.map((s) => (
          <button
            key={s.id}
            data-session={s.id}
            aria-current={s.id === sessionId}
            onClick={() => select(s.id)}
            title={s.title}
          >
            <span className={'dot ' + s.status} />
            <span className="summary">
              <b>{s.title}</b>
              <small>
                {title(s)} · {statusLabels[s.status]}
                {s.queued > 0 && ' · 排队 ' + String(s.queued)}
              </small>
            </span>
          </button>
        ))}
      </div>
      <div className="nav-actions">
        {host.role === 'control' && (
          <button data-action="settings" onClick={() => openPanel('settings')}>
            <SettingOutlined />
            AI 工具设置
          </button>
        )}
        <button data-action="advanced" onClick={() => openPanel('advanced')}>
          <AppstoreOutlined />
          高级功能
        </button>
      </div>
      <footer>
        <div className="host">
          {issue ? <DisconnectOutlined /> : <ApiOutlined />}
          <b>{location.host}</b>
        </div>
        <span>
          {host.role === 'control' ? '可操作' : '只读设备'} ·{' '}
          {host.credentialAvailable ? '凭据可用' : '使用主机 CLI 配置 · 桌面密钥库未启用'}
        </span>
        <button
          data-action="logout"
          onClick={() => void logout().catch((e) => setError(errorMessage(e)))}
        >
          <LogoutOutlined />
          退出配对
        </button>
        {error && <p role="alert">{error}</p>}
      </footer>
    </nav>
  )
}

function Workspace({ host }: { host: WebSnapshot }) {
  const { workspaceId, sessionId, chat, issue } = useDesk()
  const [menu, setMenu] = useState(false)
  const [mode, setMode] = useState<Mode>('chat')
  const [tab, setTab] = useState<Tab>('chat')
  const [panel, setPanel] = useState<'settings' | 'advanced' | null>(null)
  const [selection, setSelection] = useState<ToolChoice>()
  const workspace = host.workspaces.find((w) => w.id === workspaceId)
  const session = chat?.session ?? host.sessions.find((s) => s.id === sessionId)
  const canWrite = host.role === 'control' && !issue
  const title = session?.title ?? (host.role === 'read' ? '只读工作区' : '新建会话')
  useEffect(() => {
    setTab('chat')
  }, [workspaceId, sessionId])
  const close = () => {
    setMenu(false)
    setMode('chat')
    setTab('chat')
  }
  const navigation = (
    <Navigation
      host={host}
      close={close}
      openPanel={(next) => {
        setMenu(false)
        setSelection(session)
        setPanel(next)
      }}
    />
  )
  const sessionTool =
    host.agentChecks.find((a) => a.agentType === session?.agentType)?.name ?? session?.agentType
  const sessionAccount = session?.accountProfileId
    ? (host.profiles.find((p) => p.id === session.accountProfileId)?.name ?? '原账号不可用')
    : '主机 CLI 配置'
  const mailbox = tab === 'mailbox' && (
    <Suspense
      fallback={
        <div className="empty">
          <Spin />
        </div>
      }
    >
      <Mailbox key={workspaceId} host={host} workspaceId={workspaceId} enabled={canWrite} />
    </Suspense>
  )
  return (
    <div className="desk">
      <aside>{navigation}</aside>
      {panel === 'settings' && host.role === 'control' && (
        <ToolsPanel
          key={workspaceId}
          selection={selection}
          host={host}
          workspaceId={workspaceId}
          enabled={canWrite}
          close={() => setPanel(null)}
        />
      )}
      {panel === 'advanced' && (
        <Drawer title="高级功能" open size="min(440px, 100vw)" onClose={() => setPanel(null)}>
          <div className="advanced-tools">
            <h3>项目协作</h3>
            <p>从收件箱派发已准备好的任务，跟踪多工具执行与评审结果。</p>
            <button
              onClick={() => {
                setMode('chat')
                setTab('mailbox')
                setPanel(null)
              }}
              disabled={!workspace}
            >
              <InboxOutlined />
              工作区收件箱
            </button>
            <h3>会话工作树</h3>
            {!session && <p>选择会话后可检查文件、评审变更或打开终端。</p>}
            {tabs.map(([id, label, icon]) =>
              id === 'chat' || id === 'mailbox' ? null : (
                <button
                  key={id}
                  disabled={!session}
                  onClick={() => {
                    setMode('chat')
                    setTab(id)
                    setPanel(null)
                  }}
                >
                  {icon}
                  {label}
                </button>
              ),
            )}
            <h3>桌面端</h3>
            <p>
              自定义工作流编排、记忆和权限管理仍在 Teskra 桌面端。使用相同数据目录时，请先退出 Web
              宿主。
            </p>
          </div>
        </Drawer>
      )}
      <Drawer
        open={menu}
        title="工作台"
        placement="left"
        size={295}
        onClose={() => setMenu(false)}
        styles={{ body: { padding: 0 } }}
      >
        {menu && navigation}
      </Drawer>
      <main className="bench">
        <header className="bar">
          <button className="square mobile" aria-label="会话列表" onClick={() => setMenu(true)}>
            <MenuOutlined />
          </button>
          <div className="trail">
            <span>{mode === 'chat' ? workspace?.name || '工作区' : '工作区'}</span>
            <h1 title={mode === 'chat' ? title : workspace?.name}>
              {mode === 'chat' ? title : workspace?.name}
            </h1>
            {mode === 'chat' && session && (
              <small data-testid="binding">
                {sessionTool} · {sessionAccount} · {session.model ?? '跟随 CLI 配置'}
              </small>
            )}
          </div>
          {workspace && (
            <nav className="work-modes" aria-label="工作模式">
              {modes.map(([id, label, action, icon]) => (
                <button
                  key={id}
                  data-action={action}
                  aria-pressed={mode === id}
                  onClick={() => setMode(id)}
                >
                  {icon}
                  {label}
                  {id === 'chat' && mode !== 'chat' && chat?.pendingRequestId && (
                    <i aria-label="待审批" />
                  )}
                </button>
              ))}
            </nav>
          )}
          {host.role === 'read' && (
            <span className="readonly">
              <LockOutlined />
              只读
            </span>
          )}
          {mode === 'chat' && session && (
            <span className="isolation" title={session.worktreeId}>
              <BranchesOutlined />
              独立工作树
            </span>
          )}
          {host.role === 'control' && (
            <button
              className="square"
              aria-label="AI 工具设置"
              title="AI 工具设置"
              onClick={() => {
                setSelection(session)
                setPanel('settings')
              }}
            >
              <SettingOutlined />
            </button>
          )}
          <button className="square" aria-label="同步工作台" title="同步工作台" onClick={refresh}>
            <ReloadOutlined />
          </button>
        </header>
        {issue && (
          <div className="notice danger" role="alert">
            {issue}
            <button onClick={refresh}>重新连接</button>
          </div>
        )}
        {workspace && mode === 'chat' && (
          <div className="tabs">
            {tabs
              .filter(([id]) => session || id === 'chat' || id === 'mailbox')
              .map(([id, label, icon]) => (
                <button
                  key={id}
                  data-action={id}
                  aria-pressed={id === tab}
                  onClick={() => setTab(id)}
                >
                  {icon}
                  {!session && id === 'chat' ? '会话' : label}
                  {id === 'chat' && chat?.pendingRequestId && <i aria-label="待审批" />}
                </button>
              ))}
            {chat && (
              <small>
                已同步 <code data-testid="cursor">{chat.nextSeq}</code>
              </small>
            )}
          </div>
        )}
        {!workspace ? (
          <div className="empty">
            <FolderOpenOutlined />
            <h2>尚无已授权工作区</h2>
            <p>请在执行主机添加工作区并授予访问权限，再同步列表。</p>
            <button onClick={refresh}>
              <ReloadOutlined />
              同步列表
            </button>
          </div>
        ) : mode !== 'chat' ? (
          <Suspense
            fallback={
              <div className="empty">
                <Spin />
              </div>
            }
          >
            <Jobs host={host} workspaceId={workspaceId} mode={mode} enabled={canWrite} />
          </Suspense>
        ) : !sessionId && mailbox ? (
          mailbox
        ) : !sessionId ? (
          host.role === 'control' ? (
            <NewSession
              key={workspaceId}
              host={host}
              workspaceId={workspaceId}
              enabled={canWrite && panel !== 'settings'}
              manage={(choice) => {
                setSelection(choice)
                setPanel('settings')
              }}
            />
          ) : (
            <div className="empty">
              <LockOutlined />
              当前工作区还没有可查看的会话。
            </div>
          )
        ) : !chat ? (
          <div className="empty">
            <Spin />
            正在同步会话…
          </div>
        ) : (
          <div key={chat.session.id} className={'surfaces ' + (tab !== 'chat' ? 'split' : '')}>
            <Chat host={host} chat={chat} enabled={canWrite} />
            {mailbox}
            {tab !== 'chat' && tab !== 'mailbox' && (
              <Suspense
                fallback={
                  <div className="empty">
                    <Spin />
                  </div>
                }
              >
                {tab === 'terminal' ? (
                  <Terminal sessionId={sessionId} enabled={canWrite} />
                ) : (
                  <Review key={tab} mode={tab} session={chat.session} enabled={canWrite} />
                )}
              </Suspense>
            )}
          </div>
        )}
      </main>
    </div>
  )
}

function App() {
  const { host, connecting, issue } = useDesk()
  useEffect(connect, [])
  if (connecting)
    return (
      <div className="empty">
        <Spin />
        连接主机…
      </div>
    )
  return host ? <Workspace host={host} /> : <Pairing issue={issue} />
}

const root = document.getElementById('root')
if (!root) throw new Error('Missing web root')
createRoot(root).render(<App />)
