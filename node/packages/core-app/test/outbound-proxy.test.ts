import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { connect as netConnect, type AddressInfo } from 'node:net'
import { resolve } from 'node:path'

import { createModelClient } from '@ops-agent/core-agent'
import {
  applySchema,
  getAppSettings,
  getSecret,
  migrateProxyDefaults,
  openDatabase,
  upsertAppSettings,
} from '@ops-agent/core-db'
import { describe, expect, it } from 'vitest'

import {
  PROXY_SECRET_REF,
  createProviderFetch,
  isPrivateIpAddress,
  normalizeProviderProxyMode,
  parseProxyUrl,
  proxyFetch,
  proxySettingsView,
  resolveProxyForUrl,
  saveProxySettings,
  setActiveProxyConfig,
  setDnsLookupForTest,
  setLocalInterfaceCidrsForTest,
  shouldBypassProxy,
  shouldBypassProxyAsync,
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

const DIRECT_CONFIG = { mode: 'direct' as const, url: '', username: '', password: '', noProxy: '' }

async function listen(server: ReturnType<typeof createServer>): Promise<string> {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
  const address = server.address() as AddressInfo
  return `http://127.0.0.1:${address.port}`
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  server.closeAllConnections?.()
  return new Promise<void>((done) => server.close(() => done()))
}

function sseHandler(label: string) {
  return (request: IncomingMessage, response: ServerResponse) => {
    request.on('data', () => undefined)
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: label } }] })}\n\n`)
      setTimeout(() => {
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '!' } }] })}\n\n`)
        response.end('data: [DONE]\n\n')
      }, 10)
    })
  }
}

