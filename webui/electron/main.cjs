const {
  app,
  BrowserWindow,
  Menu,
  dialog,
  shell,
  clipboard,
  ipcMain,
  session,
  screen,
  safeStorage,
  utilityProcess,
} = require('electron')
const { spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { fileURLToPath } = require('node:url')

const updater = require('./updater.cjs')
const connectionConfig = require('./connection-config.cjs')
const { probeRemote } = require('./connection-probe.cjs')

const rawPort = !app.isPackaged ? Number(process.env.OPS_AGENT_PORT) : Number.NaN
const API_PORT =
  Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535 ? rawPort : 8787
const API_ORIGIN = `http://127.0.0.1:${API_PORT}`
const devUrl = process.env.ELECTRON_START_URL

// 开发版与已安装客户端隔离单实例锁和用户数据，避免互相抢占；
// E2E 用 OPS_AGENT_USER_DATA_DIR 指向临时目录，避免污染本机开发数据
if (!app.isPackaged) {
  app.setName('YOUJI Dev')
  app.setPath(
    'userData',
    process.env.OPS_AGENT_USER_DATA_DIR ||
      path.join(app.getPath('appData'), 'ops-agent-studio-dev'),
  )
}

let mainWindow = null
const windows = new Set()
let backendProcess = null
let backendLog = null
let backendExited = false
let backendReady = false
const activeRunsByWindow = new Map()

function repoRoot() {
  return path.join(__dirname, '..', '..')
}

function userDataPath(...parts) {
  return path.join(app.getPath('userData'), ...parts)
}

const WINDOW_STATE_FILE = 'window-state.json'
const WINDOW_MIN_WIDTH = 1080
const WINDOW_MIN_HEIGHT = 700

// 窗口状态只影响本机界面，独立小文件保存：后端未启动或数据库重建时也能恢复。
function readWindowState() {
  try {
    const raw = JSON.parse(fs.readFileSync(userDataPath(WINDOW_STATE_FILE), 'utf8'))
    const bounds = raw?.bounds
    if (!bounds) return {}
    const values = [bounds.x, bounds.y, bounds.width, bounds.height]
    if (!values.every(Number.isFinite)) return {}
    if (bounds.width < WINDOW_MIN_WIDTH || bounds.height < WINDOW_MIN_HEIGHT) {
      return {}
    }
    // 夹到当前显示器工作区内：换显示器后旧 bounds 可能比屏幕还高，导致整页滚动。
    const display = screen.getDisplayMatching({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    })
    const area = display.workArea
    const width = Math.min(Math.max(Math.round(bounds.width), WINDOW_MIN_WIDTH), area.width)
    const height = Math.min(Math.max(Math.round(bounds.height), WINDOW_MIN_HEIGHT), area.height)
    const x = Math.min(Math.max(Math.round(bounds.x), area.x), area.x + area.width - width)
    const y = Math.min(Math.max(Math.round(bounds.y), area.y), area.y + area.height - height)
    return {
      bounds: { x, y, width, height },
      maximized: Boolean(raw.maximized),
    }
  } catch {
    return {}
  }
}

function writeWindowState(win) {
  if (!win || win.isDestroyed()) return
  try {
    const maximized = win.isMaximized()
    const bounds = maximized ? win.getNormalBounds() : win.getBounds()
    if (bounds.width < WINDOW_MIN_WIDTH || bounds.height < WINDOW_MIN_HEIGHT) {
      return
    }
    const target = userDataPath(WINDOW_STATE_FILE)
    const temporary = `${target}.${process.pid}.tmp`
    fs.writeFileSync(
      temporary,
      JSON.stringify({ bounds, maximized, updatedAt: new Date().toISOString() }, null, 2),
      { mode: 0o600 },
    )
    fs.renameSync(temporary, target)
  } catch {
    // 窗口状态属于可丢弃数据，写入失败不影响启动和退出。
  }
}

function envFilePath() {
  if (app.isPackaged) return userDataPath('.env')
  // 与后端共用同一个环境变量：开发/联调时可指向隔离配置
  return process.env.OPS_AGENT_ENV_FILE || path.join(repoRoot(), '.env')
}

function backendCwd() {
  return app.isPackaged ? app.getPath('userData') : repoRoot()
}

// 安装包内只带一份初始配置，首次启动复制到用户目录，之后直接改用户目录里的文件
function prepareEnvFile() {
  const target = envFilePath()
  if (!app.isPackaged || fs.existsSync(target)) return target
  const bundled = path.join(process.resourcesPath, 'config', '.env')
  if (!fs.existsSync(bundled)) return null
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(bundled, target)
  fs.chmodSync(target, 0o600)
  return target
}

async function isBackendHealthy() {
  try {
    const response = await fetch(`${API_ORIGIN}/api/health`, {
      signal: AbortSignal.timeout(1200),
    })
    return response.ok
  } catch {
    return false
  }
}

// 后端把 token 落在数据目录；.env 里显式配置时优先使用
function readApiToken() {
  const configured = readEnvValue(envFilePath(), 'OPS_AGENT_API_TOKEN')
  // .env 里可能带引号，读取时统一去掉
  if (configured) return configured.replace(/^['"]|['"]$/g, '')
  try {
    const token = fs.readFileSync(userDataPath('api-token'), 'utf8').trim()
    return token || null
  } catch {
    return null
  }
}

/**
 * 首次启动的一次性设备绑定令牌。
 * 桌面端在本机启动后端，可信任读这个文件自动完成设备绑定，
 * 用户不需要手输令牌；已有设备后文件被后端删除，这里返回 null。
 */
function readBootstrapToken() {
  try {
    const token = fs.readFileSync(userDataPath('bootstrap-token'), 'utf8').trim()
    return token || null
  } catch {
    return null
  }
}

const { CSP_POLICY, buildCspPolicy } = require('./csp-policy.cjs')

/** 远程模式下的服务器 origin；本机模式或配置损坏时返回 null。 */
function remoteOrigin() {
  const conn = connectionConfig.readConnection(app, API_ORIGIN)
  if (conn.mode !== 'remote' || !conn.baseUrl) return null
  try {
    return new URL(conn.baseUrl).origin
  } catch {
    return null
  }
}

function currentCspPolicy() {
  // 远程模式页面由服务器同源托管，connect-src 只需要 'self'。
  return remoteOrigin() ? buildCspPolicy({ connectOrigins: [] }) : CSP_POLICY
}

function installContentSecurityPolicy() {
  // 开发模式走 Vite（需要 HMR），不注入；打包与本地构建产物都适用
  if (devUrl) return
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    // 只给文档响应加 CSP，避免污染 API/静态资源响应
    if (details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame') {
      callback({})
      return
    }
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [currentCspPolicy()],
      },
    })
  })
}

