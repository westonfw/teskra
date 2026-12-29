import type { WebProviderInfo } from '@teskra/contracts'
import type { ProcessManager } from '@teskra/runtime/process/process-manager'
import type { WorkspaceRuntime } from '@teskra/runtime/workspace/runtime'
import { openClaude } from './claude'
import { openCodex } from './codex'

export interface NativeProviderInput {
  processes: Pick<ProcessManager, 'startPipe' | 'stop'>
  runtime: WorkspaceRuntime
  command: string
  args: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
  protocol: 'codex' | 'claude'
  model?: string | undefined
  providerSessionId?: string | undefined
  onDelta(text: string): void
  onActivity?(text: string): void
  onApproval(request: { id: string; text: string }): Promise<boolean>
  onPid?(pid: number): void
  onApprovalSettled?(requestId: string, status: 'accepted' | 'rejected' | 'uncertain'): void
  onDisconnect(): void
}

export interface NativeProvider {
  readonly providerSessionId: string
  readonly canSteer: boolean
  /** Optional diagnostic. Never exports identity, balances or window details. */
  quotaStatus?(): Promise<'available' | 'limited' | 'unknown'>
  run(text: string, onAccepted: () => void): Promise<'completed' | 'interrupted'>
  steer(text: string): Promise<void>
  interrupt(): Promise<void>
  close(): Promise<void>
}

export async function openNativeProvider(input: NativeProviderInput): Promise<NativeProvider> {
  if (input.protocol === 'codex') return openCodex(input)
  if (input.protocol === 'claude') return openClaude(input)
  throw new Error('Unsupported native provider')
}

/** A fresh, non-persistent handshake. No thread, prompt, resume or tool approval. */
export async function probeNativeProvider(input: NativeProviderInput): Promise<WebProviderInfo> {
  const probe: NativeProviderInput = {
    ...input,
    providerSessionId: undefined,
    model: undefined,
    onApproval: () => Promise.resolve(false),
  }
  try {
    if (probe.protocol === 'codex') return await openCodex(probe, true)
    if (probe.protocol === 'claude') return await openClaude(probe, true)
  } catch {
    // A failed handshake provides no reliable signal about account status.
  }
  return { connected: false, login: 'unknown', models: [] }
}
