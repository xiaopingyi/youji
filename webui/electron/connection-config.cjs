/**
 * 桌面端连接配置：本机模式与多个已保存的远程服务器配置。
 *
 * 存放位置：userData/connection.json（不含明文凭证）。
 * 凭证：用 Electron safeStorage 加密后存在同一个文件里，键名 deviceToken；
 *       系统未提供 safeStorage 时拒绝保存凭证，不降级为明文文件。
 *
 * 结构（version 2）：
 * {
 *   version: 2,
 *   mode: 'local' | 'remote',
 *   activeProfileId: string | null,
 *   profiles: [{ id, name, baseUrl, deviceToken, tokenEncrypted, createdAt, updatedAt, lastUsedAt }]
 * }
 *
 * 兼容旧版（顶层 mode/baseUrl/name/deviceToken）：读取时视为一个 id 为 legacy 的配置，
 * 下次写入时自动升级为 version 2。切回本机模式不再删除已保存的服务器配置。
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const CONNECTION_FILE = 'connection.json'
const CONFIG_VERSION = 2
const LEGACY_PROFILE_ID = 'legacy'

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

function normalizeBaseUrl(value) {
  return String(value ?? '').trim().replace(/\/+$/, '')
}

function assertValidBaseUrl(baseUrl) {
  if (!/^https?:\/\//i.test(baseUrl)) {
    throw new Error('服务器地址必须以 http:// 或 https:// 开头')
  }
  try {
    const parsed = new URL(baseUrl)
    if (!parsed.hostname) throw new Error('missing host')
  } catch {
    throw new Error('服务器地址格式不正确')
  }
}

function defaultProfileName(baseUrl) {
  try {
    const parsed = new URL(baseUrl)
    return parsed.host || baseUrl
  } catch {
    return baseUrl
  }
}

function newProfileId() {
  return `prof_${crypto.randomBytes(6).toString('hex')}`
}

function normalizeProfile(raw, index) {
  if (!raw || typeof raw !== 'object') return null
  const baseUrl = normalizeBaseUrl(raw.baseUrl)
  if (!/^https?:\/\//i.test(baseUrl)) return null
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `prof_${index}`
  const name =
    typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim()
      : defaultProfileName(baseUrl)
  return {
    id,
    name,
    baseUrl,
    deviceToken: typeof raw.deviceToken === 'string' && raw.deviceToken ? raw.deviceToken : null,
    tokenEncrypted: Boolean(raw.tokenEncrypted),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    lastUsedAt: typeof raw.lastUsedAt === 'string' ? raw.lastUsedAt : null,
  }
}

function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object') {
    return { version: CONFIG_VERSION, mode: 'local', activeProfileId: null, profiles: [] }
  }
  if (Array.isArray(raw.profiles)) {
    const profiles = []
    const seen = new Set()
    raw.profiles.forEach((item, index) => {
      const profile = normalizeProfile(item, index)
      if (!profile || seen.has(profile.id)) return
      seen.add(profile.id)
      profiles.push(profile)
    })
    let mode = raw.mode === 'remote' ? 'remote' : 'local'
    let activeProfileId = typeof raw.activeProfileId === 'string' ? raw.activeProfileId : null
    if (mode === 'remote') {
      if (!activeProfileId || !profiles.some((profile) => profile.id === activeProfileId)) {
        const byUrl =
          typeof raw.baseUrl === 'string'
            ? profiles.find((profile) => profile.baseUrl === normalizeBaseUrl(raw.baseUrl))
            : null
        activeProfileId = byUrl ? byUrl.id : profiles[0]?.id ?? null
        if (!activeProfileId) mode = 'local'
      }
    } else {
      activeProfileId = null
    }
    return { version: CONFIG_VERSION, mode, activeProfileId, profiles }
  }
  if (raw.mode === 'remote' && typeof raw.baseUrl === 'string') {
    const baseUrl = normalizeBaseUrl(raw.baseUrl)
    if (/^https?:\/\//i.test(baseUrl)) {
      const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null
      const profile = {
        id: LEGACY_PROFILE_ID,
        name:
          typeof raw.name === 'string' && raw.name.trim()
            ? raw.name.trim()
            : defaultProfileName(baseUrl),
        baseUrl,
        deviceToken:
          typeof raw.deviceToken === 'string' && raw.deviceToken ? raw.deviceToken : null,
        tokenEncrypted: Boolean(raw.tokenEncrypted),
        createdAt: updatedAt,
        updatedAt,
        lastUsedAt: updatedAt,
      }
      return {
        version: CONFIG_VERSION,
        mode: 'remote',
        activeProfileId: profile.id,
        profiles: [profile],
      }
    }
  }
  return { version: CONFIG_VERSION, mode: 'local', activeProfileId: null, profiles: [] }
}

function readConfig(app) {
  return normalizeConfig(readRaw(app))
}

function writeConfig(app, config) {
  const file = connectionPath(app)
  const next = {
    version: CONFIG_VERSION,
    mode: config.mode === 'remote' ? 'remote' : 'local',
    activeProfileId: config.mode === 'remote' ? config.activeProfileId ?? null : null,
    profiles: config.profiles,
    updatedAt: new Date().toISOString(),
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const text = `${JSON.stringify(next, null, 2)}\n`
  const temporary = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(temporary, text, { mode: 0o600 })
    fs.renameSync(temporary, file)
  } catch {
    try {
      fs.rmSync(temporary, { force: true })
    } catch {
      // 清理临时文件失败不影响写入
    }
    fs.writeFileSync(file, text, { mode: 0o600 })
  }
}

/**
 * 解密设备凭证。
 * - safeStorage 可用且已加密：解密返回明文
 * - 存的是旧版明文（tokenEncrypted 为 false）：原样返回
 * - 加密凭证无法解密（换机、密钥环重置）：当作没有凭证，让界面重新走申请
 */