function readEnvValue(file, key) {
  if (!file || !fs.existsSync(file)) return null
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const index = trimmed.indexOf('=')
    if (index === -1) continue
    if (trimmed.slice(0, index).trim() === key) {
      return trimmed.slice(index + 1).trim() || null
    }
  }
  return null
}

// Node 后端的 utilityProcess 句柄与 RPC 桥状态。设计为“有 utilityProcess 就走
// MessagePort，没有就退回本地 HTTP”，两条路径共用同一进程与同一数据库。
let backendUtility = null
let rpcPort = null
let rpcSeq = 0
const rpcPending = new Map()
// 订阅 id → 拥有它的 webContents；另按 webContents 记录其订阅 id，窗口销毁时统一取消
const rpcStreams = new Map()
const rpcStreamOwners = new Map()

// OPS_AGENT_TRANSPORT=http 时强制关闭 RPC 路径（回退验证用），完全不使用 rpcPort
function rpcTransportDisabled() {
  return (process.env.OPS_AGENT_TRANSPORT || '').trim().toLowerCase() === 'http'
}

function rpcAvailable() {
  return Boolean(rpcPort) && !rpcTransportDisabled()
}

// 后端退出时不能挂起：所有 pending 以 unavailable 结束，渲染进程据此回退 HTTP
function failRpcPending(message) {
  for (const [id, pending] of rpcPending) {
    rpcPending.delete(id)
    clearTimeout(pending.timer)
    pending.resolve({
      ok: false,
      error: { code: 'unavailable', message, status: 503 },
    })
  }
  for (const [id, target] of rpcStreams) {
    if (target && !target.isDestroyed()) target.send('ops-agent:rpc-end', id)
  }
  rpcStreams.clear()
  rpcStreamOwners.clear()
}

function trackStreamOwner(sender, streamId) {
  if (!sender || sender.isDestroyed()) return
  let entry = rpcStreamOwners.get(sender.id)
  if (!entry) {
    entry = { sender, ids: new Set() }
    entry.onDestroyed = () => {
      sender.removeListener('destroyed', entry.onDestroyed)
      for (const id of entry.ids) void cancelRpcStream(id)
      rpcStreamOwners.delete(sender.id)
    }
    rpcStreamOwners.set(sender.id, entry)
    sender.once('destroyed', entry.onDestroyed)
  }
  entry.ids.add(streamId)
}

function forgetStream(id) {
  const streamId = String(id)
  rpcStreams.delete(streamId)
  for (const entry of rpcStreamOwners.values()) entry.ids.delete(streamId)
}

function cancelRpcStream(id) {
  const streamId = String(id)
  forgetStream(streamId)
  if (!rpcAvailable()) return null
  return rpcRequest({ type: 'rpc-cancel', id: streamId })
}

function setupRpcPort(port) {
  rpcPort = port
  port.on('message', (message) => {
    if (rpcTransportDisabled()) return
    // utilityProcess 的 'message' 直接给载荷；MessagePortMain 包了一层 { data }。
    const data = message && typeof message === 'object' && 'type' in message ? message : message?.data
    if (!data || typeof data !== 'object') return
    if (data.type === 'rpc-result') {
      const key = String(data.id)
      const pending = rpcPending.get(key)
      if (!pending) return
      rpcPending.delete(key)
      clearTimeout(pending.timer)
      pending.resolve(data)
      return
    }
    if (data.type === 'rpc-event') {
      const target = rpcStreams.get(String(data.id))
      if (target && !target.isDestroyed()) target.send('ops-agent:rpc-event', data.id, data.event)
      return
    }
    if (data.type === 'rpc-end') {
      const key = String(data.id)
      const target = rpcStreams.get(key)
      rpcStreams.delete(key)
      for (const entry of rpcStreamOwners.values()) entry.ids.delete(key)
      if (target && !target.isDestroyed()) target.send('ops-agent:rpc-end', data.id)
    }
  })
  port.start?.()
}

