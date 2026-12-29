import { FolderOpenOutlined, SafetyOutlined, SettingOutlined } from '@ant-design/icons'
import type { WebProjectGrant } from '@teskra/contracts'
import { useState } from 'react'
import { call, type ResponseOf } from './client'
import './project-access.css'

type Catalog = ResponseOf<'projectList'>
type Props = {
  catalog: Catalog
  workspaceId: string
  run: (label: string, task: () => Promise<void>) => void
  changed: (message: string, path?: string) => void
}

// Paths here are display suggestions only. The host validates and pins every
// selection before it can be used for browsing or project registration.
function parentDirectory(path: string | undefined, windows: boolean) {
  if (!path) return
  const separator = windows ? '\\' : '/'
  const index = path.lastIndexOf(separator)
  if (index <= (windows ? 2 : 0)) return
  return path.slice(0, index)
}

function unquote(value: string) {
  return value.length > 1 && value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1)
    : value
}

export function selectedRoot(catalog: Catalog, preferred?: string) {
  const windows = catalog.pathStyle === 'windows'
  function key(path: string) {
    return windows
      ? path.toLowerCase().replaceAll('/', '\\').replace(/\\+$/u, '')
      : path.replace(/\/+$/u, '')
  }
  return (
    (preferred && catalog.roots.find((root) => key(root) === key(preferred))) ||
    catalog.roots[0] ||
    ''
  )
}

export function ProjectAccess(props: Props) {
  const { catalog } = props
  if (!catalog.grants) {
    return (
      <section className="projects-hint projects-stack">
        <h3>{catalog.roots.length ? '需要其他目录？' : '主机尚未开放项目目录'}</h3>
        <p>
          此连接只能使用执行主机开放的目录。请让主机管理员在启动服务时指定项目父目录，完成后刷新此页。
        </p>
        <details className="projects-more">
          <summary>查看主机设置方法</summary>
          <p>
            启动 Web 服务时添加 <code>--root "D:\Projects"</code> 或{' '}
            <code>--root "/home/user/projects"</code>。请使用主机上的真实路径。
          </p>
          <p>
            服务已经运行时，可在显示配对码的那个窗口输入 <code>allow 目录绝对路径</code>
            。这是服务内的指令，无法在新终端中执行。
          </p>
        </details>
      </section>
    )
  }
  const editor = <GrantEditor {...props} grants={catalog.grants} />
  if (!catalog.roots.length) return editor
  return (
    <details className="project-grants-manage">
      <summary data-action="projectManageGrants">
        <SettingOutlined /> 管理目录授权{' '}
        <span>
          {catalog.roots.length} 个可用
          {catalog.grantWarning || catalog.grants.some((g) => g.state !== 'active')
            ? ' · 需要核对'
            : ''}
        </span>
      </summary>
      {editor}
    </details>
  )
}

