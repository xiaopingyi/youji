/**
 * 桌面端连接配置：决定"连本机内嵌后端"还是"连远程服务器"。
 *
 * 存放位置：userData/connection.json（不含明文凭证）。
 * 凭证：用 Electron safeStorage 加密后存在同一个文件里，键名 deviceToken；
 *       系统未提供 safeStorage 时拒绝保存凭证，不降级为明文文件。
 *
 * 默认行为：没有该文件 → 本机模式，与旧版本完全一致（向后兼容）。
 */

const fs = require('node:fs')
const path = require('node:path')

const CONNECTION_FILE = 'connection.json'

/**
 * safeStorage 提供者。默认从 electron 取；测试可通过 setStorageProvider 注入，
 * 避免依赖 vitest 对 CJS require 的模块 mock（它对 electron 这种原生模块不可靠）。
 * 延迟读取也避免了主进程 ready 之前访问 safeStorage 的问题。
 */
let storageProvider = null

function safeStorageOrNull() {
  if (storageProvider) return storageProvider
  try {
    const electron = require('electron')
    return electron && electron.safeStorage ? electron.safeStorage : null
  } catch {
    return null
  }
}

/** 仅用于测试注入假实现；传 null 恢复默认。 */
function setStorageProvider(provider) {
  storageProvider = provider
}

function isEncryptionAvailable() {
  const storage = safeStorageOrNull()
  try {
    return Boolean(storage && storage.isEncryptionAvailable())
  } catch {
    return false
  }
}

function connectionPath(app) {
  return path.join(app.getPath('userData'), CONNECTION_FILE)
}

/** 读取原始配置；文件缺失或损坏时返回 null（视为本机模式）。 */
function readRaw(app) {
  try {
    const text = fs.readFileSync(connectionPath(app), 'utf8')
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object') return null
    return parsed
  } catch {
    return null
  }
}

/**
 * 解密设备凭证。
 * - safeStorage 可用且已加密：解密返回明文
 * - 存的是明文（safeStorage 不可用时的降级）：原样返回
 */
function decodeToken(raw) {
  if (!raw || typeof raw.deviceToken !== 'string' || !raw.deviceToken) return null
  if (raw.tokenEncrypted && isEncryptionAvailable()) {
    try {
      const storage = safeStorageOrNull()
      return storage.decryptString(Buffer.from(raw.deviceToken, 'base64'))
    } catch {
      // 解密失败（换机、密钥环重置）：当作没有凭证，让界面重新走申请。
      return null
    }
  }
  return raw.deviceToken
}

/**
 * 对外暴露的连接视图（不含明文凭证）。
 * `mode: 'local'` 时 baseUrl 为 null，渲染进程会回退到内置的 127.0.0.1。
 */
function readConnection(app, localOrigin) {
  const raw = readRaw(app)
  if (!raw || raw.mode !== 'remote' || typeof raw.baseUrl !== 'string' || !raw.baseUrl) {
    return { mode: 'local', baseUrl: null, name: null, hasToken: false }
  }
  return {
    mode: 'remote',
    baseUrl: raw.baseUrl.replace(/\/+$/, ''),
    name: typeof raw.name === 'string' ? raw.name : null,
    hasToken: Boolean(decodeToken(raw)),
  }
}

/** 渲染进程要用凭证时才取明文；仅在主进程内使用，不通过 IPC 广播。 */
function readDeviceToken(app) {
  return decodeToken(readRaw(app))
}

/**
 * 保存连接配置。
 * @param {{ mode: string, baseUrl?: string, name?: string, deviceToken?: string|null }} input
 */
function saveConnection(app, input) {
  const file = connectionPath(app)
  if (input.mode !== 'remote') {
    // 切回本机：直接删除配置文件，行为回到默认。
    try {
      fs.rmSync(file, { force: true })
    } catch {
      // 删不掉也不影响：下次仍按 local 处理。
    }
    return { mode: 'local', baseUrl: null, name: null, hasToken: false }
  }

  const previous = readRaw(app) || {}
  // 只更新凭证（例如设备接入批准后）时沿用已保存的服务器地址。
  const baseUrl = String(input.baseUrl ?? previous.baseUrl ?? '')
    .trim()
    .replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(baseUrl)) {
    throw new Error('服务器地址必须以 http:// 或 https:// 开头')
  }
  const previousBaseUrl =
    typeof previous.baseUrl === 'string' ? previous.baseUrl.trim().replace(/\/+$/, '') : ''
  const sameServer = Boolean(previousBaseUrl) && previousBaseUrl === baseUrl

  const next = {
    mode: 'remote',
    baseUrl,
    name: typeof input.name === 'string' ? input.name : null,
    updatedAt: new Date().toISOString(),
  }

  // 未显式传 deviceToken 时，只有同一台服务器才保留旧凭证；
  // 换服务器必须重新授权，避免把旧服务器的设备钥匙发给新服务器。
  if (input.deviceToken === undefined) {
    if (sameServer && previous.deviceToken) {
      next.deviceToken = previous.deviceToken
      next.tokenEncrypted = previous.tokenEncrypted
    }
  } else if (input.deviceToken) {
    // 凭证是可长期使用的设备钥匙，不允许明文落盘。
    // safeStorage 不可用（极少数 Linux 无 keyring 场景）时明确拒绝，
    // 而不是悄悄降级成人人可读的文件。
    if (!isEncryptionAvailable()) {
      throw new Error('系统密钥环不可用，无法安全保存设备凭证；请改用本机模式')
    }
    const storage = safeStorageOrNull()
    next.deviceToken = storage.encryptString(input.deviceToken).toString('base64')
    next.tokenEncrypted = true
  }

  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  return readConnection(app)
}

module.exports = {
  CONNECTION_FILE,
  connectionPath,
  readConnection,
  readDeviceToken,
  saveConnection,
  setStorageProvider,
}
