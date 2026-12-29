import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  session,
  Tray,
  type MenuItemConstructorOptions,
} from 'electron'
import { localOrigin } from '@teskra/contracts/companion'
import { WEB_PROTOCOL_VERSION } from '@teskra/contracts/web-protocol'
import { validateAddress } from './connection'
import { launch, type LocalService } from './service'

const directory = fileURLToPath(new URL('.', import.meta.url))
const pickerUrl = pathToFileURL(join(directory, 'launcher.html')).href
let picker: BrowserWindow | undefined
let bench: BrowserWindow | undefined
let connected = ''
let service: LocalService | undefined
let tray: Tray | undefined
let switching = false
let quitting = false
let stopping = false

function icon() {
  const pixels = Buffer.alloc(32 * 32 * 4)
  for (let y = 0; y < 32; y++)
    for (let x = 0; x < 32; x++) {
      if (
        Math.hypot(Math.max(0, Math.abs(x - 15.5) - 9), Math.max(0, Math.abs(y - 15.5) - 9)) > 6.5
      )
        continue
      const ink =
        (x >= 5 && x < 28 && y >= 6 && y < 12 && x + y < 35) ||
        (x >= 13 && x < 19 && y >= 14 && y < 27 && x + y < 41)
      pixels.set(ink ? [205, 244, 144, 255] : [63, 47, 24, 255], (y * 32 + x) * 4)
    }
  return nativeImage.createFromBitmap(pixels, { width: 32, height: 32 })
}

function notice(body: string) {
  if (Notification.isSupported()) new Notification({ title: 'Teskra', body, icon: icon() }).show()
}
function show(win: BrowserWindow) {
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}
function restore() {
  if (bench) show(bench)
  else openPicker()
}
function retire(win: BrowserWindow, origin?: string) {
  const partition = win.webContents.session
  win.destroy()
  // Release the old device and any writer lease even if its renderer hung.
  // An offline server will expire its own grant. Never reuse the partition.
  const logout = origin
    ? partition
        .fetch(origin + '/api/logout', {
          method: 'POST',
          redirect: 'error',
          credentials: 'include',
          signal: AbortSignal.timeout(2500),
          headers: {
            Origin: origin,
            'Content-Type': 'application/json',
            'X-Teskra-Version': String(WEB_PROTOCOL_VERSION),
          },
          body: '{}',
        })
        .then((response) => response.body?.cancel())
        .catch(() => undefined)
    : Promise.resolve()
  void logout.then(() =>
    Promise.allSettled([partition.clearStorageData(), partition.closeAllConnections()]),
  )
}
function lockWindow(win: BrowserWindow) {
  const contents = win.webContents
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const block = (event: Electron.Event) => event.preventDefault()
  contents.on('will-navigate', block)
  contents.on('will-redirect', block)
  contents.on('will-attach-webview', block)
  contents.session.setPermissionRequestHandler((_web, _permission, callback) => callback(false))
  contents.session.setPermissionCheckHandler(() => false)
  contents.session.on('will-download', (event) => event.preventDefault())
  contents.on('page-title-updated', (event) => event.preventDefault())
  // Keep the document, active tasks and terminal leases alive when minimized.
  win.on('close', (event) => {
    if (!quitting && tray) {
      event.preventDefault()
      win.hide()
      if (win === picker && bench) show(bench)
    }
  })
}
function openPicker() {
  if (picker) {
    show(picker)
    return
  }
  const win = new BrowserWindow({
    width: 530,
    height: 570,
    resizable: false,
    show: false,
    autoHideMenuBar: true,
    title: '连接工作台 · Teskra',
    icon: icon(),
    webPreferences: {
      partition: 'selector-' + randomUUID(),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      preload: join(directory, 'preload.cjs'),
    },
  })
  picker = win
  lockWindow(win)
  win.setMenu(null)
  win.once('closed', () => {
    if (picker === win) picker = undefined
  })
  void win
    .loadURL(pickerUrl)
    .then(() => show(win))
    .catch(() => dialog.showErrorBox('Teskra', '无法加载主机选择器。'))
}

// Probe with a fresh, unprivileged HTTP session. Never send a pairing code
// to a service discovered by port alone. Its owner supplies the actual code.
async function probe(s: Electron.Session, origin: string) {
  const response = await s.fetch(origin + '/', {
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  })
  const ok =
    response.status === 200 &&
    response.headers.get('X-Teskra-Protocol') === String(WEB_PROTOCOL_VERSION)
  await response.body?.cancel()
  return ok
}
async function ownHost() {
  if (service) {
    await service.ready
    return false
  }
  const local = launch((count) => {
    if (count) notice('本机有 ' + String(count) + ' 项操作等待审批。')
  })
  service = local
  void local.exited.then(() => {
    if (service === local) {
      service = undefined
      if (connected === localOrigin) connected = ''
      if (!stopping && !quitting) notice('本机服务已停止。可从主机菜单重新连接。')
      updateMenu()
    }
  })
  try {
    await local.ready
  } catch (error) {
    void local.stop()
    throw error
  }
  updateMenu()
  return service === local
}

