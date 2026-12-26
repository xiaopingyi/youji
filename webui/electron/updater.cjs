/**
 * 自动更新：electron-updater + generic 静态源。
 *
 * - 打包版读取 app-update.yml；本地联调可用 OPS_AGENT_UPDATE_URL 覆盖。
 * - 下载与安装都由用户触发，避免后台悄悄替换应用。
 * - 开发模式（未打包且没有更新源）直接禁用，不影响日常调试。
 */

const electron = require('electron')
const { app, BrowserWindow, ipcMain } = electron
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// ELECTRON_RUN_AS_NODE=1 会让 Electron 退化成纯 Node，此时 require('electron')
// 只返回可执行文件路径字符串，app 为 undefined。这里直接给出可操作的提示，
// 否则 module 顶层访问 app.getVersion() 会抛 TypeError，表现为「点开就闪退、无日志」。
if (!app || typeof app.getVersion !== 'function') {
  throw new Error(
    '未拿到 Electron 的 app 对象：当前进程以 ELECTRON_RUN_AS_NODE=1 运行（退化成了 Node）。\n' +
      '请在干净的终端里启动，或显式清除该变量：\n' +
      '  env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS npm run desktop:dev\n' +
      `electron 模块实际拿到：${typeof electron}`,
  )
}

const STARTUP_CHECK_DELAY_MS = 15 * 1000
const PERIODIC_CHECK_MS = 6 * 60 * 60 * 1000

let initialized = false
let enabled = false
let reason = ''
let autoUpdater = null
let periodicTimer = null
let startupTimer = null

let status = {
  state: 'idle',
  currentVersion: app.getVersion(),
  version: null,
  percent: 0,
  transferred: 0,
  total: 0,
  bytesPerSecond: 0,
  message: '',
  manual: false,
  checkedAt: null,
}

function snapshot() {
  return { ...status }
}

function broadcast() {
  const payload = snapshot()
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('ops-agent:update-status-changed', payload)
    }
  }
}

function setStatus(patch) {
  status = { ...status, ...patch }
  broadcast()
  return snapshot()
}

function errorMessage(error) {
  const raw = error && error.message ? error.message : String(error || '')
  return raw.replace(/\s+/g, ' ').trim().slice(0, 500) || '检查更新失败'
}

function fail(error) {
  return setStatus({
    state: 'error',
    message: errorMessage(error),
    percent: 0,
  })
}

function updateUrlAllowed(url) {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'https:') return true
    return (
      parsed.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)
    )
  } catch {
    return false
  }
}

function prepareDevConfig(feedUrl) {
  // electron-updater 在未打包模式下必须能找到 dev-app-update.yml 才会启用。
  const file = path.join(os.tmpdir(), `ops-agent-dev-update-${process.pid}.yml`)
  fs.writeFileSync(
    file,
    `provider: generic\nurl: ${feedUrl}\nupdaterCacheDirName: ops-agent-dev-updater\n`,
    { mode: 0o600 },
  )
  autoUpdater.updateConfigPath = file
  autoUpdater.forceDevUpdateConfig = true
  app.once('will-quit', () => {
    try {
      fs.rmSync(file, { force: true })
    } catch {
      // 临时配置清理失败不影响退出
    }
  })
}

function wireEvents() {
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false
  autoUpdater.allowPrerelease =
    String(process.env.OPS_AGENT_UPDATE_CHANNEL || 'stable').toLowerCase() ===
    'beta'
  autoUpdater.logger = {
    info: (message) => console.log('[updater]', message),
    warn: (message) => console.warn('[updater]', message),
    error: (message) => console.error('[updater]', message),
    debug: () => {},
  }
  autoUpdater.on('checking-for-update', () =>
    setStatus({ state: 'checking', message: '正在检查更新', percent: 0 }),
  )
  autoUpdater.on('update-available', (info) =>
    setStatus({
      state: 'available',
      version: String(info?.version || ''),
      message: '发现新版本',
      percent: 0,
      checkedAt: Date.now(),
    }),
  )
  autoUpdater.on('update-not-available', (info) =>
    setStatus({
      state: 'current',
      version: String(info?.version || status.currentVersion),
      message: '已是最新版本',
      percent: 0,
      checkedAt: Date.now(),
    }),
  )
  autoUpdater.on('download-progress', (progress) =>
    setStatus({
      state: 'downloading',
      percent: Math.max(
        0,
        Math.min(100, Math.round(Number(progress?.percent) || 0)),
      ),
      transferred: Number(progress?.transferred || 0),
      total: Number(progress?.total || 0),
      bytesPerSecond: Number(progress?.bytesPerSecond || 0),
      message: '正在下载更新',
    }),
  )
  autoUpdater.on('update-downloaded', (info) =>
    setStatus({
      state: 'ready',
      version: String(info?.version || status.version || ''),
      percent: 100,
      message: '更新已下载，重启后安装',
    }),
  )
  autoUpdater.on('error', (error) => fail(error))
}

