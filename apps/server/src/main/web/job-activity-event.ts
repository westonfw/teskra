import {
  agentObservationSchema,
  agentProgressEventSchema,
  type WebJobActivityEntry,
} from '@teskra/contracts'
import type { AgentEvent } from '@teskra/runtime/db/repositories/agent-event-repository'
import { containsSecretValue, looksLikeSecretKey } from '@teskra/runtime/redact'

function sensitive(value: string) {
  return (
    containsSecretValue(value) ||
    looksLikeSecretKey(value) ||
    /bearer|authorization|\b(?:key|auth|pin|otp)\b|apikey|cookie|passphrase|passcode|(?:verification|pairing|security|access|one time|login)\s*code|密钥|秘钥|口令|密码|令牌|凭据|验证码|登录码|动态码|配对码|认证码|授权码|一次性(?:代码|码)/iu.test(
      value,
    )
  )
}

// Validate the entire message before shortening it. A fragment of a fenced block,
// credential or handoff must never turn into an apparently safe progress message.
function publicMessage(value: string) {
  if (
    !/^(?:[\p{Script=Han}a-zA-Z0-9 ，。、！？…,.!?]|(?<=[a-zA-Z])['’](?=[a-zA-Z]))+$/u.test(
      value,
    ) ||
    sensitive(value) ||
    /[a-z0-9]{20}|\d{4}|\.\S/iu.test(value) ||
    /teskra|handoff|runId|testReport|testVerification|prompt|instructions|system message|reasoning|thinking|chain of thought|提示词|系统指令|系统提示|思维链|推理过程|交付文件/iu.test(
      value,
    ) ||
    /\b(?:bash|cmd|powershell|npm|npx|yarn|pnpm|git|curl|wget|echo|printf|sudo|cat|node|python|pytest|vitest|jest|cargo|go test|rm|cp|mv|ls|rg|grep|export|dir)\s/iu.test(
      value,
    )
  )
    return undefined
  const message = value.trim().replace(/ +/gu, ' ')
  const chars = Array.from(message)
  return chars.length > 120 ? chars.slice(0, 119).join('') + '…' : message || undefined
}

// Claude Read/Write/Edit have a structured file_path. Never include directories,
// hidden files, unknown extensions or fragments of truncated tool input.
function fileAction(action: string, input: string) {
  let args: unknown
  try {
    args = JSON.parse(input)
  } catch {
    return action
  }
  if (
    !args ||
    typeof args !== 'object' ||
    !('file_path' in args) ||
    typeof args.file_path !== 'string'
  )
    return action
  const parts = args.file_path.split(/[\\/]/u)
  const name = parts.pop()
  if (
    !name ||
    name.length > 64 ||
    parts.some((part) => part.startsWith('.')) ||
    !/^[a-zA-Z0-9\p{Script=Han}][a-zA-Z0-9\p{Script=Han}._-]*\.(?:[cm]?[jt]sx?|css|html|vue|svelte|py|rs|go|java|cs|c|cpp|h|md)$/u.test(
      name,
    ) ||
    sensitive(name) ||
    /[a-zA-Z0-9]{20}|teskra|handoff|prompt/iu.test(name)
  )
    return action
  return action + ' · ' + name
}

// Classify the first executable, including common Codex shell wrappers. The
// command and its arguments stay on the host even for unrecognized invocations.
function commandAction(command: string) {
  const first = command
    .trim()
    .replace(/^(?:\S*[/\\])?(?:ba|z)?sh\s+-l?c\s+['"]?/iu, '')
    .replace(
      /^"?(?:[^"]*\\)?(?:pwsh|powershell)(?:\.exe)?"?\s+(?:-NoProfile\s+)?-Command\s+['"]?/iu,
      '',
    )
    .replace(/^(?:\S*\\)?cmd(?:\.exe)?(?:\s+\/[ds])*\s+\/c\s+"?/iu, '')
  if (
    /^(?:(?:npm|pnpm|yarn|bun|npx)\s+(?:run\s+)?(?:test|vitest|jest|playwright)|(?:go|cargo|dotnet|node)\s+(?:--)?test|(?:python3?\s+-m\s+)?(?:pytest|unittest)|vitest|jest)\b/iu.test(
      first,
    )
  )
    return '运行测试'
  if (
    /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:build|lint|typecheck|check|format:check)\b/iu.test(
      first,
    )
  )
    return '构建或检查项目'
  if (
    /^git\s+(?:-C\s+(?:"[^"]+"|\S+)\s+)?(?:status|diff|log|show|rev-parse|ls-files|grep|blame)\b/iu.test(
      first,
    )
  )
    return '检查 Git 仓库'
  if (/^(?:rg|grep|find|fd|ls|dir|Get-ChildItem|Select-String)\b/iu.test(first)) return '检索项目'
  if (/^(?:cat|head|tail|type|Get-Content|sed\s+-n)\b/iu.test(first)) return '读取文件'
  if (/^(?:apply_patch|Set-Content|Add-Content|Out-File)\b/iu.test(first)) return '修改文件'
  return '执行命令'
}

function toolAction(name: string, input: string, command?: string) {
  switch (name) {
    case 'Read':
      return fileAction('读取文件', input)
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
      return fileAction('修改文件', input)
    case 'Glob':
    case 'Grep':
    case 'LS':
      return '检索项目'
    case 'command_execution':
    case 'Bash':
    case 'PowerShell':
      return commandAction(command ?? '')
    default:
      return '调用工具'
  }
}

/** Observation only (ADR-0012/13). Never interpret an event as a workflow verdict. */
export function activityEvent(event: AgentEvent): WebJobActivityEntry | undefined {
  const at = event.createdAt
  if (event.eventType === 'agent.progress') {
    const parsed = agentProgressEventSchema.safeParse(event.payload)
    if (!parsed.success) return
    const { kind, message, percent } = parsed.data
    const text = publicMessage(message)
    if (kind === 'blocker' || kind === 'question') {
      const reason = kind === 'blocker' ? 'AI 报告阻塞' : 'AI 提出问题'
      return { at, kind: 'warning', text: text ? reason + ' · ' + text : reason }
    }
    const label = text ?? 'AI 更新了进度'
    return {
      at,
      kind: kind === 'note' ? 'notice' : 'progress',
      text: percent === undefined ? label : 'AI 报告 ' + String(percent) + '% · ' + label,
    }
  }
  if (event.eventType !== 'agent.observation') return
  const parsed = agentObservationSchema.safeParse(event.payload)
  if (!parsed.success) return
  const item = parsed.data
  switch (item.kind) {
    case 'session':
      return { at, kind: 'notice', text: '已建立工具会话' }
    case 'assistant_text':
      return { at, kind: 'notice', text: publicMessage(item.text) ?? 'AI 返回了消息' }
    case 'tool_call':
      return { at, kind: 'tool', text: toolAction(item.toolName, item.input, item.command) }
    case 'tool_result':
      if (!item.ok) return { at, kind: 'warning', text: '工具调用未成功' }
      return
    case 'error':
      return { at, kind: 'warning', text: 'AI 工具报告错误' }
    default:
      return
  }
}