async function connect(target: unknown): Promise<string> {
  if (switching || stopping || quitting) return '已有操作正在进行。'
  const origin = target === null ? localOrigin : validateAddress(target)
  if (!origin) return '请填写 HTTPS 主机地址或 http://127.0.0.1:端口，不要带路径或凭据。'
  if (connected === origin && bench) {
    picker?.hide()
    show(bench)
    return ''
  }
  switching = true
  let next: BrowserWindow | undefined
  let message = '连接失败，请检查服务地址和证书。'
  try {
    if (
      bench &&
      (
        await dialog.showMessageBox({
          type: 'question',
          message: '切换到 ' + origin + '？',
          detail:
            '旧页面将关闭，未发送的草稿会丢失，终端可能结束。原主机上的任务会继续执行，切回时需要重新配对。',
          buttons: ['取消', '切换主机'],
          defaultId: 0,
          cancelId: 0,
        })
      ).response !== 1
    )
      return ''
    const partition = session.fromPartition('workbench-' + randomUUID(), { cache: false })
    partition.webRequest.onBeforeRequest((details, done) => {
      const url = URL.parse(details.url)
      done({ cancel: !url || url.origin !== origin || !['https:', 'http:'].includes(url.protocol) })
    })
    let available = await probe(partition, origin).catch(() => undefined)
    if (available === false && target === null)
      return '7331 端口已有其他程序或旧版服务。请先核对端口，旧版 Teskra 需重新构建并重启。'
    let started = false
    if (available === undefined && target === null) {
      message = '无法启动本机服务，请检查 7331 端口、数据目录占用或安装依赖。'
      started = await ownHost()
      available = await probe(partition, origin)
    }
    if (available === undefined) return message
    if (!available) return '未找到兼容的 Teskra 服务，请检查地址、证书和主机版本。'
    if (quitting || stopping) return '正在退出。'
    const win = new BrowserWindow({
      width: 1360,
      height: 900,
      minWidth: 720,
      minHeight: 530,
      show: false,
      title: 'Teskra · ' + origin,
      icon: icon(),
      webPreferences: {
        session: partition,
        // Hidden workbenches must still renew the active 15-second terminal lease.
        backgroundThrottling: false,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
      },
    })
    next = win
    lockWindow(win)
    // A host can pass the probe but stall while loading assets. Keep the
    // previous workbench intact and allow retry/exit after the timeout.
    const timeout = setTimeout(() => {
      if (!win.isDestroyed()) win.webContents.stop()
    }, 30_000)
    try {
      await win.loadURL(origin + '/')
    } finally {
      clearTimeout(timeout)
    }
    if (quitting || stopping) return '正在退出。'
    if (bench) retire(bench, connected)
    bench = win
    connected = origin
    next = undefined
    win.once('closed', () => {
      if (bench === win) {
        bench = undefined
        connected = ''
      }
    })
    picker?.hide()
    updateMenu()
    show(win)
    if (started && service) void offerPair('control')
    return ''
  } catch {
    return message
  } finally {
    if (next && !next.isDestroyed()) retire(next)
    switching = false
  }
}