function GrantEditor({
  catalog,
  workspaceId,
  run,
  changed,
  grants,
}: Props & { grants: WebProjectGrant[] }) {
  const [value, setValue] = useState('')
  const [remember, setRemember] = useState(!catalog.grantWarning)
  const windows = catalog.pathStyle === 'windows'
  const project = catalog.projects.find((p) => p.id === workspaceId && !p.unavailable)
  const suggestion = parentDirectory(project?.path, windows)
  const target = unquote(value)
  const known = grants.find((g) => g.path === target && g.state === 'active')

  function allow(path: string, save: boolean) {
    if (!path.trim()) return
    const duration = save
      ? '记住此授权，下次本机启动时将核对目录身份和启动范围后恢复。'
      : '本次服务停止后失效。若此前已记住此目录，将同时清除保存的记录。'
    if (
      !window.confirm(
        '授权以下目录和所有子目录？\n\n' +
          path +
          '\n\n所有已配对的控制设备都可以在此浏览、创建和导入项目。\n' +
          duration,
      )
    )
      return
    run('正在授权目录', async () => {
      await call('projectGrant', { action: 'allow', path, remember: save, confirm: true })
      changed(save ? '已记住授权，可以浏览并添加项目。' : '已授权，服务停止后失效。', path)
    })
  }
  function revoke(grant: WebProjectGrant) {
    if (
      !window.confirm(
        '撤销此目录的授权？\n\n' +
          grant.path +
          '\n\n将清除这条授权记录。已添加的项目和磁盘文件会保留，其他目录授权仍然有效。',
      )
    )
      return
    run('正在撤销目录授权', async () => {
      await call('projectGrant', { action: 'revoke', path: grant.path, confirm: true })
      changed('已撤销这条目录授权，已添加的项目不受影响。')
    })
  }
  return (
    <section className="project-grants projects-stack">
      <form
        className="projects-stack projects-hint"
        onSubmit={(e) => {
          e.preventDefault()
          allow(target, remember)
        }}
      >
        <h3>
          <SafetyOutlined /> {catalog.roots.length ? '授权其他目录' : '选择项目目录'}
        </h3>
        <p>
          选择项目所在的文件夹或多个项目的上级目录。授权后，所有控制设备都能浏览其中的子目录、创建和导入项目。
        </p>
        <div className="projects-row">
          <label>
            本机目录
            <input
              data-action="projectGrantPath"
              placeholder={windows ? '例如 D:\\Projects' : '例如 /home/user/projects'}
              value={value}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setValue(e.target.value)}
            />
          </label>
          {catalog.directoryPicker && (
            <button
              type="button"
              data-action="projectPickDirectory"
              onClick={() =>
                run('请在本机窗口选择文件夹', async () => {
                  const picked = await call('projectPickDirectory', {})
                  if (picked) setValue(picked)
                })
              }
            >
              <FolderOpenOutlined /> 选择文件夹
            </button>
          )}
        </div>
        {suggestion && !catalog.roots.includes(suggestion) && (
          <button
            className="grant-parent"
            type="button"
            data-action="projectGrantParent"
            onClick={() => setValue(suggestion)}
          >
            <span>使用当前项目的上级目录</span>
            <bdi>{suggestion}</bdi>
          </button>
        )}
        {catalog.grantWarning && (
          <p className="error" role="alert">
            {catalog.grantWarning}
          </p>
        )}
        <label className="grant-duration">
          <input
            type="checkbox"
            data-action="projectGrantRemember"
            checked={remember}
            disabled={!!catalog.grantWarning}
            onChange={(e) => setRemember(e.target.checked)}
          />
          记住授权，下次启动自动恢复
        </label>
        <button
          type="submit"
          className="primary"
          data-action="projectGrant"
          disabled={!target.trim() || known?.remembered === remember}
        >
          {known
            ? known.remembered === remember
              ? '此目录已授权'
              : '更新授权'
            : remember
              ? '授权并浏览'
              : '仅本次授权并浏览'}
        </button>
      </form>
      {grants.length > 0 && (
        <div className="projects-stack">
          <h3>目录授权记录</h3>
          {grants.map((g) => (
            <div className="projects-card" key={g.path}>
              <div className="projects-info">
                <bdi>{g.path}</bdi>
                <p>
                  {g.state === 'changed'
                    ? '目录不可用或已变化，请核对后重新授权。'
                    : g.state === 'inactive'
                      ? '已记住，当前启动范围未包含此目录。'
                      : g.remembered
                        ? '已记住'
                        : '仅本次有效'}
                </p>
              </div>
              <div className="projects-buttons">
                {g.state !== 'active' ? (
                  <button data-action="projectRegrant" onClick={() => allow(g.path, g.remembered)}>
                    重新授权
                  </button>
                ) : (
                  !catalog.grantWarning && (
                    <button
                      data-action="projectGrantToggle"
                      onClick={() => allow(g.path, !g.remembered)}
                    >
                      {g.remembered ? '改为仅本次' : '记住授权'}
                    </button>
                  )
                )}
                <button data-action="projectRevoke" onClick={() => revoke(g)}>
                  撤销
                </button>
              </div>
            </div>
          ))}
          <p>撤销后，已添加的项目仍可使用。其他已授权的上级目录也可能覆盖同一路径。</p>
        </div>
      )}
    </section>
  )
}