describe('provider proxy mode resolution', () => {
  it('normalizes provider proxy modes', () => {
    expect(normalizeProviderProxyMode('direct')).toBe('direct')
    expect(normalizeProviderProxyMode('proxy')).toBe('proxy')
    expect(normalizeProviderProxyMode('inherit')).toBe('inherit')
    expect(normalizeProviderProxyMode('bogus')).toBe('inherit')
    expect(normalizeProviderProxyMode(null)).toBe('inherit')
  })

  it('classifies private and public IP addresses', () => {
    for (const ip of [
      '127.0.0.1',
      '10.36.16.242',
      '172.16.8.10',
      '192.168.1.50',
      '169.254.1.1',
      '100.64.0.1',
      '::1',
      'fc00::1',
      'fd12::1',
      'fe80::1',
      '::ffff:10.0.0.1',
    ]) {
      expect(isPrivateIpAddress(ip), ip).toBe(true)
    }
    for (const ip of ['8.8.8.8', '93.184.216.34', '2606:4700::1111', '::ffff:8.8.8.8']) {
      expect(isPrivateIpAddress(ip), ip).toBe(false)
    }
  })

  it('resolves provider direct, inherit, and proxy modes with DNS-based private detection', async () => {
    const publicConfig = {
      mode: 'custom' as const,
      url: 'http://127.0.0.1:7897',
      username: '',
      password: '',
      noProxy: '',
    }
    setDnsLookupForTest(async (hostname) => {
      if (hostname === 'aibase.caict.ac.cn') return [{ address: '10.19.16.38', family: 4 }]
      if (hostname === 'internal.example.test') return [{ address: '10.0.0.8', family: 4 }]
      if (hostname === 'public.example.test') return [{ address: '93.184.216.34', family: 4 }]
      throw new Error('ENOTFOUND')
    })
    try {
      const direct = await resolveProxyForUrl('https://api.openai.com/v1/models', {
        providerMode: 'direct',
        config: publicConfig,
      })
      expect(direct).toMatchObject({ bypassed: true, reason: 'provider_direct', effectiveProxy: null })

      const noProxy = await resolveProxyForUrl('https://api.openai.com/v1/models', {
        providerMode: 'inherit',
        config: DIRECT_CONFIG,
      })
      expect(noProxy).toMatchObject({
        bypassed: true,
        reason: 'no_proxy_configured',
        effectiveProxy: null,
      })

      const publicInherit = await resolveProxyForUrl('https://public.example.test/v1/models', {
        providerMode: 'inherit',
        config: publicConfig,
      })
      expect(publicInherit).toMatchObject({
        bypassed: false,
        reason: 'global_proxy',
        effectiveProxy: 'http://127.0.0.1:7897',
        proxySource: 'custom',
      })

      const privateLiteral = await resolveProxyForUrl(
        'http://10.36.16.242:10001/v1/chat/completions',
        { providerMode: 'inherit', config: publicConfig },
      )
      expect(privateLiteral).toMatchObject({ bypassed: true, reason: 'bypass_rule' })

      const dnsPrivate = await resolveProxyForUrl('https://aibase.caict.ac.cn/v1/models', {
        providerMode: 'inherit',
        config: publicConfig,
      })
      expect(dnsPrivate).toMatchObject({ bypassed: true, reason: 'bypass_private_network' })

      const dnsPrivate2 = await resolveProxyForUrl('https://internal.example.test/v1/models', {
        providerMode: 'inherit',
        config: publicConfig,
      })
      expect(dnsPrivate2).toMatchObject({ bypassed: true, reason: 'bypass_private_network' })

      const noProxyRule = await resolveProxyForUrl('https://public.example.test/v1/models', {
        providerMode: 'inherit',
        config: { ...publicConfig, noProxy: 'public.example.test' },
      })
      expect(noProxyRule).toMatchObject({ bypassed: true, reason: 'bypass_rule' })

      const forcedProxy = await resolveProxyForUrl(
        'http://10.36.16.242:10001/v1/chat/completions',
        { providerMode: 'proxy', config: publicConfig },
      )
      expect(forcedProxy).toMatchObject({
        bypassed: false,
        reason: 'provider_proxy',
        effectiveProxy: 'http://127.0.0.1:7897',
      })

      const forcedProxyNoUrl = await resolveProxyForUrl('https://public.example.test/v1/models', {
        providerMode: 'proxy',
        config: DIRECT_CONFIG,
      })
      expect(forcedProxyNoUrl).toMatchObject({
        bypassed: true,
        reason: 'no_proxy_configured',
      })

      const forcedProxyFallback = await resolveProxyForUrl(
        'https://public.example.test/v1/models',
        {
          providerMode: 'proxy',
          config: { ...DIRECT_CONFIG, url: 'http://127.0.0.1:7897' },
        },
      )
      expect(forcedProxyFallback).toMatchObject({
        bypassed: false,
        reason: 'provider_proxy',
        effectiveProxy: 'http://127.0.0.1:7897',
      })
    } finally {
      setDnsLookupForTest(null)
    }
  })

  it('bypasses domains resolving to private IPs and does not bypass on DNS failure', async () => {
    setDnsLookupForTest(async (hostname) => {
      if (hostname === 'internal.example.test') return [{ address: '10.19.16.38', family: 4 }]
      if (hostname === 'public.example.test') return [{ address: '93.184.216.34', family: 4 }]
      throw new Error('ENOTFOUND')
    })
    try {
      expect(await shouldBypassProxyAsync('https://internal.example.test/v1', '')).toBe(true)
      expect(await shouldBypassProxyAsync('https://public.example.test/v1', '')).toBe(false)
      expect(await shouldBypassProxyAsync('https://unresolved.example.test/v1', '')).toBe(false)
    } finally {
      setDnsLookupForTest(null)
    }
  })
})

