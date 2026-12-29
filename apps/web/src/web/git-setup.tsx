import { BranchesOutlined, LoadingOutlined, ReloadOutlined } from '@ant-design/icons'
import type { WebGitPreview } from '@teskra/contracts'
import { useEffect, useRef, useState } from 'react'
import { call, errorMessage } from './client'
import './git-setup.css'

type Props = {
  workspaceId: string
  name: string
  onClose: () => void
  onReady: () => void
}

const titles = {
  folder: '初始化 Git 仓库',
  unborn: '创建首次提交',
  detached: '选择工作分支',
  missing: '执行主机需要 Git',
  ready: 'Git 仓库已就绪',
}

function fileSize(size: number) {
  if (size < 1024) return size + ' B'
  if (size < 1024 * 1024) return Math.ceil(size / 1024) + ' KiB'
  return (size / (1024 * 1024)).toFixed(1) + ' MiB'
}

export default function GitSetup(props: Props) {
  return <SetupDialog key={props.workspaceId} {...props} />
}

function SetupDialog({ workspaceId, name, onClose, onReady }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [revision, setRevision] = useState(0)
  const [preview, setPreview] = useState<WebGitPreview>()
  const [selected, setSelected] = useState<number[]>([])
  const [ignore, setIgnore] = useState(false)
  const [existing, setExisting] = useState('')
  const [newBranch, setNewBranch] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void call('projectGitPreview', { workspaceId }, { signal }).then(
      (data) => {
        if (signal.aborted) return
        setIgnore(!!data.ignoreTemplate)
        setPreview(data)
      },
      (reason) => {
        if (!signal.aborted) setError(errorMessage(reason))
      },
    )
    return () => controller.abort()
  }, [workspaceId, revision])

  function refresh() {
    // Selection indices belong to one preview, even if the filenames look unchanged.
    setPreview(undefined)
    setSelected([])
    setExisting('')
    setNewBranch('')
    setError('')
    setRevision((v) => v + 1)
  }

  const state = preview?.state
  const files = preview?.files ?? []
  const branch = existing || newBranch.trim()
  const count = selected.length + Number(ignore)
  const loading = !preview && !error

  function actionLabel() {
    if (state === 'ready') return '继续'
    if (state === 'detached') return existing ? '切换到此分支' : '创建并切换分支'
    if (!selected.length) return ignore ? '仅提交 .gitignore' : '确认创建空提交'
    return '确认提交 ' + count + ' 个文件'
  }

  async function apply() {
    if (!preview || busy || error || state === 'missing') return
    if (state === 'ready') return onReady()
    setBusy(true)
    try {
      await call('projectGitApply', {
        workspaceId,
        token: preview.token,
        confirm: true,
        selected,
        createIgnore: ignore,
        ...(state === 'detached' && { branch }),
      })
      onReady()
    } catch (reason) {
      // A failed response may still have created a repository. Re-read before retrying.
      setError(errorMessage(reason))
      setPreview(undefined)
      setBusy(false)
    }
  }

  return (
    <dialog
      ref={dialog}
      className="git-setup"
      aria-labelledby="git-setup-title"
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) onClose()
      }}
    >
      <header>
        <h2 id="git-setup-title">
          <BranchesOutlined /> {state ? titles[state] : '设置 Git 仓库'}
        </h2>
        <bdi>{preview?.path ?? name}</bdi>
      </header>
      <fieldset disabled={busy} aria-busy={busy || loading}>
        {loading && (
          <p role="status">
            <LoadingOutlined /> 正在检查仓库和文件…
          </p>
        )}
        {error && <p role="alert">{error}</p>}
        {state === 'missing' && (
          <p>
            请在运行 Teskra Web 的电脑上安装 Git 2.28 或更高版本。Windows 请安装 Git for
            Windows，使用 WSL 时请在对应发行版内安装。确认在启动服务的终端能运行{' '}
            <code>git --version</code>，然后重启服务并重新配对。
          </p>
        )}
        {state === 'ready' && <p>可以创建隔离工作树，使用任务和团队模式了。</p>}
        {preview && state === 'detached' && (
          <>
            <p>
              HEAD 已游离。请从当前提交 <code>{preview.head?.slice(0, 10)}</code> 创建新分支
              {preview.branches.length ? '，也可以切换到指向同一提交的本地分支' : ''}。
            </p>
            {!!preview.branches.length && (
              <label>
                目标分支
                <select
                  data-action="gitBranchChoice"
                  value={existing}
                  onChange={(e) => setExisting(e.target.value)}
                >
                  <option value="">创建新分支</option>
                  {preview.branches.map((item) => (
                    <option key={item} value={item}>
                      切换到 {item}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {!existing && (
              <label>
                新分支名
                <input
                  data-action="gitBranch"
                  value={newBranch}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={255}
                  placeholder="例如 feature/start"
                  onChange={(e) => setNewBranch(e.target.value)}
                />
                {preview.branches.includes(branch) && <span>分支已存在，请从上方列表选择。</span>}
              </label>
            )}
          </>
        )}
        {preview && (state === 'folder' || state === 'unborn') && (
          <>
            <p>
              {state === 'folder'
                ? '将在此目录初始化仓库，默认分支为'
                : '当前仓库尚未提交，所在分支为'}{' '}
              <code>{preview.branch ?? 'main'}</code>。首次提交使用 Teskra
              身份，仅保存在本机，不会推送。
              {state === 'folder' && '原有直接会话将从列表隐藏，记录保留。新会话将使用隔离工作树。'}
            </p>
            {preview.ignoreTemplate && (
              <div className="git-ignore">
                <label>
                  <input
                    type="checkbox"
                    data-action="gitIgnore"
                    checked={ignore}
                    onChange={(e) => setIgnore(e.target.checked)}
                  />
                  生成并提交 .gitignore（推荐）
                </label>
                <details>
                  <summary>查看忽略规则</summary>
                  <pre>{preview.ignoreTemplate}</pre>
                </details>
              </div>
            )}
            {files.length ? (
              <section>
                <div className="git-selection">
                  <strong>
                    项目文件 · 已选 {selected.length} / {files.length}
                  </strong>
                  <button
                    data-action="gitSelectAll"
                    onClick={() =>
                      setSelected(selected.length === files.length ? [] : files.map((_, i) => i))
                    }
                  >
                    {selected.length === files.length ? '清空选择' : '全选'}
                  </button>
                </div>
                <div className="git-files">
                  {files.map((file, i) => (
                    <label key={file.path}>
                      <input
                        type="checkbox"
                        data-action="gitFile"
                        value={file.path}
                        checked={selected.includes(i)}
                        onChange={(e) =>
                          setSelected(
                            e.target.checked
                              ? [...selected, i]
                              : selected.filter((item) => item !== i),
                          )
                        }
                      />
                      <bdi>{file.path}</bdi>
                      <small>{fileSize(file.size)}</small>
                    </label>
                  ))}
                </div>
              </section>
            ) : (
              <p>没有可勾选的项目文件。</p>
            )}
            {preview.skipped > 0 && (
              <p>已跳过 {preview.skipped} 项，可能包含敏感文件、链接、嵌套仓库或超限文件。</p>
            )}
            <p className="git-note" role="status">
              {count === 0
                ? '本次将创建空提交。'
                : !selected.length
                  ? '本次只会提交 .gitignore。'
                  : '请确认勾选的文件中没有密钥或凭据。'}
              {files.length && !selected.length
                ? '任务和团队将看不到上方的项目文件。请勾选开发需要的文件。'
                : '未选文件保留在原目录，不会进入隔离工作树。'}
            </p>
          </>
        )}
      </fieldset>
      <footer>
        <button
          data-action="gitRefresh"
          aria-label="刷新预览"
          title="刷新预览"
          disabled={busy || loading}
          onClick={refresh}
        >
          <ReloadOutlined />
          <span>刷新</span>
        </button>
        <button data-action="gitCancel" disabled={busy} onClick={onClose}>
          取消
        </button>
        {preview && state !== 'missing' && (
          <button
            className="primary"
            data-action="gitApply"
            disabled={
              busy ||
              (state === 'detached' && !existing && (!branch || preview.branches.includes(branch)))
            }
            onClick={() => void apply()}
          >
            {busy ? (
              <>
                <LoadingOutlined /> 正在处理…
              </>
            ) : (
              actionLabel()
            )}
          </button>
        )}
      </footer>
    </dialog>
  )
}
