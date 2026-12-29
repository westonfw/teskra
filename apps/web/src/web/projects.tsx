import {
  ArrowUpOutlined,
  BranchesOutlined,
  CloudDownloadOutlined,
  FolderAddOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  LoadingOutlined,
  PlusOutlined,
  ReloadOutlined,
  RightOutlined,
  SearchOutlined,
} from '@ant-design/icons'
import { Drawer } from 'antd'
import type { WebProject, WebProjectCandidate, WebSnapshot } from '@teskra/contracts'
import { useCallback, useEffect, useState } from 'react'
import { call, errorMessage, operation } from './client'
import { gitStatus } from './git-status'
import { ProjectAccess, selectedRoot } from './project-access'
import { refresh, useDesk } from './store'
import './projects.css'

type Props = {
  host: WebSnapshot
  workspaceId: string
  onClose: () => void
  onSetup: (project: WebProject) => void
  onSelect: (workspaceId: string, sessionId?: string) => void
}

type Actions = {
  onSetup: Props['onSetup']
  onSelect: Props['onSelect']
  run: (label: string, task: () => Promise<void>) => void
  reload: () => void
}

// Only expose results for the current directory, project or refresh request.
function useRead<T>(read: (signal: AbortSignal) => Promise<T>): { data?: T; error?: string } {
  const [result, setResult] = useState<{ read: typeof read; data?: T; error?: string }>()
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void read(signal).then(
      (data) => {
        if (!signal.aborted) setResult({ read, data })
      },
      (error) => {
        if (!signal.aborted) setResult({ read, error: errorMessage(error) })
      },
    )
    return () => controller.abort()
  }, [read])
  return result?.read === read ? result : {}
}

function Pending({ error, label }: { error: string | undefined; label: string }) {
  return error ? (
    <p className="error" role="alert">
      {error}
    </p>
  ) : (
    <p role="status">
      <LoadingOutlined /> {label}…
    </p>
  )
}

const sections = [
  ['projectCatalog', '项目列表'],
  ['projectAdd', '添加项目'],
  ['projectTrees', '工作树'],
] as const
type Section = (typeof sections)[number][0]

export default function Projects({ host, workspaceId, onClose, onSelect, onSetup }: Props) {
  const control = host.role === 'control'
  const issue = useDesk((s) => s.issue)
  const [section, setSection] = useState<Section>(
    control && !host.workspaces.length ? 'projectAdd' : 'projectCatalog',
  )
  const [revision, setRevision] = useState(0)
  const [grantNotice, setGrantNotice] = useState<{ message: string; path: string | undefined }>()
  const [busy, setBusy] = useState('')
  const [failure, setFailure] = useState('')
  const catalog = useRead(
    useCallback(
      (signal: AbortSignal) => call('projectList', workspaceId ? { workspaceId } : {}, { signal }),
      [revision, control, workspaceId],
    ),
  )
  function reload() {
    setGrantNotice(undefined)
    setFailure('')
    setRevision((value) => value + 1)
    refresh()
  }
  function run(label: string, task: () => Promise<void>) {
    if (busy || issue) return
    setBusy(label)
    setFailure('')
    void task()
      .catch((error) => setFailure(errorMessage(error)))
      .finally(() => setBusy(''))
  }
  const actions = { onSelect, onSetup, run, reload }
  const projects = catalog.data?.projects.filter((p) => control || !p.hidden) ?? []
  return (
    <Drawer
      open
      title="项目管理"
      className="projects-panel"
      size="min(620px, 100vw)"
      onClose={onClose}
      keyboard={!busy}
      mask={{ closable: !busy }}
      closable={!busy}
      extra={
        <button data-action="projectRefresh" onClick={reload} disabled={!!busy}>
          <ReloadOutlined /> 刷新
        </button>
      }
    >
      <div className="projects-top">
        <div className="projects-nav" role="group" aria-label="项目管理">
          {sections.map(
            ([id, name]) =>
              (id !== 'projectAdd' || control) && (
                <button
                  key={id}
                  data-action={id}
                  disabled={!!busy}
                  aria-pressed={id === section}
                  onClick={() => {
                    setFailure('')
                    setGrantNotice(undefined)
                    setSection(id)
                  }}
                >
                  {name}
                </button>
              ),
          )}
        </div>
        {!control && <p>只读设备可以查看项目和工作树。</p>}
        {(busy || failure || issue) && (
          <Pending error={failure || issue || undefined} label={busy} />
        )}
      </div>
      <fieldset
        className="projects-body"
        disabled={!!busy || !!issue}
        aria-busy={!!busy}
        onChange={() => setFailure('')}
      >
        {!catalog.data ? (
          <Pending error={catalog.error} label="正在读取主机项目" />
        ) : section === 'projectAdd' && control ? (
          <>
            {grantNotice && (
              <p className="project-access-notice" role="status">
                {grantNotice.message}
              </p>
            )}
            <ProjectAccess
              catalog={catalog.data}
              workspaceId={workspaceId}
              run={run}
              changed={(message, path) => {
                reload()
                setGrantNotice({ message, path })
              }}
            />
            {catalog.data.roots.length > 0 && (
              <AddProject
                roots={catalog.data.roots}
                initialRoot={selectedRoot(catalog.data, grantNotice?.path)}
                {...actions}
              />
            )}
          </>
        ) : section === 'projectTrees' ? (
          <Trees
            projects={projects.filter((p) => !p.hidden && !p.unavailable)}
            host={host}
            workspaceId={workspaceId}
            {...actions}
          />
        ) : (
          <Catalog projects={projects} workspaceId={workspaceId} control={control} {...actions} />
        )}
      </fieldset>
    </Drawer>
  )
}

