import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const {
  CONFIG_VERSION,
  activateProfile,
  defaultProfileName,
  deleteProfile,
  getProfile,
  normalizeBaseUrl,
  readConnection,
  readDeviceToken,
  readProfileToken,
  saveConnection,
  setStorageProvider,
  upsertProfile,
} = await import('../electron/connection-config.cjs')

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
    expect(connection).toEqual({
      mode: 'local',
      baseUrl: null,
      name: null,
      hasToken: false,
      activeProfileId: null,
      profiles: [],
    })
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
    expect(saved.name).toBe('youji.example.com')
    expect(saved.profiles).toHaveLength(1)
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

  it('更换服务器地址且不传凭证时清除旧凭证，但保留旧服务器配置', () => {
    const app = fakeApp()
    saveConnection(app, {
      mode: 'remote',
      baseUrl: 'https://old.example.com',
      name: '旧服务器',
      deviceToken: 'old-server-token',
    })
    saveConnection(app, { mode: 'remote', baseUrl: 'https://new.example.com' })
    const connection = readConnection(app, LOCAL_ORIGIN)
    expect(connection.baseUrl).toBe('https://new.example.com')
    expect(connection.hasToken).toBe(false)
    expect(readDeviceToken(app)).toBeNull()
    expect(connection.profiles).toHaveLength(2)
    const old = connection.profiles.find((profile: { name: string }) => profile.name === '旧服务器')
    expect(old?.hasToken).toBe(true)
    expect(readProfileToken(app, old?.id)).toBe('old-server-token')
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

  it('切回本机模式保留已保存的服务器配置，本机模式不返回远程凭证', () => {
    const app = fakeApp()
    saveConnection(app, {
      mode: 'remote',
      baseUrl: 'https://youji.example.com',
      name: '家里的 NAS',
      deviceToken: 'x',
    })
    const back = saveConnection(app, { mode: 'local' })
    expect(back.mode).toBe('local')
    expect(back.baseUrl).toBeNull()
    expect(back.hasToken).toBe(false)
    expect(back.profiles).toHaveLength(1)
    expect(back.profiles[0].name).toBe('家里的 NAS')
    expect(back.profiles[0].hasToken).toBe(true)
    expect(readConnection(app, LOCAL_ORIGIN).mode).toBe('local')
    expect(readDeviceToken(app)).toBeNull()
    // 文件仍然存在，凭证没有丢
    const raw = JSON.parse(readFileSync(join(app.getPath(), 'connection.json'), 'utf8'))
    expect(raw.version).toBe(CONFIG_VERSION)
    expect(raw.mode).toBe('local')
    expect(raw.profiles).toHaveLength(1)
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
    parsed.profiles[0].deviceToken = Buffer.from('garbage').toString('base64')
    writeFileSync(file, JSON.stringify(parsed))
    expect(readDeviceToken(app)).toBeNull()
    expect(readConnection(app, LOCAL_ORIGIN).hasToken).toBe(false)
  })

  it('保存多个服务器配置并切换激活，各自保留名称、地址与凭证', () => {
    const app = fakeApp()
    upsertProfile(app, {
      name: '家里的 NAS',
      baseUrl: 'http://192.168.1.226:8787',
      deviceToken: 'nas-token',
    })
    upsertProfile(app, {
      name: '公司服务器',
      baseUrl: 'https://youji.company.example',
      deviceToken: 'company-token',
    })
    const listed = readConnection(app, LOCAL_ORIGIN)
    expect(listed.mode).toBe('local')
    expect(listed.profiles.map((profile: { name: string }) => profile.name)).toEqual([
      '家里的 NAS',
      '公司服务器',
    ])
    const nas = listed.profiles.find((profile: { name: string }) => profile.name === '家里的 NAS')
    const company = listed.profiles.find(
      (profile: { name: string }) => profile.name === '公司服务器',
    )
    expect(readProfileToken(app, nas.id)).toBe('nas-token')
    expect(readProfileToken(app, company.id)).toBe('company-token')

    const activeNas = activateProfile(app, nas.id)
    expect(activeNas.mode).toBe('remote')
    expect(activeNas.baseUrl).toBe('http://192.168.1.226:8787')
    expect(activeNas.name).toBe('家里的 NAS')
    expect(readDeviceToken(app)).toBe('nas-token')

    const activeCompany = activateProfile(app, company.id)
    expect(activeCompany.activeProfileId).toBe(company.id)
    expect(readDeviceToken(app)).toBe('company-token')
    expect(activeCompany.profiles).toHaveLength(2)

    const local = activateProfile(app, null)
    expect(local.mode).toBe('local')
    expect(local.profiles).toHaveLength(2)
    expect(readDeviceToken(app)).toBeNull()
  })

  it('upsertProfile 支持重命名、编辑地址与凭证、删除', () => {
    const app = fakeApp()
    const created = upsertProfile(app, {
      name: '家里的 NAS',
      baseUrl: 'http://192.168.1.226:8787',
      deviceToken: 'nas-token',
    })
    const nas = created.profiles[0]
    expect(nas.hasToken).toBe(true)

    // 只改名称，凭证保留
    const renamed = upsertProfile(app, { id: nas.id, name: 'NAS 主力机' })
    expect(renamed.profiles[0].name).toBe('NAS 主力机')
    expect(readProfileToken(app, nas.id)).toBe('nas-token')

    // 换地址且不传凭证：旧凭证清除
    const moved = upsertProfile(app, {
      id: nas.id,
      baseUrl: 'http://192.168.1.227:8787',
    })
    expect(moved.profiles[0].baseUrl).toBe('http://192.168.1.227:8787')
    expect(moved.profiles[0].hasToken).toBe(false)
    expect(readProfileToken(app, nas.id)).toBeNull()

    // 换地址并传新凭证
    const rekeyed = upsertProfile(app, {
      id: nas.id,
      baseUrl: 'http://192.168.1.228:8787',
      deviceToken: 'new-token',
    })
    expect(rekeyed.profiles[0].hasToken).toBe(true)
    expect(readProfileToken(app, nas.id)).toBe('new-token')

    // 删除非当前配置不影响本机模式
    const deleted = deleteProfile(app, nas.id)
    expect(deleted.profiles).toHaveLength(0)
    expect(deleted.mode).toBe('local')
  })

  it('删除当前激活的服务器配置会切回本机模式', () => {
    const app = fakeApp()
    const created = upsertProfile(app, {
      name: '家里的 NAS',
      baseUrl: 'http://192.168.1.226:8787',
      deviceToken: 'nas-token',
      activate: true,
    })
    const nas = created.profiles[0]
    expect(readConnection(app, LOCAL_ORIGIN).mode).toBe('remote')
    const after = deleteProfile(app, nas.id)
    expect(after.mode).toBe('local')
    expect(after.profiles).toHaveLength(0)
    expect(readDeviceToken(app)).toBeNull()
  })

  it('拒绝重复的服务器地址，并给出已有配置名称', () => {
    const app = fakeApp()
    upsertProfile(app, {
      name: '家里的 NAS',
      baseUrl: 'http://192.168.1.226:8787',
    })
    expect(() =>
      upsertProfile(app, {
        name: '另一个名字',
        baseUrl: 'http://192.168.1.226:8787/',
      }),
    ).toThrow(/家里的 NAS/)
  })

  it('upsertProfile 带 activate=true 时保存并设为当前连接', () => {
    const app = fakeApp()
    const saved = upsertProfile(app, {
      name: '公司服务器',
      baseUrl: 'https://youji.company.example',
      deviceToken: 'company-token',
      activate: true,
    })
    expect(saved.mode).toBe('remote')
    expect(saved.name).toBe('公司服务器')
    expect(saved.hasToken).toBe(true)
    expect(readDeviceToken(app)).toBe('company-token')
  })

  it('saveConnection 支持按 profileId 激活已有配置', () => {
    const app = fakeApp()
    const created = upsertProfile(app, {
      name: '家里的 NAS',
      baseUrl: 'http://192.168.1.226:8787',
      deviceToken: 'nas-token',
    })
    const nas = created.profiles[0]
    const activated = saveConnection(app, { mode: 'remote', profileId: nas.id })
    expect(activated.mode).toBe('remote')
    expect(activated.activeProfileId).toBe(nas.id)
    expect(readDeviceToken(app)).toBe('nas-token')
  })

  it('旧版 v1 配置读取为 legacy 配置，写入后升级为 v2', () => {
    const app = fakeApp()
    writeFileSync(
      join(app.getPath(), 'connection.json'),
      JSON.stringify({
        mode: 'remote',
        baseUrl: 'https://legacy.example.com/',
        name: '旧版服务器',
        deviceToken: Buffer.from('enc:legacy-token').toString('base64'),
        tokenEncrypted: true,
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
    )
    const connection = readConnection(app, LOCAL_ORIGIN)
    expect(connection.mode).toBe('remote')
    expect(connection.baseUrl).toBe('https://legacy.example.com')
    expect(connection.name).toBe('旧版服务器')
    expect(connection.activeProfileId).toBe('legacy')
    expect(connection.profiles).toHaveLength(1)
    expect(connection.profiles[0].id).toBe('legacy')
    expect(connection.profiles[0].hasToken).toBe(true)
    expect(readDeviceToken(app)).toBe('legacy-token')

    // 下一次写入升级为 v2，legacy 配置保留
    upsertProfile(app, {
      name: '家里的 NAS',
      baseUrl: 'http://192.168.1.226:8787',
    })
    const raw = JSON.parse(readFileSync(join(app.getPath(), 'connection.json'), 'utf8'))
    expect(raw.version).toBe(CONFIG_VERSION)
    expect(raw.profiles.map((profile: { id: string }) => profile.id)).toContain('legacy')
    expect(raw.profiles).toHaveLength(2)
  })

  it('默认名称取服务器主机名，地址规范化去掉末尾斜杠', () => {
    expect(defaultProfileName('http://192.168.1.226:8787/')).toBe('192.168.1.226:8787')
    expect(defaultProfileName('https://youji.example.com')).toBe('youji.example.com')
    expect(normalizeBaseUrl('  http://192.168.1.10:8787/// ')).toBe(
      'http://192.168.1.10:8787',
    )
  })

  it('activateProfile 传入不存在的 id 时抛错', () => {
    const app = fakeApp()
    expect(() => activateProfile(app, 'missing')).toThrow(/不存在/)
    expect(() => deleteProfile(app, 'missing')).toThrow(/不存在/)
    expect(getProfile(app, 'missing')).toBeNull()
  })

  it('safeStorage 不可用时 upsertProfile 带凭证抛错且不落盘', () => {
    encryptionAvailable.value = false
    const app = fakeApp()
    expect(() =>
      upsertProfile(app, {
        name: '家里的 NAS',
        baseUrl: 'http://192.168.1.226:8787',
        deviceToken: 'should-not-be-saved',
      }),
    ).toThrow(/密钥环/)
    expect(readConnection(app, LOCAL_ORIGIN).profiles).toHaveLength(0)
  })
})
