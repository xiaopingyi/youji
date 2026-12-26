import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { applySchema, getSecret, openDatabase } from '@ops-agent/core-db'
import { describe, expect, it } from 'vitest'

import {
  PROXY_SECRET_REF,
  parseProxyUrl,
  proxySettingsView,
  saveProxySettings,
  setLocalInterfaceCidrsForTest,
  shouldBypassProxy,
} from '../src/services/outbound-proxy'

const SCHEMA_PATH = resolve(import.meta.dirname, '../../../../contracts/schema.sql')

function createTestDb() {
  const handle = openDatabase(':memory:')
  applySchema(handle.sqlite, readFileSync(SCHEMA_PATH, 'utf8'))
  return handle
}

describe('outbound proxy URL & bypass parsing', () => {
  it('parses http, https, socks5, bare host:port and extracts embedded credentials', () => {
    expect(parseProxyUrl('127.0.0.1:7897')).toMatchObject({
      cleanUrl: 'http://127.0.0.1:7897',
      protocol: 'http:',
      host: '127.0.0.1',
      port: 7897,
      username: '',
      password: '',
    })
    expect(parseProxyUrl('socks5://proxy.example.com:1080', 'alice', 'pass')).toMatchObject({
      cleanUrl: 'socks5://proxy.example.com:1080',
      protocol: 'socks5:',
      username: 'alice',
      password: 'pass',
    })
    expect(parseProxyUrl('http://bob:p%40ss@10.0.0.2:8080/')).toMatchObject({
      cleanUrl: 'http://10.0.0.2:8080',
      protocol: 'http:',
      username: 'bob',
      password: 'p@ss',
    })
    expect(() => parseProxyUrl('ftp://127.0.0.1:21')).toThrow(/不支持的代理协议/)
  })

  it('always bypasses loopback and private LAN addresses, and matches CIDR/domain/wildcard rules', () => {
    expect(shouldBypassProxy('http://127.0.0.1:8090/api/health', '')).toBe(true)
    expect(shouldBypassProxy('http://localhost:11434/v1/models', '')).toBe(true)
    expect(shouldBypassProxy('http://10.36.16.242:10001/v1/chat/completions', '')).toBe(true)
    expect(shouldBypassProxy('http://172.16.8.10:8080/v1', '')).toBe(true)
    expect(shouldBypassProxy('http://192.168.1.50:11434/v1', '')).toBe(true)
    expect(shouldBypassProxy('http://100.92.10.201:8080/v1', '')).toBe(true)
    expect(shouldBypassProxy('https://nas.tail1234.ts.net/v1', '')).toBe(true)
    expect(shouldBypassProxy('http://ollama:11434/v1', '')).toBe(true)
    expect(shouldBypassProxy('http://my-nas:8080/v1', '')).toBe(true)
    expect(shouldBypassProxy('http://nas.local:8080/v1', '')).toBe(true)
    expect(shouldBypassProxy('https://api.openai.com/v1/models', '')).toBe(false)

    // 动态感知本机网卡/VPN 子网（例如 ZeroTier / WireGuard / 公司 VPN 自定义网段）
    setLocalInterfaceCidrsForTest(['198.18.0.5/16'])
    try {
      expect(shouldBypassProxy('http://198.18.42.9:8080/v1', '')).toBe(true)
      expect(shouldBypassProxy('http://198.19.10.20:8080/v1', '')).toBe(false)
    } finally {
      setLocalInterfaceCidrsForTest(null)
    }

    const rules = '198.18.0.0/15, *.example.cn, .company.org, internal.example.com'
    expect(shouldBypassProxy('http://198.19.10.20:8080/v1', rules)).toBe(true)
    expect(shouldBypassProxy('https://api.example.cn/v1', rules)).toBe(true)
    expect(shouldBypassProxy('https://ai.company.org/v1', rules)).toBe(true)
    expect(shouldBypassProxy('https://internal.example.com/v1', rules)).toBe(true)
    expect(shouldBypassProxy('https://api.anthropic.com/v1/messages', rules)).toBe(false)
  })
})

describe('saveProxySettings persistence & secret encryption', () => {
  it('saves custom proxy without credentials, encrypts optional password, and supports clearing', () => {
    const { db, sqlite } = createTestDb()
    try {
      const cipher = {
        encrypt: (plain: string) => `enc:${plain}`,
        decrypt: (text: string) => text.replace(/^enc:/, ''),
      }

      // 1. 无账密保存
      const noAuth = saveProxySettings(
        db,
        { mode: 'custom', url: 'http://127.0.0.1:7897', no_proxy: '10.0.0.0/8' },
        cipher,
      )
      expect(noAuth).toMatchObject({
        mode: 'custom',
        url: 'http://127.0.0.1:7897',
        username: '',
        has_password: false,
        no_proxy: '10.0.0.0/8',
        effective_proxy: 'http://127.0.0.1:7897',
      })
      expect(getSecret(db, PROXY_SECRET_REF)).toBeNull()

      // 2. URL 中粘贴带账密地址时自动拆出并加密保存密码，URL 不留明文
      const withAuth = saveProxySettings(
        db,
        { mode: 'custom', url: 'socks5://alice:top-secret@proxy.example.com:1080' },
        cipher,
      )
      expect(withAuth).toMatchObject({
        mode: 'custom',
        url: 'socks5://proxy.example.com:1080',
        username: 'alice',
        has_password: true,
      })
      expect(JSON.stringify(withAuth)).not.toContain('top-secret')
      expect(getSecret(db, PROXY_SECRET_REF)?.ciphertext).toBe('enc:top-secret')

      // 3. 更新 no_proxy 且不传 password 时保留原有密码
      const kept = saveProxySettings(db, { no_proxy: '.cn,10.0.0.0/8' }, cipher)
      expect(kept.has_password).toBe(true)
      expect(getSecret(db, PROXY_SECRET_REF)?.ciphertext).toBe('enc:top-secret')

      // 4. clear_password 清除密码
      const cleared = saveProxySettings(db, { clear_password: true }, cipher)
      expect(cleared.has_password).toBe(false)
      expect(getSecret(db, PROXY_SECRET_REF)).toBeNull()
      expect(proxySettingsView(db).has_password).toBe(false)
    } finally {
      sqlite.close()
    }
  })
})
