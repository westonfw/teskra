import type { AccountInfo } from '@anthropic-ai/claude-agent-sdk'
import { webModelIdSchema, type WebProviderInfo } from '@teskra/contracts'
import { containsSecretValue } from '@teskra/runtime/redact'
import { object } from './common'
import type { NativeProviderInput } from './index'

type Login = WebProviderInfo['login']

export function codexLogin(result: Record<string, unknown>): Login {
  const account = result['account']
  if (account === null && result['requiresOpenaiAuth'] === true) return 'unauthenticated'
  if (
    account &&
    typeof account === 'object' &&
    'type' in account &&
    (account.type === 'chatgpt' || account.type === 'apiKey')
  )
    return 'authenticated'
  return 'unknown'
}

export function claudeLogin(account?: AccountInfo): Login {
  if (!account || (account.apiProvider && account.apiProvider !== 'firstParty')) return 'unknown'
  const { email, tokenSource, apiKeySource } = account
  if (typeof email === 'string' && email.trim()) return 'authenticated'
  // CLI 2.1.358 omits apiKeySource on a fresh first-party CLI home.
  if (
    account.apiProvider === 'firstParty' &&
    tokenSource === 'none' &&
    (apiKeySource === undefined || apiKeySource === 'none')
  )
    return 'unauthenticated'
  if (
    apiKeySource === 'ANTHROPIC_API_KEY' ||
    apiKeySource === '/login managed key' ||
    apiKeySource === 'oauth' ||
    tokenSource === 'claude.ai' ||
    tokenSource === 'CLAUDE_CODE_OAUTH_TOKEN'
  )
    return 'authenticated'
  return 'unknown'
}

/** Return only selectable model IDs and short display names. Do not expose
 * provider diagnostics, account identifiers or descriptions to clients. */
export function visibleModels(
  protocol: NativeProviderInput['protocol'],
  data: unknown,
): WebProviderInfo['models'] {
  const models: WebProviderInfo['models'] = []
  if (!Array.isArray(data)) return models
  const seen = new Set<string>()
  for (const value of data) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const row = object(value)
    if (row['hidden'] === true) continue
    const candidate = protocol === 'codex' ? row['model'] : (row['resolvedModel'] ?? row['value'])
    const parsed = webModelIdSchema.safeParse(candidate)
    if (!parsed.success || containsSecretValue(parsed.data) || seen.has(parsed.data)) continue
    const id = parsed.data
    const display = typeof row['displayName'] === 'string' ? row['displayName'].trim() : ''
    const name =
      display &&
      display.length <= 120 &&
      !/[\p{Cc}\p{Cf}@]/u.test(display) &&
      !containsSecretValue(display)
        ? display
        : id.slice(0, 120)
    models.push({ id, name })
    seen.add(id)
    if (models.length === 128) break
  }
  return models
}
