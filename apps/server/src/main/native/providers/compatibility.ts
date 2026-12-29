import type { NativeProviderInput } from './index'

type Protocol = NativeProviderInput['protocol']

export class ProviderHandshakeError extends Error {}

// The first tested stable releases. Passing this gate only permits negotiation.
// The child must still confirm the session policy before any user input is sent.
const minimumVersions = {
  codex: [0, 180, 0],
  claude: [2, 1, 358],
} as const

function checkVersion(
  protocol: Protocol,
  value: unknown,
): { minimum: string; compatible: boolean; version?: string } {
  const [major, minor, patch] = minimumVersions[protocol]
  const minimum = minimumVersions[protocol].join('.')
  const parts =
    typeof value === 'string'
      ? /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.exec(value)
      : null
  if (!parts) return { minimum, compatible: false }
  const compatible =
    Number(parts[1]) === major &&
    (Number(parts[2]) > minor || (Number(parts[2]) === minor && Number(parts[3]) >= patch))
  return { minimum, compatible, version: parts[0] }
}

/** Never expose the path, raw process output or a suffix from a version probe. */
export function checkCliVersion(protocol: Protocol, output: string | undefined) {
  const format = protocol === 'codex' ? /^codex-cli (\S+)$/ : /^(\S+) \(Claude Code\)$/
  return checkVersion(protocol, format.exec(output?.trim() ?? '')?.[1])
}

export function supportsHandshake(protocol: Protocol, value: unknown) {
  if (typeof value !== 'string') return false
  const version = protocol === 'codex' ? /^teskra\/(\S+)\s/.exec(value)?.[1] : value
  return checkVersion(protocol, version).compatible
}
