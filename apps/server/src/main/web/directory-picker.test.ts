import { accessSync } from 'node:fs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CommandRunner } from '@teskra/runtime/process/command-runner'
import { createWorkspaceRuntime, hostWorkspaceRef } from '@teskra/runtime/workspace/runtime'
import { WebFault } from './common'
import { createDirectoryPicker } from './directory-picker'
import { projectRoot } from './project-files'

// The picker tests never start any process or require a desktop session.
vi.mock(import('node:fs'), async (original) => ({ ...(await original()), accessSync: vi.fn() }))
vi.mock('./project-files', () => ({ projectRoot: vi.fn(async (path: string) => path) }))

const authorize = () => undefined
function fixture(hostPlatform: 'linux' | 'win32' = 'linux') {
  const run = vi.fn<CommandRunner['run']>()
  const picker = createDirectoryPicker({
    commands: { run },
    runtimeFor: () => createWorkspaceRuntime(hostWorkspaceRef(hostPlatform), { hostPlatform }),
  })
  return { run, picker }
}

beforeEach(() => {
  vi.stubEnv('SystemRoot', 'C:\\Windows')
  vi.stubEnv('DISPLAY', ':0')
  vi.stubEnv('WAYLAND_DISPLAY', undefined)
  vi.stubEnv('NODE_OPTIONS', '--no-warnings')
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.mocked(accessSync).mockReset()
  vi.mocked(projectRoot).mockClear()
})

it('uses the system Windows dialog with fixed arguments and returns a validated path', async () => {
  const { picker, run } = fixture('win32')
  const path = 'D:\\我的项目\\one & two'
  run.mockResolvedValue({ ok: true, data: { exitCode: 0, stdout: path, stderr: '' } })
  expect(picker.available).toBe(true)
  expect(await picker.pick(authorize)).toBe(path)
  const request = run.mock.calls[0]![0]
  expect(request.command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  expect(request.args).toContain('-NoProfile')
  expect(request.args).toContain('-STA')
  expect(request.args?.at(-1)).toContain('System.Text.UTF8Encoding')
  expect(request.env).not.toHaveProperty('NODE_OPTIONS')
  expect(projectRoot).toHaveBeenCalledWith(path)
})

it('supports Wayland, removes only the final delimiter and rechecks authorization after selection', async () => {
  vi.stubEnv('DISPLAY', undefined)
  vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0')
  const { picker, run } = fixture()
  run.mockResolvedValue({
    ok: true,
    data: { exitCode: 0, stdout: '/home/用户/项目 A\n', stderr: '' },
  })
  expect(await picker.pick(authorize)).toBe('/home/用户/项目 A')
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({ command: '/usr/bin/zenity', timeoutMs: 120_000 }),
  )
  const check = vi
    .fn()
    .mockImplementationOnce(authorize)
    .mockImplementation(() => {
      throw new WebFault('已撤销')
    })
  await expect(picker.pick(check)).rejects.toThrow('已撤销')
  expect(projectRoot).toHaveBeenCalledTimes(1)
})

it('does not launch in a headless session, without the system tool or when access is denied', async () => {
  const denied = fixture()
  await expect(
    denied.picker.pick(() => {
      throw new WebFault('已撤销')
    }),
  ).rejects.toThrow('已撤销')
  expect(denied.run).not.toHaveBeenCalled()
  vi.stubEnv('DISPLAY', undefined)
  const headless = fixture()
  expect(headless.picker.available).toBe(false)
  await expect(headless.picker.pick(authorize)).rejects.toThrow(WebFault)
  expect(headless.run).not.toHaveBeenCalled()
  vi.stubEnv('DISPLAY', ':0')
  vi.mocked(accessSync).mockImplementation(() => {
    throw new Error('missing')
  })
  expect(fixture().picker.available).toBe(false)
})

it('distinguishes cancellation from failure without exposing output', async () => {
  const { picker, run } = fixture('win32')
  run
    .mockResolvedValueOnce({ ok: true, data: { exitCode: 3, stdout: '', stderr: '' } })
    .mockResolvedValueOnce({
      ok: true,
      data: { exitCode: 1, stdout: 'private', stderr: 'private' },
    })
    .mockResolvedValueOnce({
      ok: false,
      error: { code: 'COMMAND_TIMEOUT', message: 'private', retryable: true },
    })
  expect(await picker.pick(authorize)).toBeNull()
  await expect(picker.pick(authorize)).rejects.toThrow(
    /^无法打开本机目录选择器，请直接输入目录路径。$/,
  )
  await expect(picker.pick(authorize)).rejects.toThrow(/^目录选择已超时，请重新选择或输入路径。$/)
  expect(projectRoot).not.toHaveBeenCalled()
})

it('allows only one dialog and aborts it on shutdown', async () => {
  const { picker, run } = fixture()
  run.mockImplementation(
    ({ signal }) =>
      new Promise((resolve) => {
        signal?.addEventListener('abort', () => {
          resolve({ ok: true, data: { exitCode: 0, stdout: '/private', stderr: '' } })
        })
      }),
  )
  const first = picker.pick(authorize)
  await expect(picker.pick(authorize)).rejects.toThrow('已打开')
  picker.dispose()
  await expect(first).rejects.toThrow(WebFault)
  await expect(picker.pick(authorize)).rejects.toThrow(WebFault)
  expect(projectRoot).not.toHaveBeenCalled()
  expect(run).toHaveBeenCalledTimes(1)
})
