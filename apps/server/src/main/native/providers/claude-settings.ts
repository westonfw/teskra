import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { ProviderHandshakeError } from './compatibility'

// Keep SDK settingSources empty. Loading all user settings would also enable
// hooks and permissions. Only project model/API settings into this CLI process.
const value = z
  .string()
  .max(32768)
  .refine((s) => !s.includes('\0') && !/[\r\n]/u.test(s))
  .optional()
const settingsSchema = z.object({
  model: value,
  env: z
    .object({
      ANTHROPIC_BASE_URL: value,
      ANTHROPIC_AUTH_TOKEN: value,
      ANTHROPIC_API_KEY: value,
      ANTHROPIC_MODEL: value,
      ANTHROPIC_DEFAULT_OPUS_MODEL: value,
      ANTHROPIC_DEFAULT_SONNET_MODEL: value,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: value,
      ANTHROPIC_SMALL_FAST_MODEL: value,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: value,
    })
    .optional(),
})

export async function claudeModelEnv(home: string | undefined): Promise<Record<string, string>> {
  if (home === undefined) return {}
  const invalid = new ProviderHandshakeError('Invalid Claude user settings')
  if (!isAbsolute(home)) throw invalid
  const path = join(home, 'settings.json')
  try {
    const file = await stat(path)
    if (!file.isFile() || file.size > 1024 * 1024) throw invalid
    const json = (await readFile(path, 'utf8')).replace(/^\uFEFF/u, '')
    const settings = settingsSchema.parse(JSON.parse(json) as unknown)
    const env: Record<string, string> = {}
    for (const [key, entry] of Object.entries(settings.env ?? {})) {
      if (entry !== undefined) env[key] = entry
    }
    if (settings.model && !env['ANTHROPIC_MODEL']) env['ANTHROPIC_MODEL'] = settings.model
    return env
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    // Parser errors can contain credentials. Never expose them or silently
    // fall back to a different endpoint on a malformed settings file.
    throw invalid
  }
}