function kindName(project: WebProjectCandidate | WebProject) {
  if (project.ready) return 'Git 仓库'
  if (project.kind === 'folder' && !project.gitState) return '普通文件夹'
  return gitStatus(project).reason
}

const changes = { hide: '隐藏', restore: '恢复', remove: '移除' } as const
function Catalog({
  projects,
  workspaceId,
  control,
  onSelect,
  onSetup,
  run,
  reload,
}: Actions & {
  projects: WebProject[]
  workspaceId: string
  control: boolean
}) {
  function change(project: WebProject, action: keyof typeof changes) {
    const hint =
      action === 'remove'
        ? '将从主机项目列表移除，磁盘文件会保留。'
        : action === 'hide'
          ? '将对所有设备隐藏此项目，可在这里恢复。'
          : '恢复后，已配对设备可以再次访问此项目。'
    if (
      !window.confirm(
        changes[action] + '「' + project.name + '」？\n' + (project.path || '') + '\n' + hint,
      )
    )
      return
    run('正在' + changes[action] + '项目', async () => {
      await call('projectChange', { workspaceId: project.id, action, confirm: true })
      reload()
    })
  }
  return (
    <>
      {[false, true].map((hidden) => {
        const items = projects.filter((project) => project.hidden === hidden)
        if (hidden && !items.length) return null
        return (
          <section key={String(hidden)} className="projects-stack">
            <h3>
              {hidden ? '已隐藏' : '主机项目'} · {items.length}
            </h3>
            {!items.length && (
              <p>
                {!control
                  ? '主机尚未开放项目。'
                  : projects.length
                    ? '所有项目都已隐藏。可在下方恢复。'
                    : '选择「添加项目」打开已有目录或创建新项目。'}
              </p>
            )}
            {items.map((project) => (
              <div key={project.id} className="projects-card">
                <div className="projects-info">
                  <strong>
                    <FolderOutlined /> {project.name}{' '}
                    {workspaceId === project.id && <span className="projects-badge">当前</span>}
                  </strong>
                  {control && project.path && <code>{project.path}</code>}
                  <p>
                    {project.unavailable
                      ? '项目不可用，请在主机检查路径和权限。'
                      : kindName(project)}
                  </p>
                </div>
                <div className="projects-buttons">
                  {!hidden && (
                    <button
                      data-action="projectSelect"
                      disabled={project.unavailable}
                      onClick={() => onSelect(project.id)}
                    >
                      打开
                    </button>
                  )}
                  {control && (
                    <>
                      {!hidden && !project.unavailable && !project.ready && (
                        <button data-action="projectGitSetup" onClick={() => onSetup(project)}>
                          {gitStatus(project).action}
                        </button>
                      )}
                      {hidden ? (
                        <button
                          data-action="projectRestore"
                          onClick={() => change(project, 'restore')}
                        >
                          恢复
                        </button>
                      ) : (
                        <button data-action="projectHide" onClick={() => change(project, 'hide')}>
                          隐藏
                        </button>
                      )}
                      <button
                        className="danger"
                        data-action="projectRemove"
                        onClick={() => change(project, 'remove')}
                      >
                        移除
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </section>
        )
      })}
      {control && <p>已配对设备共享此项目列表。隐藏和移除都保留磁盘文件。</p>}
    </>
  )
}

function Directory({
  directory,
  navigate,
}: {
  directory: { path: string }
  navigate: (path: string) => void
}) {
  const { data, error } = useRead(
    useCallback((signal: AbortSignal) => call('projectBrowse', directory, { signal }), [directory]),
  )
  if (!data) return <Pending error={error} label="正在浏览主机目录" />
  const parent = data.parent
  return (
    <div className="projects-directory" role="group" aria-label="主机子目录">
      {parent && (
        <button data-action="projectParent" onClick={() => navigate(parent)}>
          <ArrowUpOutlined /> 上级目录
        </button>
      )}
      {data.entries.map((entry) => (
        <button key={entry.path} data-action="projectEntry" onClick={() => navigate(entry.path)}>
          <FolderOutlined /> <span>{entry.name}</span> <RightOutlined />
        </button>
      ))}
      {!data.entries.length && <p>没有可浏览的子目录。</p>}
      {data.truncated && <p>这里只显示部分子目录。可在上方直接输入完整路径。</p>}
    </div>
  )
}

const modes = [
  ['projectOpen', '打开已有', <FolderOpenOutlined key="open" />],
  ['projectNew', '新建', <FolderAddOutlined key="new" />],
  ['projectClone', '克隆', <CloudDownloadOutlined key="clone" />],
  ['projectBatch', '批量导入', <SearchOutlined key="batch" />],
] as const
type Mode = (typeof modes)[number][0]

function AddProject({
  roots,
  initialRoot,
  ...actions
}: { roots: string[]; initialRoot: string } & Actions) {
  const [mode, setMode] = useState<Mode>('projectOpen')
  const [path, setPath] = useState(initialRoot)
  const [directory, setDirectory] = useState<{ path: string } | null>({ path })
  const [candidates, setCandidates] = useState<WebProjectCandidate[]>()
  function navigate(path: string, browse = true) {
    setPath(path)
    setCandidates(undefined)
    setDirectory(browse ? { path } : null)
  }
  const target = path.trim()
  const { run, onSelect } = actions
  const create = mode === 'projectNew' || mode === 'projectClone'
  return (
    <>
      <div className="projects-modes" role="group" aria-label="添加方式">
        {modes.map(([id, label, icon]) => (
          <button
            key={id}
            data-action={id}
            aria-pressed={mode === id}
            onClick={() => {
              setMode(id)
              setCandidates(undefined)
            }}
          >
            {icon}
            {label}
          </button>
        ))}
      </div>
      <div className="projects-stack">
        <label>
          主机授权目录
          <select
            data-action="projectRoot"
            value={roots.includes(path) ? path : ''}
            onChange={(e) => navigate(e.target.value)}
          >
            <option value="" disabled>
              选择授权目录 · {roots.length} 个
            </option>
            {roots.map((root) => (
              <option key={root} value={root}>
                {root}
              </option>
            ))}
          </select>
        </label>
        <form
          className="projects-row"
          onSubmit={(e) => {
            e.preventDefault()
            if (target) navigate(target)
          }}
        >
          <label>
            {create ? '保存到' : mode === 'projectBatch' ? '扫描目录' : '项目目录'}
            <input
              data-action="projectPath"
              value={path}
              placeholder="执行主机上的绝对路径"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => navigate(e.target.value, false)}
            />
          </label>
          <button data-action="projectBrowse" disabled={!target}>
            进入目录
          </button>
        </form>
        {directory && !candidates && <Directory directory={directory} navigate={navigate} />}
      </div>
      {mode === 'projectOpen' && (
        <>
          <p>可打开 Git 仓库或普通文件夹。普通文件夹可直接对话，也可在打开后启用 Git。</p>
          <button
            className="primary"
            data-action="projectSubmit"
            disabled={!target}
            onClick={() =>
              run('正在检查并打开项目', async () => {
                const project = await call('projectInspect', { path: target })
                await add([project], onSelect, project.containing)
              })
            }
          >
            <FolderOpenOutlined /> 打开此目录
          </button>
        </>
      )}
      {create && (
        <NewProject key={mode} clone={mode === 'projectClone'} parent={target} {...actions} />
      )}
      {mode === 'projectBatch' && (
        <>
          <p>扫描当前目录及三层子目录，最多列出 50 个 Git 仓库。可进入子目录缩小扫描范围。</p>
          <button
            data-action="projectScan"
            disabled={!target}
            onClick={() =>
              run('正在扫描 Git 仓库', async () => {
                setCandidates(undefined)
                setCandidates(await call('projectScan', { path: target }))
              })
            }
          >
            <SearchOutlined /> 扫描 Git 仓库
          </button>
          {candidates && <Candidates items={candidates} {...actions} />}
        </>
      )}
    </>
  )
}

const trust = '\n\nAI 工具可能读取项目配置、运行命令和修改文件。确认信任并向已配对设备开放？'
async function add(
  projects: WebProjectCandidate[],
  onSelect: Props['onSelect'],
  containing = false,
) {
  const names = projects.map((p) => kindName(p) + ' · ' + p.path).join('\n')
  const title = containing
    ? '所选目录位于 Git 仓库内，是否打开所属仓库？'
    : '将打开 ' + projects.length + ' 个项目'
  if (!window.confirm(title + trust + '\n\n' + names)) return
  const [first] = await call('projectAdd', { paths: projects.map((p) => p.path), trust: true })
  if (!first) throw new Error('没有添加项目，请刷新项目列表。')
  onSelect(first.id)
}

function cloneSource(value: string) {
  try {
    const url = new URL(value)
    if (!/^https:\/\/[^/]/i.test(value) || /[?#%\\@\s]/.test(value) || url.username || url.password)
      return null
    return (
      decodeURIComponent(url.pathname)
        .replace(/\/+$/, '')
        .split('/')
        .pop()
        ?.replace(/\.git$/i, '') || null
    )
  } catch {
    return null
  }
}

function NewProject({
  parent,
  clone,
  run,
  onSelect,
}: Actions & { parent: string; clone: boolean }) {
  const [kind, setKind] = useState<WebProject['kind']>('git')
  const [url, setUrl] = useState('')
  const [name, setName] = useState<string>()
  const source = cloneSource(url.trim())
  const value = name ?? source ?? ''
  const disabled = !parent || !value.trim() || (clone && !source)
  function create() {
    if (disabled) return
    const description = clone
      ? '克隆 ' + url.trim()
      : kind === 'git'
        ? '新建 Git 仓库'
        : '新建普通文件夹'
    if (!window.confirm(description + '\n保存到 ' + parent + '\n目录名 ' + value.trim() + trust))
      return
    run(clone ? '正在克隆仓库' : '正在创建项目', async () => {
      const project = await call('projectCreate', {
        parent,
        name: value.trim(),
        kind,
        ...(clone ? { url: url.trim() } : {}),
        trust: true,
      })
      onSelect(project.id)
    })
  }
  return (
    <form
      className="projects-stack"
      onSubmit={(e) => {
        e.preventDefault()
        create()
      }}
    >
      {clone ? (
        <label>
          HTTPS 仓库地址
          <input
            data-action="projectUrl"
            type="url"
            autoComplete="off"
            spellCheck={false}
            value={url}
            placeholder="https://example.com/team/project.git"
            maxLength={2048}
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
      ) : (
        <label>
          项目类型
          <select
            data-action="projectKind"
            value={kind}
            onChange={(e) => setKind(e.target.value === 'folder' ? 'folder' : 'git')}
          >
            <option value="git">Git 仓库</option>
            <option value="folder">普通文件夹</option>
          </select>
        </label>
      )}
      <label>
        新目录名
        <input
          data-action="projectName"
          value={value}
          onChange={(e) => setName(e.target.value)}
          placeholder="例如 my-project"
          maxLength={128}
          autoComplete="off"
        />
      </label>
      {clone ? (
        <p className={url && !source ? 'error' : ''}>
          请使用可公开访问的 HTTPS 仓库地址，勿包含账号、密钥、查询参数或锚点。
        </p>
      ) : (
        <p>
          {kind === 'git'
            ? '创建时生成一次空提交，可直接使用隔离工作树。'
            : '可直接在原目录对话，也可稍后启用 Git 并选择首次提交的文件。'}
        </p>
      )}
      <button data-action="projectSubmit" disabled={disabled} className="primary">
        {clone ? '克隆并打开' : '创建并打开'}
      </button>
    </form>
  )
}

const batchLimit = 50

function Candidates({ items, run, onSelect }: Actions & { items: WebProjectCandidate[] }) {
  const [paths, setPaths] = useState<string[]>([])
  if (!items.length) return <p>未找到可导入的 Git 仓库。可更换扫描目录或直接「打开已有」。</p>
  return (
    <div className="projects-stack">
      <div className="projects-row">
        <strong>
          已选 {paths.length} / {items.length} · 每次最多 {batchLimit} 个
        </strong>
        <button
          onClick={() =>
            setPaths(paths.length ? [] : items.slice(0, batchLimit).map((item) => item.path))
          }
        >
          {paths.length ? '清空选择' : items.length > batchLimit ? '选择前 50 个' : '全选'}
        </button>
      </div>
      <div className="projects-directory">
        {items.map((item) => {
          const checked = paths.includes(item.path)
          return (
            <label key={item.path}>
              <input
                type="checkbox"
                data-action="projectPick"
                value={item.path}
                checked={checked}
                disabled={!checked && paths.length >= batchLimit}
                onChange={() =>
                  setPaths(
                    checked ? paths.filter((path) => path !== item.path) : [...paths, item.path],
                  )
                }
              />
              <span className="projects-info">
                <strong>
                  {item.name} · {kindName(item)}
                </strong>
                <code>{item.path}</code>
              </span>
            </label>
          )
        })}
      </div>
      <button
        className="primary"
        data-action="projectSubmit"
        disabled={!paths.length}
        onClick={() =>
          run('正在导入项目', () =>
            add(
              items.filter((item) => paths.includes(item.path)),
              onSelect,
            ),
          )
        }
      >
        导入所选项目
      </button>
    </div>
  )
}

const states = {
  creating: '正在创建',
  ready: '就绪',
  dirty: '有改动',
  conflict: '有冲突',
  merged: '已合并',
  discarded: '已丢弃',
  missing: '目录缺失',
  orphaned: '已孤立',
}

function Trees({
  projects,
  workspaceId,
  host,
  ...actions
}: Actions &
  Pick<Props, 'workspaceId' | 'host'> & {
    projects: WebProject[]
  }) {
  const [id, setId] = useState(workspaceId)
  const project = projects.find((p) => p.id === id) ?? projects[0]
  if (!project) return <p>没有可用项目。请先打开 Git 仓库。</p>
  return (
    <>
      <label>
        选择项目
        <select
          data-action="treeProject"
          value={project.id}
          onChange={(e) => setId(e.target.value)}
        >
          {projects.map((p) => (
            <option value={p.id} key={p.id}>
              {p.name}
              {host.role === 'control' && p.path ? ' · ' + p.path : ''}
            </option>
          ))}
        </select>
      </label>
      {!project.ready && (
        <div className="projects-row projects-hint">
          <p>{gitStatus(project).reason}，暂时无法新建工作树。</p>
          {host.role === 'control' && (
            <button data-action="projectGitSetup" onClick={() => actions.onSetup(project)}>
              {gitStatus(project).action}
            </button>
          )}
        </div>
      )}
      {project.kind === 'git' && (
        <>
          {host.role === 'control' && project.ready && (
            <NewTree key={project.id} host={host} workspaceId={project.id} {...actions} />
          )}
          <TreeList workspaceId={project.id} control={host.role === 'control'} {...actions} />
        </>
      )}
    </>
  )
}

function NewTree({
  host,
  workspaceId,
  run,
  onSelect,
}: Actions & Pick<Props, 'workspaceId' | 'host'>) {
  const [name, setName] = useState('')
  const [agent, setAgent] = useState(host.defaultAgent)
  const [post] = useState(operation)
  const agentType =
    host.agents.find((a) => a.agentType === agent)?.agentType ?? host.agents[0]?.agentType
  if (!agentType) return <p>新建工作树需要可对话的 AI 工具，请在「AI 工具」检查主机 CLI。</p>
  return (
    <form
      className="projects-stack projects-hint"
      onSubmit={(e) => {
        e.preventDefault()
        if (!name.trim()) return
        run('正在创建工作树', async () => {
          const session = await post('create', {
            workspaceId,
            agentType,
            title: name.trim(),
            empty: true,
          })
          onSelect(workspaceId, session.id)
        })
      }}
    >
      <div className="projects-row projects-tree-form">
        <label>
          工作树名称
          <input
            data-action="treeName"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={128}
            autoComplete="off"
            placeholder="例如 优化首页"
          />
        </label>
        <label>
          AI 工具
          <select
            data-action="treeAgent"
            value={agentType}
            onChange={(e) => setAgent(e.target.value)}
          >
            {host.agents.map((a) => (
              <option key={a.agentType} value={a.agentType}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <button className="primary" disabled={!name.trim()} data-action="treeCreate">
          <PlusOutlined /> 新建工作树
        </button>
      </div>
      <p>创建独立分支和空会话，沿用 CLI 配置。发送首条消息后才会调用模型。</p>
    </form>
  )
}

function TreeList({
  workspaceId,
  control,
  onSelect,
  run,
}: Actions & { workspaceId: string; control: boolean }) {
  const [revision, setRevision] = useState(0)
  const { data, error } = useRead(
    useCallback(
      (signal: AbortSignal) => call('projectTrees', { workspaceId }, { signal }),
      [workspaceId, revision],
    ),
  )
  if (!data) return <Pending error={error} label="正在读取工作树" />
  return (
    <>
      {[false, true].map((archived) => {
        const items = data.filter((t) => t.archived === archived)
        if (archived && !items.length) return null
        return (
          <section className="projects-stack" key={String(archived)}>
            <h3>
              {archived ? '已归档' : '工作树'} · {items.length}
            </h3>
            {!items.length && <p>此项目还没有活跃的工作树。</p>}
            {items.map((tree) => (
              <div key={tree.id} className="projects-card">
                <div className="projects-info">
                  <strong>
                    <BranchesOutlined /> {tree.title || tree.branch}
                  </strong>
                  {tree.title && <code>{tree.branch}</code>}
                  <p>
                    {tree.sessionId ? '会话' : '任务'} · {states[tree.state]} · 基于{' '}
                    {tree.baseBranch}
                  </p>
                </div>
                <div className="projects-buttons">
                  {tree.sessionId && !archived && (
                    <button
                      data-action="treeOpen"
                      onClick={() => onSelect(workspaceId, tree.sessionId)}
                    >
                      打开会话
                    </button>
                  )}
                  {control && tree.sessionId && (
                    <button
                      data-action={archived ? 'treeRestore' : 'treeArchive'}
                      disabled={!tree.canArchive}
                      title={
                        tree.canArchive
                          ? undefined
                          : '工作树正在使用，请先结束运行、排队消息或终端后刷新。'
                      }
                      onClick={() =>
                        run(archived ? '正在恢复工作树' : '正在归档工作树', async () => {
                          await call('projectArchive', {
                            workspaceId,
                            worktreeId: tree.id,
                            archived: !archived,
                          })
                          setRevision((v) => v + 1)
                          refresh()
                        })
                      }
                    >
                      {archived ? '恢复' : '归档'}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </section>
        )
      })}
      {control && <p>归档会保留分支和磁盘文件。任务工作树在这里仅供查看。</p>}
    </>
  )
}
