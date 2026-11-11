const { app, BrowserWindow, Menu, dialog, shell, clipboard, ipcMain, session, screen } = require('electron')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const updater = require('./updater.cjs')

const API_PORT = 8787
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
    const raw = JSON.parse(
      fs.readFileSync(userDataPath(WINDOW_STATE_FILE), 'utf8'),
    )
    const bounds = raw?.bounds
    if (!bounds) return {}
    const values = [bounds.x, bounds.y, bounds.width, bounds.height]
    if (!values.every(Number.isFinite)) return {}
    if (bounds.width < WINDOW_MIN_WIDTH || bounds.height < WINDOW_MIN_HEIGHT) {
      return {}
    }
    const visible = screen.getAllDisplays().some((display) => {
      const area = display.workArea
      return (
        bounds.x < area.x + area.width &&
        bounds.x + bounds.width > area.x &&
        bounds.y < area.y + area.height &&
        bounds.y + bounds.height > area.y
      )
    })
    if (!visible) return {}
    return { bounds, maximized: Boolean(raw.maximized) }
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
      JSON.stringify(
        { bounds, maximized, updatedAt: new Date().toISOString() },
        null,
        2,
      ),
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

function backendBinaryPath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'backend', 'ops-agent-backend')
  }
  const venv = process.platform === 'win32' ? 'Scripts/ops-agent.exe' : 'bin/ops-agent'
  return path.join(repoRoot(), 'backend', '.venv', venv)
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
  // .env 里可能带引号，python-dotenv 会去掉，这里保持一致
  if (configured) return configured.replace(/^['"]|['"]$/g, '')
  try {
    const token = fs.readFileSync(userDataPath('api-token'), 'utf8').trim()
    return token || null
  } catch {
    return null
  }
}

const { CSP_POLICY } = require('./csp-policy.cjs')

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
        'Content-Security-Policy': [CSP_POLICY],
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

function startBackend(envFile) {
  const binary = backendBinaryPath()
  if (!fs.existsSync(binary)) {
    return { ok: false, reason: `找不到后端程序：${binary}` }
  }
  const configuredStorage = readEnvValue(envFile, 'OPS_AGENT_STORAGE')
  // 打包版默认本地 SQLite；用户可在 .env 里显式改成 postgres
  const storage = app.isPackaged ? configuredStorage || 'local' : configuredStorage
  backendExited = false
  backendLog = fs.createWriteStream(userDataPath('backend.log'), { flags: 'a' })
  const logStream = backendLog
  const writeLog = (chunk) => {
    if (!logStream.writableEnded) logStream.write(chunk)
  }
  writeLog(`\n===== ${new Date().toISOString()} starting backend =====\n`)
  backendProcess = spawn(binary, ['desktop', '--port', String(API_PORT)], {
    cwd: backendCwd(),
    env: {
      ...process.env,
      OPS_AGENT_ENV_FILE: envFile || '',
      OPS_AGENT_DATA_DIR: app.getPath('userData'),
      ...(storage ? { OPS_AGENT_STORAGE: storage } : {}),
      PYTHONUNBUFFERED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  backendProcess.stdout.on('data', writeLog)
  backendProcess.stderr.on('data', writeLog)
  backendProcess.on('error', (error) => {
    backendExited = true
    writeLog(`spawn error: ${error.message}\n`)
  })
  backendProcess.on('exit', (code, signal) => {
    backendExited = true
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

async function ensureBackend() {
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
      detail: '请先构建后端 sidecar：cd backend && ./packaging/build.sh',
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
  if (!mainWindow || mainWindow.isDestroyed()) mainWindow = win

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
    ipcMain.handle('ops-agent:open-session-window', (_event, sessionId) =>
      openSessionWindow(sessionId),
    )
    ipcMain.handle('ops-agent:api-token', () => readApiToken())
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

app.on('before-quit', () => {
  if (backendProcess && !backendProcess.killed) {
    backendProcess.kill('SIGTERM')
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