function rpcRequest(message, timeoutMs = 60000) {
  if (!rpcAvailable()) return null
  // 订阅的 id 由调用方预分配（stream-<n>），必须原样发给后端才能把 rpc-event 路由回窗口
  const id = message.id ?? ++rpcSeq
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      rpcPending.delete(String(id))
      reject(new Error('RPC 请求超时'))
    }, timeoutMs)
    rpcPending.set(String(id), { resolve, reject, timer })
    const conn = connectionConfig.readConnection(app, API_ORIGIN)
    const authorizationToken = conn.mode === 'remote' ? connectionConfig.readDeviceToken(app) : readApiToken()
    rpcPort.postMessage({
      ...message,
      id,
      ...(authorizationToken ? { authorization: `Bearer ${authorizationToken}` } : {}),
    })
  })
}

async function httpRpc(method, payload) {
  const conn = connectionConfig.readConnection(app, API_ORIGIN)
  const remote = conn.mode === 'remote' && conn.baseUrl
  const origin = remote ? conn.baseUrl.replace(/\/+$/, '') : API_ORIGIN
  const token = remote ? connectionConfig.readDeviceToken(app) : readApiToken()
  const response = await fetch(`${origin}/api/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ method, payload: payload ?? {} }),
  })
  return response.json()
}

function nodeBackendCommand() {
  if (app.isPackaged) {
    return {
      file: process.execPath,
      args: [path.join(process.resourcesPath, 'node-backend', 'server.mjs')],
      // ELECTRON_RUN_AS_NODE 只能给 spawn 回退用；utilityProcess 的 Helper
      // 带上它会被当成纯 Node 启动，拒绝 Chromium 参数后退出。
      env: {},
      cwd: app.getPath('userData'),
    }
  }
  const nvmNode = path.join(
    process.env.HOME || '',
    '.nvm/versions/node/v22.21.1/bin/node',
  )
  const nodeBin =
    process.env.OPS_AGENT_NODE_BIN ||
    (process.platform !== 'win32' && fs.existsSync(nvmNode) ? nvmNode : 'node')
  const tsx = path.join(
    repoRoot(),
    'node',
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsx.cmd' : 'tsx',
  )
  return {
    file: nodeBin,
    args: [tsx, path.join(repoRoot(), 'node', 'packages', 'server', 'src', 'main.ts')],
    env: {},
    cwd: path.join(repoRoot(), 'node'),
  }
}

function startBackend(envFile) {
  const command = nodeBackendCommand()
  if (command.file.startsWith('/') && !fs.existsSync(command.file)) {
    return {
      ok: false,
      reason: `找不到 Node 后端入口：${command.file}`,
    }
  }
  const file = command.file
  const args = command.args
  const commandEnv = command.env
  const cwd = command.cwd
  const configuredStorage = readEnvValue(envFile, 'OPS_AGENT_STORAGE')
  // 打包版默认本地 SQLite；用户可在 .env 里显式改成 postgres
  const storage = app.isPackaged ? configuredStorage || 'local' : configuredStorage
  backendExited = false
  backendLog = fs.createWriteStream(userDataPath('backend.log'), {
    flags: 'a',
  })
  const logStream = backendLog
  const writeLog = (chunk) => {
    if (!logStream.writableEnded) logStream.write(chunk)
  }
  writeLog(
    `\n===== ${new Date().toISOString()} starting node backend =====\n`,
  )
  // 只有按 Electron ABI 重编过的后端目录才能交给 utilityProcess；
  // 开发态直接跑 node/dist 会因 better-sqlite3 ABI 不匹配而崩溃，退回 spawn 系统 Node。
  const bundledEntry = app.isPackaged
    ? path.join(process.resourcesPath, 'node-backend', 'server.mjs')
    : path.join(app.getAppPath(), '.node-backend', 'server.mjs')
  const schemaPath = fs.existsSync(bundledEntry)
    ? path.join(path.dirname(bundledEntry), 'schema.sql')
    : path.join(repoRoot(), 'contracts', 'schema.sql')
  const wasmDir = fs.existsSync(bundledEntry)
    ? path.join(path.dirname(bundledEntry), 'wasm')
    : ''
  // 保持稳定的 settings.key（0600 仅当前用户可读），避免未签名重打包或切换 Dev 模式时
  // macOS Keychain safeStorage 无法解密历史 settings.key.enc 导致后端生成新密钥、全部 API Key 失效。
  // 若仅存在历史 settings.key.enc，解密成功后自动写回 settings.key；绝不删除已有 settings.key。
  const resolveDesktopSettingsKey = (dataDir) => {
    const explicit = String(process.env.OPS_AGENT_SETTINGS_KEY || '').trim()
    if (explicit) return explicit
    const canUseSafeStorage =
      Boolean(safeStorage && typeof safeStorage.isEncryptionAvailable === 'function') &&
      (() => {
        try {
          return safeStorage.isEncryptionAvailable()
        } catch {
          return false
        }
      })()
    try {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
      const encPath = path.join(dataDir, 'settings.key.enc')
      const plainPath = path.join(dataDir, 'settings.key')
      if (fs.existsSync(plainPath)) {
        const existing = fs.readFileSync(plainPath, 'utf8').trim()
        if (Buffer.from(existing, 'base64').length === 32) {
          if (canUseSafeStorage && !fs.existsSync(encPath)) {
            try {
              fs.writeFileSync(encPath, safeStorage.encryptString(existing), { mode: 0o600 })
            } catch {
              // 钥匙串备份失败不影响主密钥使用。
            }
          }
          return existing
        }
      }
      if (fs.existsSync(encPath) && canUseSafeStorage) {
        try {
          const decrypted = safeStorage.decryptString(fs.readFileSync(encPath)).trim()
          if (Buffer.from(decrypted, 'base64').length === 32) {
            fs.writeFileSync(plainPath, `${decrypted}\n`, { mode: 0o600 })
            return decrypted
          }
        } catch (err) {
          writeLog(
            `[settings-key] safeStorage 无法解密历史 settings.key.enc（常见于未签名重打包或 Dev/正式版切换）：${err?.message || err}\n`,
          )
        }
      }
      const keyBase64 = crypto.randomBytes(32).toString('base64')
      fs.writeFileSync(plainPath, `${keyBase64}\n`, { mode: 0o600 })
      if (canUseSafeStorage && !fs.existsSync(encPath)) {
        try {
          fs.writeFileSync(encPath, safeStorage.encryptString(keyBase64), { mode: 0o600 })
        } catch {
          // 钥匙串备份失败不影响主密钥使用。
        }
      }
      return keyBase64
    } catch {
      return ''
    }
  }
  const desktopSettingsKey = resolveDesktopSettingsKey(app.getPath('userData'))
  // 不继承启动 shell 的代理环境变量：代理统一由应用设置（或显式 .env）决定，避免内网端点被误送进代理。
  const inheritedEnv = { ...process.env }
  for (const key of [
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'no_proxy',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
  ]) {
    delete inheritedEnv[key]
  }
  const backendEnv = {
    ...inheritedEnv,
    ...commandEnv,
    OPS_AGENT_ENV_FILE: envFile || '',
    OPS_AGENT_DATA_DIR: app.getPath('userData'),
    OPS_AGENT_DB: userDataPath('ops-agent.db'),
    OPS_AGENT_PORT: String(API_PORT),
    OPS_AGENT_SCHEMA: schemaPath,
    ...(wasmDir && fs.existsSync(wasmDir) ? { OPS_AGENT_WASM_DIR: wasmDir } : {}),
    ...(desktopSettingsKey ? { OPS_AGENT_SETTINGS_KEY: desktopSettingsKey } : {}),
    // 仅桌面宿主允许读取本机客户端配置（模型导入）
    OPS_AGENT_DESKTOP: '1',
    ...(storage ? { OPS_AGENT_STORAGE: storage } : {}),
    PYTHONUNBUFFERED: '1',
  }
  // Node 模式优先 utilityProcess：渲染进程的 RPC 请求经 MessagePort 直达
  // 同一进程内的 gateway；没有重编产物时退回 spawn + HTTP。
  if (utilityProcess && fs.existsSync(bundledEntry)) {
    backendUtility = utilityProcess.fork(bundledEntry, [], {
      cwd,
      env: backendEnv,
      stdio: 'pipe',
    })
    backendUtility.stdout?.on('data', writeLog)
    backendUtility.stderr?.on('data', writeLog)
    backendUtility.on('message', () => {})
    backendUtility.on('exit', (code) => {
      backendExited = true
      backendReady = false
      writeLog(`utility backend exited: code=${code} at ${new Date().toISOString()}\n`)
      fs.appendFileSync(
        userDataPath('desktop.log'),
        `utility backend exited code=${code} at ${new Date().toISOString()}\n`,
      )
      if (!logStream.writableEnded) logStream.end()
      backendUtility = null
      rpcPort = null
      failRpcPending('后端已退出')
    })
    // 强制 HTTP 回退时不接管 MessagePort，rpcPort 保持 null
    if (!rpcTransportDisabled()) setupRpcPort(backendUtility)
    return { ok: true }
  }
  backendProcess = spawn(file, args, {
    cwd,
    env: app.isPackaged ? { ...backendEnv, ELECTRON_RUN_AS_NODE: '1' } : backendEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  backendProcess.stdout.on('data', writeLog)
  backendProcess.stderr.on('data', writeLog)
  backendProcess.on('error', (error) => {
    backendExited = true
    backendReady = false
    writeLog(`spawn error: ${error.message}\n`)
  })
  backendProcess.on('exit', (code, signal) => {
    backendExited = true
    backendReady = false
    writeLog(`backend exited: code=${code} signal=${signal}\n`)
    if (!logStream.writableEnded) logStream.end()
    backendProcess = null
  })
  return { ok: true }
}

async function waitForBackend(timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isBackendHealthy()) return true
    if (backendExited) return false
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  return false
}

let ensureBackendInFlight = null

async function ensureBackend() {
  if (ensureBackendInFlight) return ensureBackendInFlight
  ensureBackendInFlight = (async () => {
    // 远程模式：后端在别的机器上跑，本机不需要也不应该再拉起一个。
    if (connectionConfig.readConnection(app, API_ORIGIN).mode === 'remote') {
      backendReady = true
      return true
    }
    if (await isBackendHealthy()) return true

    const envFile = prepareEnvFile()
    if (!envFile) {
      await dialog.showMessageBox({
        type: 'error',
        title: '缺少配置',
        message: '找不到配置文件',
        detail: `请把 .env 放到：${userDataPath('.env')}`,
      })
      return false
    }

    const started = startBackend(envFile)
    if (!started.ok) {
      await dialog.showMessageBox({
        type: 'error',
        title: '后端未就绪',
        message: started.reason,
        detail: '请先构建 Node 后端：cd node && npm run build:backend',
      })
      return false
    }

    const ready = await waitForBackend(45000)
    if (!ready) {
      await dialog.showMessageBox({
        type: 'error',
        title: '后端启动失败',
        message: '本地服务未在 45 秒内就绪',
        detail: `日志：${userDataPath('backend.log')}\n配置：${envFile}`,
      })
    }
    return ready
  })().finally(() => {
    ensureBackendInFlight = null
  })
  return ensureBackendInFlight
}

function totalActiveRuns() {
  let total = 0
  for (const count of activeRunsByWindow.values()) total += count
  return total
}

function reloadAllWindows() {
  for (const win of windows) {
    if (win.isDestroyed()) continue
    loadApp(win, win.__sessionId ?? null)
  }
}

async function prepareConnection(connection) {
  if (connection.mode === 'local') {
    backendReady = false
    await ensureBackend()
  } else {
    // 远程模式不需要本机后端；已启动的本机后端保留，切回本机时任务仍在。
    backendReady = true
  }
}

function scheduleReloadWindows(delay = 120) {
  setTimeout(() => {
    reloadAllWindows()
  }, delay)
}

async function switchFromMenu(profileId) {
  const conn = connectionConfig.readConnection(app, API_ORIGIN)
  const current =
    conn.mode === 'local' ? profileId === null : conn.activeProfileId === profileId
  if (current) return
  const targetLabel =
    profileId === null
      ? '本机模式'
      : conn.profiles.find((profile) => profile.id === profileId)?.name || '远程服务器'
  const running = totalActiveRuns()
  if (running > 0) {
    const { response } = await dialog.showMessageBox({
      type: 'question',
      title: `切换到「${targetLabel}」`,
      message: `当前有 ${running} 个任务正在运行`,
      detail:
        '切换后页面会重新加载：远程服务器上的任务会继续运行，本机任务会保留在本机后端，切回后仍可查看。',
      buttons: ['切换', '取消'],
      defaultId: 1,
      cancelId: 1,
    })
    if (response !== 0) return
  }
  try {
    const connection = connectionConfig.activateProfile(app, profileId)
    buildMenu()
    await prepareConnection(connection)
    reloadAllWindows()
  } catch (error) {
    await dialog.showMessageBox({
      type: 'error',
      title: '切换失败',
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

function connectionMenuItems() {
  const conn = connectionConfig.readConnection(app, API_ORIGIN)
  const items = [
    {
      label: '本机模式',
      type: 'radio',
      checked: conn.mode === 'local',
      click: () => void switchFromMenu(null),
    },
    ...conn.profiles.map((profile) => ({
      label: profile.name,
      type: 'radio',
      checked: conn.mode === 'remote' && conn.activeProfileId === profile.id,
      click: () => void switchFromMenu(profile.id),
    })),
  ]
  if (conn.profiles.length === 0) {
    items.push({ label: '还没有保存的服务器', enabled: false })
  }
  items.push({ type: 'separator' })
  items.push({
    label: '管理服务器配置…',
    click: () => {
      const target = BrowserWindow.getFocusedWindow() || mainWindow
      if (!target || target.isDestroyed()) return
      target.focus()
      target.webContents.send('ops-agent:open-settings', 'devices')
    },
  })
  return items
}

function isAllowedAppUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'file:') {
      const target = path.resolve(fileURLToPath(parsed))
      const distDir = path.resolve(__dirname, '..', 'dist')
      const electronDir = path.resolve(__dirname)
      const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p)
      const normTarget = norm(target)
      return (
        normTarget.startsWith(`${norm(distDir)}${path.sep}`) ||
        normTarget.startsWith(`${norm(electronDir)}${path.sep}`)
      )
    }
    const devUrl = process.env.OPS_AGENT_DEV_URL
    if (devUrl) {
      const dev = new URL(devUrl)
      if (parsed.origin === dev.origin) return true
    }
    // 远程模式：页面由远程服务器同源托管，只信任配置里的那个 origin。
    const origin = remoteOrigin()
    if (origin && parsed.origin === origin) return true
    if (!app.isPackaged && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
      return true
    }
    return false
  } catch {
    return false
  }
}

function assertTrustedIpcSender(event) {
  const url = event?.senderFrame?.url || event?.sender?.getURL?.() || ''
  if (!isAllowedAppUrl(url)) {
    throw new Error(`拒绝来自非受信来源的 IPC 调用：${url || 'unknown'}`)
  }
}

function isExternalWebUrl(url) {
  if (!url) return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function createWindow(sessionId = null) {
  const saved = readWindowState()
  const win = new BrowserWindow({
    ...(saved.bounds || { width: 1360, height: 860 }),
    minWidth: WINDOW_MIN_WIDTH,
    minHeight: WINDOW_MIN_HEIGHT,
    title: 'YOUJI',
    // macOS 用自绘顶栏承载会话标题与操作，隐藏原生标题栏（Qoder 式）。
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: { x: 18, y: 11 },
        }
      : {}),
    show: false,
    backgroundColor: '#f7f8f5',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  })
  windows.add(win)
  win.__sessionId = sessionId
  if (!mainWindow || mainWindow.isDestroyed()) mainWindow = win
  const webContentsId = win.webContents.id
  win.webContents.on('destroyed', () => {
    activeRunsByWindow.delete(webContentsId)
  })
  win.webContents.on('did-start-navigation', (_event, url, _inPlace, isMainFrame) => {
    if (!isMainFrame) return
    try {
      fs.appendFileSync(
        userDataPath('desktop.log'),
        `navigate ${url} at ${new Date().toISOString()}\n`,
      )
    } catch {
      // 诊断日志失败不影响导航
    }
  })
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return
    const conn = connectionConfig.readConnection(app, API_ORIGIN)
    if (conn.mode !== 'remote') return
    if (win.__remoteFailDialogOpen) return
    win.__remoteFailDialogOpen = true
    const others = conn.profiles.filter((profile) => profile.id !== conn.activeProfileId)
    const buttons = [
      '重试',
      '切换回本机模式',
      ...others.map((profile) => `切换到「${profile.name}」`),
      '取消',
    ]
    const cancelId = buttons.length - 1
    void dialog
      .showMessageBox(win, {
        type: 'error',
        title: '无法连接远程服务器',
        message: `无法打开 ${conn.baseUrl}`,
        detail: `${errorDescription || '连接失败'}（${errorCode}）`,
        buttons,
        defaultId: 0,
        cancelId,
      })
      .then(async ({ response }) => {
        win.__remoteFailDialogOpen = false
        if (win.isDestroyed()) return
        if (response === 0) {
          loadApp(win, win.__sessionId ?? null)
          return
        }
        if (response === 1) {
          try {
            const connection = connectionConfig.activateProfile(app, null)
            buildMenu()
            await prepareConnection(connection)
            reloadAllWindows()
          } catch {
            // 切换失败时保留当前页面，用户可从菜单重试
          }
          return
        }
        const picked = others[response - 2]
        if (picked) {
          try {
            const connection = connectionConfig.activateProfile(app, picked.id)
            buildMenu()
            await prepareConnection(connection)
            reloadAllWindows()
          } catch {
            // 同上
          }
        }
      })
  })

  void win.loadFile(path.join(__dirname, 'loading.html'))
  win.once('ready-to-show', () => {
    if (saved.maximized) win.maximize()
    win.show()
  })

  let windowStateTimer = null
  const scheduleWindowState = () => {
    if (windowStateTimer) clearTimeout(windowStateTimer)
    windowStateTimer = setTimeout(() => {
      windowStateTimer = null
      writeWindowState(win)
    }, 400)
  }
  win.on('resize', scheduleWindowState)
  win.on('move', scheduleWindowState)
  win.on('maximize', scheduleWindowState)
  win.on('unmaximize', scheduleWindowState)
  win.on('close', () => {
    if (windowStateTimer) clearTimeout(windowStateTimer)
    windowStateTimer = null
    writeWindowState(win)
  })

  // 阻止主窗口顶层导航跳转到外部/不受信任页面，避免 preload 暴露给第三方页面
  win.webContents.on('will-navigate', (event, url) => {
    if (isAllowedAppUrl(url)) return
    event.preventDefault()
    if (isExternalWebUrl(url)) void shell.openExternal(url)
  })
  // 外部链接交给系统浏览器，避免在客户端内打开
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalWebUrl(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('context-menu', (_event, params) => {
    const template = []
    const editFlags = params.editFlags || {}

    if (params.misspelledWord && params.dictionarySuggestions?.length) {
      for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
        template.push({
          label: suggestion,
          click: () => win.webContents.replaceMisspelling(suggestion),
        })
      }
      template.push({ type: 'separator' })
    }

    if (params.isEditable) {
      template.push(
        {
          role: 'undo',
          label: '撤销',
          enabled: Boolean(editFlags.canUndo),
        },
        {
          role: 'redo',
          label: '重做',
          enabled: Boolean(editFlags.canRedo),
        },
        { type: 'separator' },
        {
          role: 'cut',
          label: '剪切',
          enabled: Boolean(editFlags.canCut),
        },
        {
          role: 'copy',
          label: '复制',
          enabled: Boolean(editFlags.canCopy),
        },
        {
          role: 'paste',
          label: '粘贴',
          enabled: Boolean(editFlags.canPaste),
        },
        { type: 'separator' },
        {
          role: 'selectAll',
          label: '全选',
          enabled: Boolean(editFlags.canSelectAll),
        },
      )
    } else if (params.selectionText?.trim()) {
      template.push({
        role: 'copy',
        label: '复制',
        enabled: true,
      })
    }

    if (isExternalWebUrl(params.linkURL)) {
      if (template.length) template.push({ type: 'separator' })
      template.push(
        {
          label: '在浏览器中打开',
          click: () => void shell.openExternal(params.linkURL),
        },
        {
          label: '复制链接地址',
          click: () => clipboard.writeText(params.linkURL),
        },
      )
    }

    if (!app.isPackaged) {
      if (template.length) template.push({ type: 'separator' })
      template.push({
        label: '检查元素',
        click: () => win.webContents.inspectElement(params.x, params.y),
      })
    }

    if (template.length) {
      if (win.isDestroyed()) return
      Menu.buildFromTemplate(template).popup({ window: win })
    }
  })
  win.on('closed', () => {
    windows.delete(win)
    if (mainWindow === win) mainWindow = null
  })
  return win
}

function loadApp(win = mainWindow, sessionId = null) {
  if (!win || win.isDestroyed()) return
  const query = sessionId ? `session=${encodeURIComponent(sessionId)}` : ''
  const conn = connectionConfig.readConnection(app, API_ORIGIN)
  if (conn.mode === 'remote' && conn.baseUrl) {
    // 远程模式直接加载服务器同源托管的 webui：cookie、CSP、SSE 都与浏览器一致。
    const base = conn.baseUrl.replace(/\/+$/, '')
    void win.loadURL(sessionId ? `${base}/?${query}` : `${base}/`)
    return
  }
  if (devUrl) {
    const separator = devUrl.includes('?') ? '&' : '?'
    void win.loadURL(sessionId ? `${devUrl}${separator}${query}` : devUrl)
  } else {
    void win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'), {
      query: sessionId ? { session: String(sessionId) } : undefined,
    })
  }
}

function openSessionWindow(sessionId) {
  const win = createWindow(String(sessionId))
  if (backendReady) {
    loadApp(win, String(sessionId))
  } else {
    void ensureBackend().then(() => loadApp(win, String(sessionId)))
  }
  return true
}

function buildMenu() {
  const template = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    {
      label: '连接',
      submenu: connectionMenuItems(),
    },
    {
      label: '配置',
      submenu: [
        {
          label: '打开配置文件',
          click: () => void shell.openPath(envFilePath()),
        },
        {
          label: '打开后端日志',
          click: () => void shell.openPath(userDataPath('backend.log')),
        },
        {
          label: '检查更新…',
          click: () => {
            const target = BrowserWindow.getFocusedWindow() || mainWindow
            if (target && !target.isDestroyed()) target.focus()
            void updater.check({ manual: true })
          },
        },
        { role: 'reload' },
      ],
    },
    { role: 'editMenu' },
    { role: 'windowMenu' },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

const gotSingleInstanceLock = app.requestSingleInstanceLock()

if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const target = BrowserWindow.getFocusedWindow() || mainWindow
    if (!target || target.isDestroyed()) return
    if (target.isMinimized()) target.restore()
    target.focus()
  })

  app.whenReady().then(async () => {
    installContentSecurityPolicy()
    buildMenu()
    ipcMain.handle('ops-agent:open-session-window', (event, sessionId) => {
      assertTrustedIpcSender(event)
      return openSessionWindow(sessionId)
    })
    ipcMain.handle('ops-agent:api-token', (event) => {
      assertTrustedIpcSender(event)
      // 远程模式不把本机 api-token 暴露给远程页面。
      return remoteOrigin() ? null : readApiToken()
    })
    // 首次启动自动绑定设备用；已有设备后后端会删除该文件，返回 null。
    ipcMain.handle('ops-agent:bootstrap-token', (event) => {
      assertTrustedIpcSender(event)
      return remoteOrigin() ? null : readBootstrapToken()
    })

    // ---- 远程连接配置 ----
    // 渲染进程读到的只有 baseUrl / mode / hasToken，凭证不出主进程。
    ipcMain.handle('ops-agent:connection', (event) => {
      assertTrustedIpcSender(event)
      return connectionConfig.readConnection(app, API_ORIGIN)
    })

    ipcMain.handle('ops-agent:connection-save', async (event, payload) => {
      assertTrustedIpcSender(event)
      const input = payload && typeof payload === 'object' ? payload : {}
      try {
        const connection = connectionConfig.saveConnection(app, input)
        buildMenu()
        // 切换连接方式后旧页面的 origin 已不再受信，由主进程原地重载窗口，
        // 不再重启整个应用；返回 relaunching 兼容旧版渲染进程。
        if (input.relaunch === true || input.reload === true) {
          await prepareConnection(connection)
          scheduleReloadWindows()
          return { ok: true, connection, reloading: true, relaunching: true }
        }
        return { ok: true, connection }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })

    ipcMain.handle('ops-agent:connection-activate', async (event, payload) => {
      assertTrustedIpcSender(event)
      const input = payload && typeof payload === 'object' ? payload : {}
      const profileId =
        typeof input.profileId === 'string' && input.profileId ? input.profileId : null
      try {
        const connection = connectionConfig.activateProfile(app, profileId)
        buildMenu()
        await prepareConnection(connection)
        scheduleReloadWindows()
        return { ok: true, connection, switching: true }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })

    ipcMain.handle('ops-agent:connection-profile-save', async (event, payload) => {
      assertTrustedIpcSender(event)
      const input = payload && typeof payload === 'object' ? payload : {}
      try {
        const connection = connectionConfig.upsertProfile(app, input)
        buildMenu()
        const switching = input.activate === true
        if (switching) {
          await prepareConnection(connection)
          scheduleReloadWindows()
        }
        return { ok: true, connection, switching }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })

    ipcMain.handle('ops-agent:connection-profile-delete', async (event, payload) => {
      assertTrustedIpcSender(event)
      const input = payload && typeof payload === 'object' ? payload : {}
      const id = typeof input.id === 'string' ? input.id : ''
      try {
        const before = connectionConfig.readConnection(app, API_ORIGIN)
        const wasActive = before.mode === 'remote' && before.activeProfileId === id
        const connection = connectionConfig.deleteProfile(app, id)
        buildMenu()
        if (wasActive) {
          await prepareConnection(connection)
          scheduleReloadWindows()
        }
        return { ok: true, connection, switching: wasActive }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })

    ipcMain.handle('ops-agent:connection-probe', async (event, payload) => {
      assertTrustedIpcSender(event)
      const input = payload && typeof payload === 'object' ? payload : {}
      try {
        let baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl : ''
        let token =
          typeof input.deviceToken === 'string' && input.deviceToken ? input.deviceToken : null
        if (typeof input.profileId === 'string' && input.profileId) {
          const profile = connectionConfig.getProfile(app, input.profileId)
          if (!profile) return { ok: false, error: '服务器配置不存在' }
          if (!baseUrl) baseUrl = profile.baseUrl
          if (!token) token = connectionConfig.readProfileToken(app, input.profileId)
        } else if (baseUrl) {
          const normalized = connectionConfig.normalizeBaseUrl(baseUrl)
          const saved = connectionConfig
            .readConnection(app, API_ORIGIN)
            .profiles.find((profile) => profile.baseUrl === normalized)
          if (saved && !token) token = connectionConfig.readProfileToken(app, saved.id)
        }
        const result = await probeRemote({ baseUrl, token })
        return { ok: true, result }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })

    ipcMain.on('ops-agent:active-runs', (event, count) => {
      try {
        assertTrustedIpcSender(event)
      } catch {
        return
      }
      const value = Number(count)
      const normalized = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
      if (normalized > 0) activeRunsByWindow.set(event.sender.id, normalized)
      else activeRunsByWindow.delete(event.sender.id)
    })

    ipcMain.handle('ops-agent:relaunch', (event) => {
      assertTrustedIpcSender(event)
      app.relaunch()
      app.exit(0)
    })

    // 仅"使用远程服务器"的分支需要明文凭证；本机模式返回 null。
    ipcMain.handle('ops-agent:device-token', (event) => {
      assertTrustedIpcSender(event)
      const conn = connectionConfig.readConnection(app, API_ORIGIN)
      if (conn.mode !== 'remote') return null
      return connectionConfig.readDeviceToken(app)
    })

    // 远程模式下前端需要知道后端地址；本机模式返回内置 origin。
    ipcMain.handle('ops-agent:api-origin', (event) => {
      assertTrustedIpcSender(event)
      const conn = connectionConfig.readConnection(app, API_ORIGIN)
      return conn.mode === 'remote' ? conn.baseUrl : API_ORIGIN
    })
    // RPC 优先：utilityProcess 可用时经 MessagePort 直达 gateway；
    // 否则退回本地 /api/rpc（Python 后端或未构建 dist 的开发模式）。
    ipcMain.handle('ops-agent:rpc-invoke', async (event, method, payload) => {
      assertTrustedIpcSender(event)
      // 原生目录选择必须由主进程弹窗；Node 后端无法自行打开系统对话框。
      if (method === 'settings.local.pick-folder') {
        const parent = BrowserWindow.getFocusedWindow() || mainWindow
        try {
          const dialogOptions = {
            title: '选择授权目录',
            properties: ['openDirectory', 'createDirectory'],
          }
          const result = parent
            ? await dialog.showOpenDialog(parent, dialogOptions)
            : await dialog.showOpenDialog(dialogOptions)
          if (result.canceled || !result.filePaths.length) {
            return {
              ok: false,
              error: { code: 'unavailable', message: '系统文件夹选择被取消', status: 503 },
            }
          }
          return { ok: true, result: { paths: result.filePaths } }
        } catch (error) {
          return {
            ok: false,
            error: {
              code: 'unavailable',
              message: `无法打开系统文件夹选择：${error instanceof Error ? error.message : String(error)}`,
              status: 503,
            },
          }
        }
      }
      const direct = rpcRequest({
        type: 'rpc',
        method,
        payload: payload ?? {},
      })
      if (direct) return direct
      return httpRpc(method, payload)
    })
    ipcMain.handle('ops-agent:rpc-subscribe', async (event, method, payload) => {
      assertTrustedIpcSender(event)
      if (!rpcAvailable()) {
        return {
          ok: false,
          error: {
            code: 'unavailable',
            message: '流式订阅需要 MessagePort 后端',
            status: 503,
          },
        }
      }
      const id = `stream-${++rpcSeq}`
      rpcStreams.set(id, event.sender)
      trackStreamOwner(event.sender, id)
      try {
        const response = await rpcRequest({
          type: 'rpc-subscribe',
          id,
          method,
          payload: payload ?? {},
        })
        if (!response || response.ok === false) {
          forgetStream(id)
          return {
            ok: false,
            id,
            error: response?.error ?? { code: 'unavailable', message: '订阅无响应', status: 503 },
          }
        }
        return { ...response, id }
      } catch (error) {
        forgetStream(id)
        return {
          ok: false,
          id,
          error: { code: 'unavailable', message: String(error?.message ?? '订阅失败'), status: 503 },
        }
      }
    })
    ipcMain.handle('ops-agent:rpc-cancel', async (event, id) => {
      assertTrustedIpcSender(event)
      const result = await cancelRpcStream(id)
      return result ?? { ok: false }
    })
    updater.registerIpc()
    updater.init()
    const first = createWindow()
    backendReady = await ensureBackend()
    loadApp(first)
    updater.startPeriodicCheck()
    app.on('activate', async () => {
      if (BrowserWindow.getAllWindows().length !== 0) {
        BrowserWindow.getAllWindows()[0].focus()
        return
      }
      const win = createWindow()
      if (!backendReady) backendReady = await ensureBackend()
      loadApp(win)
    })
  })
}

let quittingAfterBackend = false
app.on('before-quit', (event) => {
  try {
    fs.appendFileSync(userDataPath('desktop.log'), `before-quit at ${new Date().toISOString()}\n`)
  } catch {
    // 诊断日志写不进去不影响退出
  }
  if (backendProcess && !backendProcess.killed) {
    backendProcess.kill('SIGTERM')
  }
  if (backendUtility && !quittingAfterBackend) {
    // 给后端最多 1.2s 完成优雅退出（关闭 SSH 子进程与 SQLite WAL），再退出桌面主进程。
    event.preventDefault()
    quittingAfterBackend = true
    const target = backendUtility
    let done = false
    const finishQuit = () => {
      if (done) return
      done = true
      backendUtility = null
      rpcPort = null
      failRpcPending('后端已退出')
      app.quit()
    }
    target.once('exit', finishQuit)
    setTimeout(finishQuit, 1200)
    try {
      target.kill()
    } catch {
      finishQuit()
    }
    return
  }
  failRpcPending('后端已退出')
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