function init() {
  if (initialized) return snapshot()
  initialized = true
  const feedUrl = String(process.env.OPS_AGENT_UPDATE_URL || '').trim()
  if (!app.isPackaged && !feedUrl) {
    enabled = false
    reason = '开发模式不检查更新'
    return setStatus({ state: 'disabled', message: reason })
  }
  if (feedUrl && !updateUrlAllowed(feedUrl)) {
    enabled = false
    reason = '更新地址必须使用 HTTPS（本地调试可用 localhost）'
    return setStatus({ state: 'disabled', message: reason })
  }
  if (
    app.isPackaged &&
    !feedUrl &&
    !fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'))
  ) {
    enabled = false
    reason = '未配置更新源（缺少 app-update.yml）'
    return setStatus({ state: 'disabled', message: reason })
  }
  try {
    ;({ autoUpdater } = require('electron-updater'))
  } catch (error) {
    enabled = false
    reason = '更新组件不可用'
    console.error('[updater] 加载 electron-updater 失败', error)
    return setStatus({ state: 'disabled', message: reason })
  }
  wireEvents()
  if (feedUrl) {
    autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl })
    if (!app.isPackaged) prepareDevConfig(feedUrl)
  }
  enabled = true
  return setStatus({
    state: 'idle',
    message: '',
    version: null,
    percent: 0,
    checkedAt: null,
  })
}

async function check({ manual = true } = {}) {
  init()
  if (!enabled) return setStatus({ state: 'disabled', message: reason, manual })
  if (['checking', 'downloading', 'installing'].includes(status.state)) {
    return snapshot()
  }
  setStatus({ state: 'checking', message: '正在检查更新', percent: 0, manual })
  try {
    await autoUpdater.checkForUpdates()
    return snapshot()
  } catch (error) {
    return fail(error)
  }
}

async function download() {
  init()
  if (!enabled) return setStatus({ state: 'disabled', message: reason })
  if (!['available', 'error'].includes(status.state)) return snapshot()
  setStatus({ state: 'downloading', message: '正在下载更新', percent: 0 })
  try {
    await autoUpdater.downloadUpdate()
    return snapshot()
  } catch (error) {
    return fail(error)
  }
}

function install() {
  init()
  if (status.state !== 'ready') return snapshot()
  setStatus({ state: 'installing', message: '正在安装并重启' })
  setTimeout(() => {
    try {
      autoUpdater.quitAndInstall(false, true)
    } catch (error) {
      fail(error)
    }
  }, 250)
  return snapshot()
}

function startPeriodicCheck() {
  if (!enabled) return
  if (startupTimer) clearTimeout(startupTimer)
  if (periodicTimer) clearInterval(periodicTimer)
  if (process.env.OPS_AGENT_DISABLE_UPDATE_CHECK === '1') return
  startupTimer = setTimeout(() => {
    void check({ manual: false })
  }, STARTUP_CHECK_DELAY_MS)
  startupTimer.unref?.()
  periodicTimer = setInterval(() => {
    void check({ manual: false })
  }, PERIODIC_CHECK_MS)
  periodicTimer.unref?.()
}

function registerIpc() {
  ipcMain.handle('ops-agent:update-status', () => init())
  ipcMain.handle('ops-agent:update-check', () => check({ manual: true }))
  ipcMain.handle('ops-agent:update-download', () => download())
  ipcMain.handle('ops-agent:update-install', () => install())
}

module.exports = {
  init,
  snapshot,
  check,
  download,
  install,
  startPeriodicCheck,
  registerIpc,
}
