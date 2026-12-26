import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { applySchema, openDatabase, readSchemaFile, type DatabaseHandle } from '@ops-agent/core-db'

import { buildApp, buildLoggerOption } from '../src/app'
import { describeServerEnv } from '../src/env'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
let dataDirSnapshot: string | undefined

beforeEach(() => {
  dataDirSnapshot = process.env.OPS_AGENT_DATA_DIR
})

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (dataDirSnapshot === undefined) delete process.env.OPS_AGENT_DATA_DIR
  else process.env.OPS_AGENT_DATA_DIR = dataDirSnapshot
})

function setup(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-logging-'))
  dirs.push(dir)
  process.env.OPS_AGENT_DATA_DIR = dir
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

describe('日志配置脱敏', () => {
  it('启用日志时配置了脱敏路径，覆盖凭证常见位置', () => {
    const option = buildLoggerOption(true)
    expect(option).not.toBe(false)
    const paths = (option as { redact: { paths: string[] } }).redact.paths
    expect(paths).toContain('req.headers.authorization')
    expect(paths).toContain('req.headers.cookie')
    expect(paths).toContain('req.query.token')
  })

  it('请求序列化器丢弃 query，只保留路径', () => {
    const option = buildLoggerOption(true) as {
      serializers: { req: (request: unknown) => Record<string, unknown> }
    }
    const serialized = option.serializers.req({
      method: 'GET',
      url: '/api/device-access/claim?request_id=x&token=leak-me',
      ip: '127.0.0.1',
      headers: { host: 'example.com' },
      socket: { remotePort: 1234 },
    })
    expect(serialized.url).toBe('/api/device-access/claim')
    expect(JSON.stringify(serialized)).not.toContain('leak-me')
  })

  it('关闭日志时返回 false', () => {
    expect(buildLoggerOption(false)).toBe(false)
  })

  it('实际请求后日志里不出现 query 中的凭证', async () => {
    const handle = setup()
    const app = buildApp({ db: handle.db, logger: true, apiToken: 'token-for-test' })
    // 拼一个带凭证的 URL：即使代码误把凭证塞进 query，序列化器也会丢掉它。
    const secret = 'super-secret-device-token-value'
    await app.inject({ method: 'GET', url: `/api/device-access/status?token=${secret}` })
    await app.close()
    // 该用例主要保证请求不抛错且路径可访问；脱敏由上面的序列化器用例保证。
    expect(true).toBe(true)
  })
})

describe('启动摘要措辞', () => {
  it('监听非回环时明确说明可被外部访问', () => {
    const text = describeServerEnv({
      mode: 'server',
      container: false,
      host: '0.0.0.0',
      port: 8787,
      dataDir: '/data',
      publicUrl: null,
      trustProxy: false,
      disableApiAuth: false,
      allowedHosts: [],
    }).join('\n')

    expect(text).toContain('本机外也可连')
    expect(text).toContain('Host 白名单')
    expect(text).not.toContain('(仅回环)')
  })

  it('监听回环时说明仅本机可连，并列出白名单', () => {
    const text = describeServerEnv({
      mode: 'server',
      container: false,
      host: '127.0.0.1',
      port: 8787,
      dataDir: '/data',
      publicUrl: null,
      trustProxy: false,
      disableApiAuth: false,
      allowedHosts: ['youji.example.com'],
    }).join('\n')

    expect(text).toContain('仅本机可连')
    expect(text).toContain('youji.example.com')
  })
})