async function offerPair(role: 'control' | 'read') {
  const local = service
  if (!local) return
  try {
    const { code } = await local.request({ action: 'pair', role })
    if (!code || local !== service) return
    const result = await dialog.showMessageBox({
      type: 'info',
      title: 'Teskra · 本机服务',
      message: role === 'control' ? '本机控制配对码' : '本机只读配对码',
      detail:
        code +
        '\n\n单次有效，5 分钟后过期。仅粘贴到 ' +
        localOrigin +
        ' 的配对页面。控制设备可使用本机终端。',
      buttons: ['复制配对码', '关闭'],
      cancelId: 1,
    })
    if (result.response === 0 && local === service) await clipboard.writeText(code)
  } catch {
    dialog.showErrorBox('Teskra', '配对码签发失败，请核对本机服务与已配对设备。')
  }
}
async function allowFolder() {
  const managed = service
  if (!managed) return
  const chosen = await dialog.showOpenDialog({
    title: '授权本机控制设备浏览此目录和子目录',
    properties: ['openDirectory'],
  })
  const path = chosen.filePaths[0]
  if (!path || chosen.canceled || managed !== service) return
  const answer = await dialog.showMessageBox({
    type: 'warning',
    message: '允许本机服务的所有控制设备访问该目录？',
    detail: path + '\n可浏览、创建及导入子项目。本次服务停止后失效。',
    buttons: ['取消', '授权目录'],
    defaultId: 0,
    cancelId: 0,
  })
  if (answer.response !== 1 || managed !== service) return
  await managed.request({ action: 'allow', path })
  notice('目录已授权，请在项目管理中刷新。')
}
async function deviceManager() {
  const managed = service
  if (!managed) return
  const { devices = [] } = await managed.request({ action: 'devices' })
  if (!devices.length) {
    await dialog.showMessageBox({ message: '本机服务暂无已配对设备。' })
    return
  }
  const options: MenuItemConstructorOptions[] = devices.map((device) => ({
    label: '撤销 ' + (device.role === 'control' ? '控制' : '只读') + ' · ' + device.id.slice(0, 12),
    click: () =>
      invoke(async () => {
        if (
          managed === service &&
          (
            await dialog.showMessageBox({
              type: 'warning',
              message: '撤销本机设备 ' + device.id + ' 的访问权限？',
              buttons: ['取消', '撤销'],
              cancelId: 0,
              defaultId: 0,
            })
          ).response === 1
        )
          await managed.request({ action: 'revoke', device: device.id })
      }),
  }))
  Menu.buildFromTemplate(options).popup()
}
function invoke(action: () => Promise<void>) {
  void action().catch(() => dialog.showErrorBox('Teskra', '操作未完成，请检查本机服务和目录权限。'))
}
async function shutdown() {
  if (stopping || quitting) return
  if (switching) {
    notice('正在连接，请在连接完成后退出。')
    return
  }
  stopping = true
  try {
    if (service) {
      const choice = await dialog.showMessageBox({
        type: 'warning',
        message: '退出并停止客户端启动的本机服务？',
        detail: '正在运行的本机任务、会话和终端可能中断。关闭窗口可保留服务。其他主机不受影响。',
        buttons: ['取消', '退出并停止'],
        defaultId: 0,
        cancelId: 0,
      })
      if (choice.response !== 1) return
      await service?.stop()
    }
    quitting = true
    app.quit()
  } finally {
    stopping = false
  }
}
function updateMenu() {
  const owned = !!service
  const startSupported = app.isPackaged && ['win32', 'darwin'].includes(process.platform)
  const entries: MenuItemConstructorOptions[] = [
    { label: '显示工作台', click: restore },
    { label: '连接或切换主机…', click: openPicker },
    { type: 'separator' },
    { label: '本机服务 · ' + (owned ? '由客户端托管' : '未托管'), enabled: false },
    { label: '授权本机项目目录…', enabled: owned, click: () => invoke(allowFolder) },
    { label: '获取本机控制码', enabled: owned, click: () => void offerPair('control') },
    { label: '获取本机只读码', enabled: owned, click: () => void offerPair('read') },
    { label: '管理本机配对设备', enabled: owned, click: () => invoke(deviceManager) },
    ...(startSupported
      ? [
          {
            label: '开机启动客户端',
            type: 'checkbox' as const,
            checked: app.getLoginItemSettings().openAtLogin,
            click: (item: Electron.MenuItem) =>
              app.setLoginItemSettings({ openAtLogin: item.checked }),
          },
        ]
      : []),
    { type: 'separator' },
    {
      label: '关于 Teskra',
      click: () =>
        invoke(async () => {
          await dialog.showMessageBox({
            title: 'Teskra',
            message: '客户端 ' + app.getVersion(),
            detail:
              '协议版本 ' +
              String(WEB_PROTOCOL_VERSION) +
              '\n' +
              (connected ? '当前主机 ' + connected : '当前未连接主机') +
              '\n可在工作台「待办与诊断」中查看服务端版本。',
          })
        }),
    },
    { label: '退出 Teskra', click: () => invoke(shutdown) },
  ]
  const menu = Menu.buildFromTemplate([
    { label: '主机', submenu: entries },
    { role: 'editMenu' },
    { role: 'viewMenu' },
  ])
  Menu.setApplicationMenu(menu)
  bench?.setMenu(menu)
  picker?.setMenu(null)
  tray?.setContextMenu(Menu.buildFromTemplate(entries))
}
if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => {
    if (app.isReady()) restore()
  })
  app.on('activate', () => {
    if (app.isReady()) restore()
  })
  app.on('before-quit', (event) => {
    if (!quitting) {
      event.preventDefault()
      invoke(shutdown)
    }
  })
  app.on('window-all-closed', () => {
    if (!tray && !quitting) invoke(shutdown)
  })
  void app.whenReady().then(() => {
    ipcMain.handle('teskra:connect', (event, target: unknown) => {
      const sender = picker?.webContents
      if (
        !sender ||
        event.sender !== sender ||
        event.senderFrame !== sender.mainFrame ||
        sender.getURL() !== pickerUrl
      )
        return '无效的连接请求。'
      return connect(target)
    })
    tray = new Tray(icon())
    tray.setToolTip('Teskra · 编程工作台')
    tray.on('click', restore)
    updateMenu()
    openPicker()
  })
}
