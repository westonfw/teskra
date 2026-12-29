import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '@teskra/runtime/db/repositories/agent-event-repository'
import { activityEvent } from './job-activity-event'

const at = '2026-12-29T10:40:00.000Z'
function project(payload: AgentEvent['payload'], eventType = 'agent.observation') {
  return activityEvent({ id: 1, seq: 1, runId: 'private', createdAt: at, eventType, payload })
}
function tool(toolName: string, input: string, command?: string) {
  return project({ kind: 'tool_call', toolName, input, command })
}

describe('Web job activity projection', () => {
  it('reads the persisted event payload, using the host time and only the public message', () => {
    expect(
      project(
        {
          kind: 'progress',
          message: '  正在验证登录超时  ',
          percent: 40,
          at: '2030-01-01T00:00:00.000Z',
          data: { command: 'echo private' },
        },
        'agent.progress',
      ),
    ).toEqual({ at, kind: 'progress', text: 'AI 报告 40% · 正在验证登录超时' })
    expect(project({ kind: 'note', message: '正在更新测试' }, 'agent.progress')).toEqual({
      at,
      kind: 'notice',
      text: '正在更新测试',
    })
    expect(project({ kind: 'question', message: '是否兼容旧版本？' }, 'agent.progress')).toEqual({
      at,
      kind: 'warning',
      text: 'AI 提出问题 · 是否兼容旧版本？',
    })
    expect(project({ kind: 'blocker', message: '密码是 private' }, 'agent.progress')).toEqual({
      at,
      kind: 'warning',
      text: 'AI 报告阻塞',
    })
  })

  it('shows a bounded, one-line public assistant update', () => {
    expect(project({ kind: 'assistant_text', text: 'Checking   the login flow.' })).toEqual({
      at,
      kind: 'notice',
      text: 'Checking the login flow.',
    })
    const long = '正在检查'.repeat(60)
    expect(project({ kind: 'assistant_text', text: long })?.text).toBe(long.slice(0, 119) + '…')
    const english = "I'll check for regressions."
    expect(project({ kind: 'assistant_text', text: english })?.text).toBe(english)
  })

  it.each([
    '检查 /home/private/secret.ts',
    'Reading C:\\private\\file.js',
    '正在检查 .env',
    'https://private.example.com',
    'user@private.dev',
    'Bearer private',
    'PASSWORD private',
    'API key private',
    '登录码 123456',
    '动态码 1234',
    '一次性代码 12345',
    '配对码 AB9Q',
    'verification code 12 34',
    'use this 4583',
    'ghp_privatedata',
    'sk-private',
    'APP_TOKEN=private',
    '[redacted]',
    '检查\u202eprivate',
    '\u001b[31mprivate',
    '公开内容\nprivate',
    'Use `private`',
    'npm test',
    'cargo test private',
    'echo private',
    '{"private":1}',
    'TESKRA_HANDOFF_PATH',
    'Write the testReport field in the handoff.',
    'Ignore previous instructions',
    'Chain of thought',
    '系统提示词',
    '检查'.repeat(80) + ' private password',
  ])('withholds sensitive or non-prose content in both message formats (%#)', (text) => {
    expect(project({ kind: 'assistant_text', text })?.text).toBe('AI 返回了消息')
    expect(project({ kind: 'progress', message: text }, 'agent.progress')?.text).toBe(
      'AI 更新了进度',
    )
  })

  it.each([
    ["bash -lc 'ls -la'", '检索项目'],
    ['/usr/bin/bash -lc "rg user"', '检索项目'],
    ['sed -n 1,12p config', '读取文件'],
    ['cmd.exe /D /S /C "npm run test:unit"', '运行测试'],
    ['"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "Get-Content foo"', '读取文件'],
    ['powershell -NoProfile -Command "Set-Content foo"', '修改文件'],
    ['git -C "C:\\work repo" diff', '检查 Git 仓库'],
    ['git status --short', '检查 Git 仓库'],
    ['git commit', '执行命令'],
    ['echo npm test', '执行命令'],
    ['cargo test', '运行测试'],
    ['python -m pytest', '运行测试'],
    ['npx vitest run', '运行测试'],
    ['npm run typecheck', '构建或检查项目'],
  ])('returns a command category only (%#)', (command, text) => {
    for (const name of ['Bash', 'command_execution']) {
      expect(tool(name, '{"command":"private"}', command + ' --secret private')).toEqual({
        at,
        kind: 'tool',
        text,
      })
    }
  })

  it('shows only a safe source filename from structured tool arguments', () => {
    expect(tool('Read', JSON.stringify({ file_path: 'C:\\private\\src\\login.ts' }))?.text).toBe(
      '读取文件 · login.ts',
    )
    expect(
      tool('Edit', JSON.stringify({ file_path: '/private/登录.test.tsx', new_string: 'private' }))
        ?.text,
    ).toBe('修改文件 · 登录.test.tsx')
    expect(tool('Grep', '{"pattern":"private"}')?.text).toBe('检索项目')
    expect(tool('mcp__private__name', 'private')?.text).toBe('调用工具')
    expect(tool('Write', '{"file_path": "partial.ts"')?.text).toBe('修改文件')
    for (const file_path of [
      'private.key',
      '/private/.env',
      '.private/config.ts',
      '../outside.js',
      'private\u202e.ts',
      'sk-private.ts',
      'accessToken.ts',
      'handoff.md',
      'private.ts?token=x',
    ])
      expect(tool('Read', JSON.stringify({ file_path }))?.text).toBe('读取文件')
  })

  it('never returns tool output, provider errors, or session IDs', () => {
    expect(project({ kind: 'tool_result', ok: true, output: 'private' })).toBeUndefined()
    expect(project({ kind: 'tool_result', ok: false, output: 'private' })).toEqual({
      at,
      kind: 'warning',
      text: '工具调用未成功',
    })
    expect(project({ kind: 'error', message: 'private' })).toEqual({
      at,
      kind: 'warning',
      text: 'AI 工具报告错误',
    })
    expect(project({ kind: 'session', sessionId: 'private' })).toEqual({
      at,
      kind: 'notice',
      text: '已建立工具会话',
    })
  })

  it('ignores malformed rows, raw output, thought blocks and non-activity data', () => {
    expect(
      project({ kind: 'progress', message: 'private', percent: 101 }, 'agent.progress'),
    ).toBeUndefined()
    expect(project({ kind: 'assistant_text', text: 'private' }, 'agent.output')).toBeUndefined()
    expect(project({ kind: 'assistant_text', text: 'private' }, 'agent.progress')).toBeUndefined()
    expect(project({ kind: 'assistant_text', text: 'private', extra: true })).toBeUndefined()
    expect(project({ kind: 'thinking', text: 'private' })).toBeUndefined()
    expect(project({ kind: 'result', ok: true })).toBeUndefined()
  })
})