function decodeToken(profile) {
  if (!profile || typeof profile.deviceToken !== 'string' || !profile.deviceToken) return null
  if (profile.tokenEncrypted) {
    if (!isEncryptionAvailable()) return null
    try {
      const storage = safeStorageOrNull()
      return storage.decryptString(Buffer.from(profile.deviceToken, 'base64'))
    } catch {
      return null
    }
  }
  return profile.deviceToken
}

function encryptToken(token) {
  // 凭证是可长期使用的设备钥匙，不允许明文落盘。
  // safeStorage 不可用（极少数 Linux 无 keyring 场景）时明确拒绝，
  // 而不是悄悄降级成人人可读的文件。
  if (!isEncryptionAvailable()) {
    throw new Error('系统密钥环不可用，无法安全保存设备凭证；请改用本机模式')
  }
  const storage = safeStorageOrNull()
  return {
    deviceToken: storage.encryptString(token).toString('base64'),
    tokenEncrypted: true,
  }
}

function profileView(profile) {
  return {
    id: profile.id,
    name: profile.name,
    baseUrl: profile.baseUrl,
    hasToken: Boolean(decodeToken(profile)),
    lastUsedAt: profile.lastUsedAt ?? null,
    updatedAt: profile.updatedAt ?? null,
  }
}

function activeProfile(config) {
  if (config.mode !== 'remote') return null
  return config.profiles.find((profile) => profile.id === config.activeProfileId) ?? null
}

/**
 * 对外暴露的连接视图（不含明文凭证）。
 * `mode: 'local'` 时 baseUrl 为 null，渲染进程会回退到内置的 127.0.0.1。
 */
function readConnection(app, localOrigin) {
  const config = readConfig(app)
  const active = activeProfile(config)
  return {
    mode: active ? 'remote' : 'local',
    baseUrl: active ? active.baseUrl : null,
    name: active ? active.name : null,
    hasToken: active ? Boolean(decodeToken(active)) : false,
    activeProfileId: active ? active.id : null,
    profiles: config.profiles.map(profileView),
  }
}

