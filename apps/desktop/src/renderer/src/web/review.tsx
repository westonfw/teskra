import {
  ArrowLeftOutlined,
  CheckCircleOutlined,
  CommentOutlined,
  FileOutlined,
  FolderOutlined,
  ReloadOutlined,
} from '@ant-design/icons'
import type { NativeSession } from '@teskra/contracts'
import { useEffect, useState } from 'react'
import { call, errorMessage, operation, type ResponseOf } from './client'
import { refresh } from './store'
import './session-delivery.css'

interface Props {
  session: NativeSession
  enabled: boolean
}
type FileResult = ResponseOf<'files'>

function FileContents({
  session,
  enabled,
  file,
  path,
}: Props & { path: string; file: FileResult }) {
  const [target, setTarget] = useState<number | null>(null)
  const [note, setNote] = useState('')
  const [issue, setIssue] = useState('')
  const [result, setResult] = useState('')
  const [pending, setPending] = useState(false)
  const [submit] = useState(operation)
  const [offset, setOffset] = useState(0)
  const lines = (file.text ?? '').split('\n')
  const pageSize = 250
  const { version } = file
  const allowed =
    !session.direct && enabled && !!version && !pending && session.status !== 'uncertain'
  async function send() {
    if (!allowed || !target || !note.trim() || !version) return
    setPending(true)
    setIssue('')
    try {
      await submit('feedback', {
        sessionId: session.id,
        epoch: session.epoch,
        path,
        version,
        line: target,
        text: note.trim(),
      })
      setNote('')
      setTarget(null)
      setResult('反馈已发送至当前会话。')
      refresh()
    } catch (error) {
      setIssue(errorMessage(error))
    } finally {
      setPending(false)
    }
  }

  return (
    <>
      <div className="file-meta">
        <span>
          {lines.length} 行{version ? ' · ' + version.slice(0, 9) : ''}
        </span>
        {lines.length > pageSize && (
          <>
            <button disabled={!offset} onClick={() => setOffset(offset - pageSize)}>
              上一页
            </button>
            <button
              disabled={offset + pageSize >= lines.length}
              onClick={() => setOffset(offset + pageSize)}
            >
              下一页
            </button>
          </>
        )}
      </div>
      <div className="source" tabIndex={0} aria-label="文件内容">
        {lines.slice(offset, offset + pageSize).map((text, i) => {
          const line = i + offset + 1
          return (
            <div key={line} className={target === line ? 'marked' : ''}>
              <button
                disabled={!allowed}
                aria-label={'批注第 ' + String(line) + ' 行'}
                title="反馈这一行"
                data-line={line}
                onClick={() => {
                  setTarget(line)
                  setResult('')
                  setIssue('')
                }}
              >
                {line}
              </button>
              <code>{text}</code>
            </div>
          )
        })}
      </div>
      {target !== null ? (
        <div className="feedback">
          <b>
            <CommentOutlined />第 {target} 行反馈
          </b>
          <textarea
            rows={2}
            aria-label="行级反馈"
            disabled={!allowed}
            value={note}
            placeholder="描述需要修改的地方…"
            onChange={(e) => setNote(e.target.value)}
          />
          {issue && (
            <p className="error" role="alert">
              {issue}
            </p>
          )}
          <div className="buttons">
            <button
              onClick={() => {
                setNote('')
                setTarget(null)
              }}
              disabled={pending}
            >
              取消
            </button>
            <button
              className="primary"
              data-action="feedback"
              onClick={() => void send()}
              disabled={!note.trim() || !allowed}
            >
              发送反馈
            </button>
          </div>
        </div>
      ) : (
        <small role="status">
          {result || (allowed ? '点击行号可向当前会话发送反馈。' : '只读预览')}
        </small>
      )}
    </>
  )
}

