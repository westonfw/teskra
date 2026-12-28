import { LockOutlined, UnlockOutlined } from '@ant-design/icons'
import { useEffect, useRef, useState } from 'react'
import { terminalRenderers } from '../terminal/renderers'
import { call, errorMessage, type RequestOf } from './client'

const clientId = crypto.randomUUID()
type Action = RequestOf<'terminal'>['action']

// One ordered transport per visible terminal. Never race a poll against a write
// or replay keystrokes when the outcome of a request is unknown.
export default function Terminal({ sessionId, enabled }: { sessionId: string; enabled: boolean }) {
  const container = useRef<HTMLDivElement>(null)
  const control = useRef<((action: 'claim' | 'release') => void) | null>(null)
  const [owner, setOwner] = useState(false)
  const [closed, setClosed] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    const el = container.current
    if (!el) return
    const renderer = terminalRenderers.get()
    let terminal = renderer.mount(el, { readOnly: true })
    terminal.fit()
    const resize = new ResizeObserver(() => terminal.fit())
    resize.observe(el)
    let stopped = false
    let owned = false
    let sending = false
    let cursor = 0
    let input = ''
    let controlAction: Action | undefined
    let timer: number | undefined
    setOwner(false)
    setNotice('')
    setError('')
    const request = (action: Action, text?: string) =>
      call(
        'terminal',
        { sessionId, clientId, action, after: cursor, ...(text !== undefined ? { text } : {}) },
        { keepalive: action === 'release' },
      )
    function handBack() {
      if (owned) {
        owned = false
        void request('release').catch(() => {
          /* Lease expires if this tab is closing offline. */
        })
      }
    }
    function onData(data: string) {
      if (stopped || !owned || !enabled) return
      if (input.length + data.length > 65536) {
        setError('输入过长，请拆分后再发送。')
        return
      }
      input += data
      if (!sending) void flush()
    }
    let binding = terminal.onData(onData)
    async function flush() {
      if (sending || stopped) return
      sending = true
      window.clearTimeout(timer)
      const action = controlAction ?? (input ? 'write' : 'read')
      const payload = action === 'write' ? input : undefined
      if (action === 'write' || action === 'release') input = ''
      controlAction = undefined
      let delay = 350
      try {
        const response = await request(action, payload)
        if (stopped) {
          if (response.owner && action === 'claim') await request('release')
          return
        }
        owned = enabled && response.owner && !response.closed
        setOwner(owned)
        setClosed(response.closed)
        if (action !== 'read') setError('')
        if (response.reset) {
          binding.dispose()
          terminal.dispose()
          terminal = renderer.mount(el!, { readOnly: true })
          binding = terminal.onData(onData)
          terminal.fit()
          setNotice('早期输出已截断，显示最近的终端记录。')
        }
        cursor = response.cursor
        if (response.data) terminal.write(response.data)
        if (!owned) input = ''
        terminal.setReadOnly(!owned)
      } catch (e) {
        if (stopped) return
        delay = 1600
        input = ''
        setError(errorMessage(e))
        terminal.setReadOnly(true)
        setOwner(false)
        handBack()
      } finally {
        sending = false
        if (!stopped)
          timer = window.setTimeout(() => void flush(), input || controlAction ? 0 : delay)
      }
    }
    control.current = (action) => {
      controlAction = action
      void flush()
    }
    window.addEventListener('pagehide', handBack)
    void flush()
    return () => {
      stopped = true
      control.current = null
      window.clearTimeout(timer)
      window.removeEventListener('pagehide', handBack)
      handBack()
      resize.disconnect()
      binding.dispose()
      terminal.dispose()
    }
  }, [sessionId, enabled])

  return (
    <section className="inspector tty" aria-label="会话终端">
      <header>
        <b>终端 · {closed ? '已结束' : owner ? '可输入' : '只读'}</b>
        {enabled && (
          <button
            data-action={owner ? 'release' : 'claim'}
            onClick={() => control.current?.(owner ? 'release' : 'claim')}
          >
            {owner ? (
              <>
                <LockOutlined />
                释放输入权
              </>
            ) : (
              <>
                <UnlockOutlined />
                {closed ? '启动终端' : '获取输入权'}
              </>
            )}
          </button>
        )}
      </header>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {notice && <small>{notice}</small>}
      <div className="terminal-mount" ref={container} />
    </section>
  )
}