/** 渲染进程要用凭证时才取明文；仅在主进程内使用，不通过 IPC 广播。 */
function readDeviceToken(app) {
  const config = readConfig(app)
  const active = activeProfile(config)
  return active ? decodeToken(active) : null
}

function getProfile(app, id) {
  const config = readConfig(app)
  const profile = config.profiles.find((item) => item.id === id)
  return profile ? profileView(profile) : null
}

function readProfileToken(app, id) {
  const config = readConfig(app)
  const profile = config.profiles.find((item) => item.id === id)
  return profile ? decodeToken(profile) : null
}

function applyTokenInput(profile, input) {
  if (input.deviceToken === undefined) return
  if (input.deviceToken === null) {
    profile.deviceToken = null
    profile.tokenEncrypted = false
    return
  }
  if (typeof input.deviceToken === 'string' && input.deviceToken) {
    const encrypted = encryptToken(input.deviceToken)
    profile.deviceToken = encrypted.deviceToken
    profile.tokenEncrypted = encrypted.tokenEncrypted
  }
}

/**
 * 保存连接配置（兼容旧调用方式）。
 * - mode='local'：切回本机模式，保留已保存的服务器配置
 * - mode='remote'：按 profileId / baseUrl 更新或新建配置并设为当前
 * @param {{ mode: string, profileId?: string, baseUrl?: string, name?: string, deviceToken?: string|null }} input
 */
function saveConnection(app, input) {
  const config = readConfig(app)
  const now = new Date().toISOString()
  if (input.mode !== 'remote') {
    config.mode = 'local'
    config.activeProfileId = null
    writeConfig(app, config)
    return readConnection(app)
  }

  const requestedId =
    typeof input.profileId === 'string' && input.profileId ? input.profileId : null
  const requestedBaseUrl =
    input.baseUrl !== undefined ? normalizeBaseUrl(input.baseUrl) : ''
  let profile = null
  if (requestedId) {
    profile = config.profiles.find((item) => item.id === requestedId) ?? null
    if (!profile) throw new Error('服务器配置不存在')
  } else if (requestedBaseUrl) {
    profile = config.profiles.find((item) => item.baseUrl === requestedBaseUrl) ?? null
  } else {
    // 只更新凭证（例如设备接入批准后）时沿用当前激活配置。
    profile = activeProfile(config)
    if (!profile) throw new Error('请填写服务器地址')
  }

  if (!profile) {
    assertValidBaseUrl(requestedBaseUrl)
    profile = {
      id: newProfileId(),
      name:
        typeof input.name === 'string' && input.name.trim()
          ? input.name.trim()
          : defaultProfileName(requestedBaseUrl),
      baseUrl: requestedBaseUrl,
      deviceToken: null,
      tokenEncrypted: false,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: now,
    }
    config.profiles.push(profile)
  } else {
    const previousBaseUrl = profile.baseUrl
    if (requestedBaseUrl) {
      assertValidBaseUrl(requestedBaseUrl)
      profile.baseUrl = requestedBaseUrl
    }
    if (typeof input.name === 'string' && input.name.trim()) profile.name = input.name.trim()
    // 未显式传 deviceToken 时，只有同一台服务器才保留旧凭证；
    // 换服务器必须重新授权，避免把旧服务器的设备钥匙发给新服务器。
    if (input.deviceToken === undefined && requestedBaseUrl && previousBaseUrl !== profile.baseUrl) {
      profile.deviceToken = null
      profile.tokenEncrypted = false
    }
    profile.updatedAt = now
  }

  applyTokenInput(profile, input)
  profile.lastUsedAt = now
  config.mode = 'remote'
  config.activeProfileId = profile.id
  writeConfig(app, config)
  return readConnection(app)
}