describe('proxyFetch & SSE streaming through proxy', () => {
  it('routes public requests through the proxy, bypasses private targets, and streams SSE', async () => {
    const proxyHits: string[] = []
    const target = createServer((request, response) => {
      const url = request.url ?? ''
      if (url.includes('/chat/completions')) {
        sseHandler(url.includes('/proxy/') ? 'proxy' : 'direct')(request, response)
        return
      }
      request.resume()
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end(`target:${url}`)
    })
    const targetUrl = await listen(target)
    const targetPort = (target.address() as AddressInfo).port
    const proxy = createServer((request, response) => {
      proxyHits.push(request.url ?? '')
      request.resume()
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end(`proxied:${request.url}`)
    })
    proxy.on('connect', (request, clientSocket, head) => {
      proxyHits.push(`CONNECT ${request.url}`)
      const upstream = netConnect(targetPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) upstream.write(head)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
      })
      upstream.on('error', () => clientSocket.destroy())
      clientSocket.on('error', () => upstream.destroy())
    })
    const proxyUrl = await listen(proxy)
    const config = {
      mode: 'custom' as const,
      url: proxyUrl,
      username: '',
      password: '',
      noProxy: '',
    }
    setDnsLookupForTest(async (hostname) => {
      if (hostname === 'public.example.test') return [{ address: '93.184.216.34', family: 4 }]
      throw new Error('ENOTFOUND')
    })
    try {
      const proxied = await proxyFetch(
        'http://public.example.test:1234/hello',
        {},
        { providerMode: 'proxy', config },
      )
      expect(await proxied.text()).toBe('target:/hello')
      expect(proxyHits).toContain('CONNECT public.example.test:1234')

      const direct = await proxyFetch(
        `${targetUrl}/direct`,
        {},
        { providerMode: 'inherit', config },
      )
      expect(await direct.text()).toBe('target:/direct')
      expect(proxyHits).toHaveLength(1)

      const inheritProxied = await proxyFetch(
        'http://public.example.test:1235/hello2',
        {},
        { providerMode: 'inherit', config },
      )
      expect(await inheritProxied.text()).toBe('target:/hello2')
      expect(proxyHits).toHaveLength(2)

      setActiveProxyConfig(config)
      const proxyClient = createModelClient({
        baseUrl: 'http://public.example.test/v1/proxy',
        model: 'demo',
        apiKey: 'sk-test',
        fetchImpl: createProviderFetch('proxy'),
      })
      const proxyDeltas: string[] = []
      await proxyClient.chatStream(
        { messages: [{ role: 'user', content: 'hi' }] },
        (delta) => {
          if (delta.content) proxyDeltas.push(delta.content)
        },
      )
      expect(proxyDeltas.join('')).toBe('proxy!')
      expect(proxyHits).toHaveLength(3)

      const directClient = createModelClient({
        baseUrl: `${targetUrl}/v1/direct`,
        model: 'demo',
        apiKey: 'sk-test',
        fetchImpl: createProviderFetch('inherit'),
      })
      const directDeltas: string[] = []
      await directClient.chatStream(
        { messages: [{ role: 'user', content: 'hi' }] },
        (delta) => {
          if (delta.content) directDeltas.push(delta.content)
        },
      )
      expect(directDeltas.join('')).toBe('direct!')
      expect(proxyHits).toHaveLength(3)

      const explicitDirect = createModelClient({
        baseUrl: `${targetUrl}/v1/direct`,
        model: 'demo',
        apiKey: 'sk-test',
        fetchImpl: createProviderFetch('direct'),
      })
      const explicitDeltas: string[] = []
      await explicitDirect.chatStream(
        { messages: [{ role: 'user', content: 'hi' }] },
        (delta) => {
          if (delta.content) explicitDeltas.push(delta.content)
        },
      )
      expect(explicitDeltas.join('')).toBe('direct!')
      expect(proxyHits).toHaveLength(3)
    } finally {
      setDnsLookupForTest(null)
      setActiveProxyConfig(DIRECT_CONFIG)
      await Promise.all([closeServer(proxy), closeServer(target)])
    }
  })
})

describe('proxy defaults migration', () => {
  it('migrates legacy system mode once and preserves later explicit system choice', () => {
    const { db, sqlite } = createTestDb()
    try {
      upsertAppSettings(db, { proxyMode: 'system', proxyUrl: 'http://sysox.de:38443' })
      expect(getAppSettings(db).proxyMode).toBe('system')
      expect(migrateProxyDefaults(sqlite)).toContain('proxy_system_to_custom:1')
      expect(getAppSettings(db).proxyMode).toBe('custom')
      expect(migrateProxyDefaults(sqlite)).toEqual([])
      upsertAppSettings(db, { proxyMode: 'system' })
      expect(migrateProxyDefaults(sqlite)).toEqual([])
      expect(getAppSettings(db).proxyMode).toBe('system')
    } finally {
      sqlite.close()
    }
  })

  it('migrates legacy system mode without a saved URL to direct', () => {
    const { db, sqlite } = createTestDb()
    try {
      upsertAppSettings(db, { proxyMode: 'system', proxyUrl: '' })
      expect(migrateProxyDefaults(sqlite)).toContain('proxy_system_to_direct:1')
      expect(getAppSettings(db).proxyMode).toBe('direct')
    } finally {
      sqlite.close()
    }
  })
})
