import { accessSync, constants } from 'node:fs'
import { win32 } from 'node:path'
import type { RuntimeServices } from '@teskra/runtime/runtime/compose'
import { hostWorkspaceRef } from '@teskra/runtime/workspace/runtime'
import { requireWeb, WebFault } from './common'
import { projectRoot } from './project-files'

type Services = Pick<RuntimeServices, 'commands' | 'runtimeFor'>
const unavailable = '无法打开本机目录选择器，请直接输入目录路径。'
const title = 'Teskra · 选择项目目录'

// No user or browser values in the executable, arguments, or script. A
// selection is only returned for confirmation and grants no access by itself.
const windowsDialog = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$dialog = [System.Windows.Forms.FolderBrowserDialog]::new()
try {
  $dialog.Description = 'Teskra · 选择项目目录'
  $dialog.ShowNewFolderButton = $false
  if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { exit 3 }
  [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  [Console]::Out.Write($dialog.SelectedPath)
} finally {
  $dialog.Dispose()
}
`

function executable(path: string) {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function desktopEnvironment(keys: string[]) {
  const env: NodeJS.ProcessEnv = {}
  for (const key of keys) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  return env
}

function dialogFor(windows: boolean) {
  if (windows) {
    const root = process.env['SystemRoot']
    if (!root || !/^[a-z]:\\Windows$/iu.test(root)) return
    const cwd = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0')
    const command = win32.join(cwd, 'powershell.exe')
    if (!executable(command)) return
    const env = desktopEnvironment(['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP'])
    env['SystemRoot'] = env['WINDIR'] = root
    env['PATH'] = win32.join(root, 'System32')
    env['PSModulePath'] = win32.join(cwd, 'Modules')
    return {
      command,
      cwd,
      env,
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', windowsDialog],
      cancelled: 3,
    }
  }
  if (!process.env['DISPLAY'] && !process.env['WAYLAND_DISPLAY']) return
  const env = desktopEnvironment([
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XAUTHORITY',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'HOME',
    'LANG',
    'LC_ALL',
  ])
  env['PATH'] = '/usr/bin:/bin'
  const options = { cwd: '/', env, cancelled: 1 }
  if (executable('/usr/bin/zenity'))
    return {
      ...options,
      command: '/usr/bin/zenity',
      args: ['--file-selection', '--directory', '--title=' + title],
    }
  if (executable('/usr/bin/kdialog'))
    return {
      ...options,
      command: '/usr/bin/kdialog',
      args: ['--title', title, '--getexistingdirectory'],
    }
}

export function createDirectoryPicker(services: Services) {
  const result = services.runtimeFor(hostWorkspaceRef())
  const runtime = result.ok && result.data.hostNative ? result.data : undefined
  const dialog = runtime && dialogFor(runtime.ref.kind === 'windows')
  const lifetime = new AbortController()
  const { signal } = lifetime
  let open = false

  async function pick(authorize: () => void): Promise<string | null> {
    authorize()
    requireWeb(dialog && runtime && !signal.aborted, unavailable)
    requireWeb(!open, '本机目录选择器已打开，请先完成或取消选择。')
    open = true
    try {
      const { cancelled, ...command } = dialog
      const outcome = await services.commands.run({
        ...command,
        runtime,
        signal,
        timeoutMs: 120_000,
        maxBuffer: 32 * 1024,
      })
      authorize()
      requireWeb(!signal.aborted, unavailable)
      if (!outcome.ok && outcome.error.code === 'COMMAND_TIMEOUT')
        throw new WebFault('目录选择已超时，请重新选择或输入路径。')
      requireWeb(outcome.ok, unavailable)
      const { exitCode, stdout } = outcome.data
      if (exitCode === cancelled && !stdout) return null
      requireWeb(exitCode === 0, unavailable)
      // Strip the dialog's line delimiter only. Trimming the path itself can
      // turn a nonconforming selection into a different directory.
      const selected = runtime.ref.kind === 'windows' ? stdout : stdout.replace(/\n$/u, '')
      requireWeb(selected && !selected.includes('\uFFFD'), unavailable)
      const path = await projectRoot(selected)
      authorize()
      requireWeb(!signal.aborted, unavailable)
      return path
    } catch (error) {
      if (error instanceof WebFault) throw error
      throw new WebFault(unavailable)
    } finally {
      open = false
    }
  }
  return { available: !!dialog, pick, dispose: () => lifetime.abort() }
}