/**
 * 新增或编辑服务器配置（不改变当前连接，除非 activate=true）。
 * @param {{ id?: string, name?: string, baseUrl?: string, deviceToken?: string|null, activate?: boolean }} input
 */
function upsertProfile(app, input) {
  const config = readConfig(app)
  const now = new Date().toISOString()
  const id = typeof input.id === 'string' && input.id ? input.id : null
  let profile = id ? config.profiles.find((item) => item.id === id) ?? null : null
  if (id && !profile) throw new Error('服务器配置不存在')

  const hasBaseUrl =
    input.baseUrl !== undefined &&
    input.baseUrl !== null &&
    String(input.baseUrl).trim() !== ''
  const baseUrl = hasBaseUrl
    ? normalizeBaseUrl(input.baseUrl)
    : profile
      ? profile.baseUrl
      : ''
  if (!baseUrl) throw new Error('请填写服务器地址')
  assertValidBaseUrl(baseUrl)

  if (!profile) {
    const duplicate = config.profiles.find((item) => item.baseUrl === baseUrl)
    if (duplicate) throw new Error(`该服务器地址已保存为「${duplicate.name}」`)
    const name =
      typeof input.name === 'string' && input.name.trim()
        ? input.name.trim()
        : defaultProfileName(baseUrl)
    profile = {
      id: newProfileId(),
      name,
      baseUrl,
      deviceToken: null,
      tokenEncrypted: false,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: null,
    }
    config.profiles.push(profile)
  } else {
    const previousBaseUrl = profile.baseUrl
    if (hasBaseUrl && baseUrl !== previousBaseUrl) {
      const duplicate = config.profiles.find(
        (item) => item.id !== profile.id && item.baseUrl === baseUrl,
      )
      if (duplicate) throw new Error(`该服务器地址已保存为「${duplicate.name}」`)
      profile.baseUrl = baseUrl
      if (input.deviceToken === undefined) {
        profile.deviceToken = null
        profile.tokenEncrypted = false
      }
    }
    if (typeof input.name === 'string' && input.name.trim()) profile.name = input.name.trim()
    profile.updatedAt = now
  }

  applyTokenInput(profile, input)
  if (input.activate === true) {
    config.mode = 'remote'
    config.activeProfileId = profile.id
    profile.lastUsedAt = now
  }
  writeConfig(app, config)
  return readConnection(app)
}

function deleteProfile(app, id) {
  const config = readConfig(app)
  const index = config.profiles.findIndex((item) => item.id === id)
  if (index < 0) throw new Error('服务器配置不存在')
  config.profiles.splice(index, 1)
  if (config.mode === 'remote' && config.activeProfileId === id) {
    config.mode = 'local'
    config.activeProfileId = null
  }
  writeConfig(app, config)
  return readConnection(app)
}

/** 切换当前连接：profileId 为 null 时切回本机模式，保留所有已保存配置。 */
function activateProfile(app, profileId) {
  const config = readConfig(app)
  const now = new Date().toISOString()
  if (profileId === null || profileId === undefined || profileId === '') {
    config.mode = 'local'
    config.activeProfileId = null
    writeConfig(app, config)
    return readConnection(app)
  }
  const profile = config.profiles.find((item) => item.id === profileId)
  if (!profile) throw new Error('服务器配置不存在')
  config.mode = 'remote'
  config.activeProfileId = profile.id
  profile.lastUsedAt = now
  writeConfig(app, config)
  return readConnection(app)
}

module.exports = {
  CONNECTION_FILE,
  CONFIG_VERSION,
  connectionPath,
  normalizeBaseUrl,
  defaultProfileName,
  readConnection,
  readDeviceToken,
  getProfile,
  readProfileToken,
  saveConnection,
  upsertProfile,
  deleteProfile,
  activateProfile,
  setStorageProvider,
}