function Changes({ diff, session, enabled }: Props & { diff: ResponseOf<'diff'> }) {
  const [preview, setPreview] = useState<ResponseOf<'sessionPreview'> | null>(null)
  const [pending, setPending] = useState(false)
  const [issue, setIssue] = useState('')
  const [completed, setCompleted] = useState('')
  const selection = {
    workspaceId: session.workspaceId,
    sessionId: session.id,
    epoch: session.epoch,
  }
  const canDeliver = enabled && !session.direct && !session.merged && !completed
  const idle = session.status === 'idle' && !session.queued
  const pin = canDeliver && idle ? preview : null
  const text = pin ? pin.patch : diff.text

  async function deliver() {
    if (!canDeliver || !idle || pending) return
    if (
      pin &&
      !window.confirm(
        '确认将 ' +
          pin.branch +
          ' 的提交 ' +
          pin.revision.slice(0, 12) +
          ' 快进合并到 ' +
          pin.baseBranch +
          '？\n将更新主工作区，合并后本会话仅供查看。',
      )
    )
      return
    setPending(true)
    setIssue('')
    try {
      if (pin) {
        const result = await call('sessionMerge', { ...selection, token: pin.token, confirm: true })
        setCompleted(result.revision.slice(0, 12) + ' 已合并到 ' + result.baseBranch + '。')
        setPreview(null)
        refresh()
      } else {
        setPreview(await call('sessionPreview', selection))
      }
    } catch (error) {
      setIssue(errorMessage(error))
      setPreview(null)
      refresh()
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="changes" tabIndex={0} aria-label="代码变更">
      {canDeliver && (
        <section className="session-delivery" aria-label="合并会话">
          {pin ? (
            <>
              <b>快进合并预览</b>
              <div>
                来源{' '}
                <code>
                  {pin.branch} · {pin.revision.slice(0, 12)}
                </code>
              </div>
              <div>
                目标{' '}
                <code>
                  {pin.baseBranch} · {pin.base.slice(0, 12)}
                </code>
              </div>
              <p>
                预览已过滤敏感内容，合并将包含全部提交。此操作不会自动测试或推送。预览 5
                分钟内有效。
              </p>
            </>
          ) : (
            <p>
              {idle
                ? '请先在会话工作树提交改动并释放终端，再预览要合入主工作区的提交。'
                : '会话空闲且没有排队消息后，可预览合并。'}
            </p>
          )}
          {issue && (
            <p role="alert" className="error">
              {issue}
            </p>
          )}
          <div className="buttons">
            {pin && (
              <button disabled={pending} onClick={() => setPreview(null)}>
                返回变更
              </button>
            )}
            <button
              className={pin ? 'primary' : ''}
              disabled={!idle || pending}
              data-action={pin ? 'sessionMerge' : 'sessionPreview'}
              onClick={() => void deliver()}
            >
              {pin ? (pending ? '正在合并…' : '确认合并…') : pending ? '正在预检…' : '预览合并'}
            </button>
          </div>
        </section>
      )}
      {completed && (
        <p className="session-delivery" role="status">
          {completed}
        </p>
      )}
      {!pin && !completed && !session.merged && (
        <details open className="preflight">
          <summary>合并预检</summary>
          {diff.preflight.length ? (
            <ul>
              {diff.preflight.map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
          ) : (
            <p>暂无预检结果</p>
          )}
        </details>
      )}
      {text ? (
        <pre>
          {text.split('\n').map((line, index) => {
            const style =
              line.startsWith('diff --git ') || line.startsWith('@@')
                ? 'hunk'
                : line.startsWith('+')
                  ? 'add'
                  : line.startsWith('-')
                    ? 'delete'
                    : ''
            return (
              <span className={style} key={index}>
                {line + '\n'}
              </span>
            )
          })}
        </pre>
      ) : (
        <div className="empty">
          <CheckCircleOutlined />
          {pin ? '没有可预览的文本变更，请在主机核对提交内容。' : '未发现代码变更'}
        </div>
      )}
    </div>
  )
}

export default function Review({ mode, session, enabled }: Props & { mode: 'files' | 'diff' }) {
  const [path, setPath] = useState('')
  const [file, setFile] = useState<FileResult | null>(null)
  const [diff, setDiff] = useState<ResponseOf<'diff'> | null>(null)
  const [issue, setIssue] = useState('')
  const [revision, reload] = useState(0)
  const sessionId = session.id
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setIssue('')
    setFile(null)
    setDiff(null)
    async function load() {
      try {
        if (mode === 'diff') {
          const value = await call('diff', { sessionId }, { signal })
          if (!signal.aborted) setDiff(value)
        } else {
          const value = await call('files', { sessionId, path }, { signal })
          if (!signal.aborted) setFile(value)
        }
      } catch (e) {
        if (!signal.aborted) setIssue(errorMessage(e))
      }
    }
    void load()
    return () => controller.abort()
  }, [mode, path, sessionId, revision])

  function navigate(next: string) {
    setFile(null)
    setPath(next)
  }
  return (
    <section
      className="inspector"
      aria-label={mode === 'diff' ? '变更审查' : session.direct ? '项目文件' : '工作树文件'}
    >
      <header>
        {path && (
          <button
            className="square"
            aria-label="上一级"
            onClick={() => navigate(path.split('/').slice(0, -1).join('/'))}
          >
            <ArrowLeftOutlined />
          </button>
        )}
        <b title={path}>
          {mode === 'diff' ? 'Git 变更' : path || (session.direct ? '项目文件' : '工作树文件')}
        </b>
        <button className="square" aria-label="刷新内容" onClick={() => reload(revision + 1)}>
          <ReloadOutlined />
        </button>
      </header>
      {issue ? (
        <p role="alert" className="error">
          {issue}
        </p>
      ) : diff ? (
        <Changes
          key={[session.id, session.epoch, session.seq].join('/')}
          diff={diff}
          session={session}
          enabled={enabled}
        />
      ) : file ? (
        file.text !== undefined ? (
          <FileContents file={file} path={path} enabled={enabled} session={session} />
        ) : (
          <div className="explorer">
            {!file.entries.length && <p className="empty">空文件夹</p>}
            {file.entries.map((item) => (
              <button
                key={item.name}
                onClick={() => navigate(path ? path + '/' + item.name : item.name)}
              >
                {item.directory ? <FolderOutlined /> : <FileOutlined />}
                <span>{item.name}</span>
              </button>
            ))}
          </div>
        )
      ) : (
        <p className="empty">正在读取…</p>
      )}
    </section>
  )
}
