const { app, BrowserWindow, Menu, dialog, shell, clipboard } = require('electron')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const API_PORT = 8787
const API_ORIGIN = `http://127.0.0.1:${API_PORT}`
const devUrl = process.env.ELECTRON_START_URL

// 开发版与已安装客户端隔离单实例锁和用户数据，避免互相抢占
if (!app.isPackaged) {
  app.setName('Ops Agent Studio Dev')
  app.setPath('userData', path.join(app.getPath('appData'), 'ops-agent-studio-dev'))
}

let mainWindow = null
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

function envFilePath() {
  return app.isPackaged ? userDataPath('.env') : path.join(repoRoot(), '.env')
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
  backendLog.write(`\n===== ${new Date().toISOString()} starting backend =====\n`)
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
  backendProcess.stdout.pipe(backendLog)
  backendProcess.stderr.pipe(backendLog)
  backendProcess.on('error', (error) => {
    backendExited = true
    backendLog?.write(`spawn error: ${error.message}\n`)
  })
  backendProcess.on('exit', (code, signal) => {
    backendExited = true
    backendLog?.write(`backend exited: code=${code} signal=${signal}\n`)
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

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1080,
    minHeight: 700,
    title: 'Ops Agent Studio',
    show: false,
    backgroundColor: '#f6f7f9',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  void mainWindow.loadFile(path.join(__dirname, 'loading.html'))
  mainWindow.once('ready-to-show', () => mainWindow?.show())

  // 外部链接交给系统浏览器，避免在客户端内打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalWebUrl(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('context-menu', (_event, params) => {
    const template = []
    const editFlags = params.editFlags || {}

    if (params.misspelledWord && params.dictionarySuggestions?.length) {
      for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
        template.push({
          label: suggestion,
          click: () => mainWindow?.webContents.replaceMisspelling(suggestion),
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
        click: () =>
          mainWindow?.webContents.inspectElement(params.x, params.y),
      })
    }

    if (template.length) {
      if (!mainWindow || mainWindow.isDestroyed()) return
      Menu.buildFromTemplate(template).popup({ window: mainWindow })
    }
  })
  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

function loadApp() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (devUrl) {
    void mainWindow.loadURL(devUrl)
  } else {
    void mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'))
  }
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
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  app.whenReady().then(async () => {
    buildMenu()
    createWindow()
    backendReady = await ensureBackend()
    loadApp()
    app.on('activate', async () => {
      if (BrowserWindow.getAllWindows().length !== 0) return
      createWindow()
      if (!backendReady) backendReady = await ensureBackend()
      loadApp()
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
