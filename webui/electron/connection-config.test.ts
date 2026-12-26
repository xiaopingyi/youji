import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { readConnection, readDeviceToken, saveConnection, setStorageProvider } = await import(
  '../electron/connection-config.cjs'
)

/**
 * 用一个可控的假 safeStorage 注入，验证"加密 / 不可用 / 沿用 / 解密失败"分支。
 * 不用 vi.mock('electron')：对原生模块的 CJS require 拦截不可靠。
 */
const encryptionAvailable = { value: true }
const encryptCalls: string[] = []

const fakeStorage = {
  isEncryptionAvailable: () => encryptionAvailable.value,
  encryptString: (value: string) => {
    encryptCalls.push(value)
    return Buffer.from(`enc:${value}`)
  },
  decryptString: (buffer: { toString: () => string }) => {
    const text = buffer.toString()
    if (!text.startsWith('enc:')) throw new Error('bad ciphertext')
    return text.slice(4)
  },
}

setStorageProvider(fakeStorage)

const dirs: string[] = []

function fakeApp(): { getPath: (name: string) => string } {
  const dir = mkdtempSync(join(tmpdir(), 'youji-conn-'))
  dirs.push(dir)
  return { getPath: () => dir }
}

const LOCAL_ORIGIN = 'http://127.0.0.1:8787'

beforeEach(() => {
  encryptionAvailable.value = true
  encryptCalls.length = 0
})

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('连接配置', () => {
  it('没有配置文件时默认本机模式', () => {
    const app = fakeApp()
    const connection = readConnection(app, LOCAL_ORIGIN)
    expect(connection).toEqual({ mode: 'local', baseUrl: null, name: null, hasToken: false })
    expect(readDeviceToken(app)).toBeNull()
  })

  it('保存远程地址后读回远程模式，并去掉末尾斜杠', () => {
    const app = fakeApp()
    const saved = saveConnection(app, {
      mode: 'remote',
      baseUrl: 'https://youji.example.com/',
    })
    expect(saved.mode).toBe('remote')
    expect(saved.baseUrl).toBe('https://youji.example.com')
    expect(readConnection(app, LOCAL_ORIGIN).mode).toBe('remote')
  })

  it('地址缺少协议时抛错，而不是静默保存', () => {
    const app = fakeApp()
    expect(() =>
      saveConnection(app, { mode: 'remote', baseUrl: 'youji.example.com' }),
    ).toThrow(/http/)
  })

  it('凭证经 safeStorage 加密后落盘，明文不出现在文件里', () => {
    const app = fakeApp()
    const token = 'device-token-plain-value'
    saveConnection(app, {
      mode: 'remote',
      baseUrl: 'https://youji.example.com',
      deviceToken: token,
    })
    const raw = readFileSync(join(app.getPath(), 'connection.json'), 'utf8')
    expect(raw).not.toContain(token)
    expect(encryptCalls).toContain(token)
    // 但主进程能解回明文
    expect(readDeviceToken(app)).toBe(token)
    // 渲染进程视图只报"有凭证"，不返回明文
    expect(readConnection(app, LOCAL_ORIGIN).hasToken).toBe(true)
    expect(JSON.stringify(readConnection(app, LOCAL_ORIGIN))).not.toContain(token)
  })

  it('safeStorage 不可用时拒绝保存凭证（不静默降级为明文）', () => {
    encryptionAvailable.value = false
    const app = fakeApp()
    expect(() =>
      saveConnection(app, {
        mode: 'remote',
        baseUrl: 'https://youji.example.com',
        deviceToken: 'should-not-be-saved',
      }),
    ).toThrow(/密钥环/)
  })

  it('safeStorage 不可用但仍可保存纯地址（无凭证）', () => {
    encryptionAvailable.value = false
    const app = fakeApp()
    const saved = saveConnection(app, {
      mode: 'remote',
      baseUrl: 'https://youji.example.com',
    })
    expect(saved.mode).toBe('remote')
    expect(saved.hasToken).toBe(false)
  })

  it('同一服务器只更新其他字段时保留原凭证', () => {
    const app = fakeApp()
    saveConnection(app, {
      mode: 'remote',
      baseUrl: 'https://youji.example.com',
      deviceToken: 'keep-me',
    })
    saveConnection(app, {
      mode: 'remote',
      baseUrl: 'https://youji.example.com/',
      name: '家里的 NAS',
    })
    const connection = readConnection(app, LOCAL_ORIGIN)
    expect(connection.baseUrl).toBe('https://youji.example.com')
    expect(connection.name).toBe('家里的 NAS')
    expect(connection.hasToken).toBe(true)
    expect(readDeviceToken(app)).toBe('keep-me')
  })

  it('更换服务器地址且不传凭证时清除旧凭证', () => {
    const app = fakeApp()
    saveConnection(app, {
      mode: 'remote',
      baseUrl: 'https://old.example.com',
      deviceToken: 'old-server-token',
    })
    saveConnection(app, { mode: 'remote', baseUrl: 'https://new.example.com' })
    const connection = readConnection(app, LOCAL_ORIGIN)
    expect(connection.baseUrl).toBe('https://new.example.com')
    expect(connection.hasToken).toBe(false)
    expect(readDeviceToken(app)).toBeNull()
  })

  it('只更新凭证不传地址时沿用已保存的服务器地址', () => {
    const app = fakeApp()
    saveConnection(app, {
      mode: 'remote',
      baseUrl: 'https://youji.example.com',
      deviceToken: 'old-token',
    })
    const saved = saveConnection(app, {
      mode: 'remote',
      deviceToken: 'new-token',
    })
    expect(saved.baseUrl).toBe('https://youji.example.com')
    expect(saved.hasToken).toBe(true)
    expect(readDeviceToken(app)).toBe('new-token')
  })

  it('传 null 凭证表示清除', () => {
    const app = fakeApp()
    saveConnection(app, {
      mode: 'remote',
      baseUrl: 'https://youji.example.com',
      deviceToken: 'to-clear',
    })
    saveConnection(app, {
      mode: 'remote',
      baseUrl: 'https://youji.example.com',
      deviceToken: null,
    })
    expect(readConnection(app, LOCAL_ORIGIN).hasToken).toBe(false)
    expect(readDeviceToken(app)).toBeNull()
  })

  it('切回本机模式会删除配置文件', () => {
    const app = fakeApp()
    saveConnection(app, {
      mode: 'remote',
      baseUrl: 'https://youji.example.com',
      deviceToken: 'x',
    })
    const back = saveConnection(app, { mode: 'local' })
    expect(back.mode).toBe('local')
    expect(readConnection(app, LOCAL_ORIGIN).mode).toBe('local')
    expect(readDeviceToken(app)).toBeNull()
  })

  it('配置文件损坏时退回本机模式，不抛异常', () => {
    const app = fakeApp()
    writeFileSync(join(app.getPath(), 'connection.json'), '{ not json')
    expect(readConnection(app, LOCAL_ORIGIN).mode).toBe('local')
  })

  it('解密失败（换机/密钥环重置）时视为无凭证', () => {
    const app = fakeApp()
    saveConnection(app, {
      mode: 'remote',
      baseUrl: 'https://youji.example.com',
      deviceToken: 'will-fail',
    })
    // 模拟另一台机器：把密文改成解不开的内容
    const file = join(app.getPath(), 'connection.json')
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    parsed.deviceToken = Buffer.from('garbage').toString('base64')
    writeFileSync(file, JSON.stringify(parsed))
    expect(readDeviceToken(app)).toBeNull()
    expect(readConnection(app, LOCAL_ORIGIN).hasToken).toBe(false)
  })
})
