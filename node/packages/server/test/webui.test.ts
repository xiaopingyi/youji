import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { buildApp } from '../src/app'
import { resolveWebuiDir } from '../src/webui'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
let envSnapshot: string | undefined

afterEach(() => {
  if (envSnapshot === undefined) delete process.env.OPS_AGENT_WEBUI_DIR
  else process.env.OPS_AGENT_WEBUI_DIR = envSnapshot
  envSnapshot = undefined
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-webui-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

function createWebuiFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-webui-dist-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'assets'), { recursive: true })
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>YOUJI</title>')
  writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("youji")')
  writeFileSync(join(dir, 'brand-mark.svg'), '<svg></svg>')
  return dir
}

function withWebuiDir(dir: string): void {
  envSnapshot = process.env.OPS_AGENT_WEBUI_DIR
  process.env.OPS_AGENT_WEBUI_DIR = dir
}

describe('webui 静态托管', () => {
  it('resolveWebuiDir 优先使用 OPS_AGENT_WEBUI_DIR，缺失时返回 null', () => {
    const dir = createWebuiFixture()
    withWebuiDir(dir)
    expect(resolveWebuiDir()).toBe(resolve(dir))
    process.env.OPS_AGENT_WEBUI_DIR = join(dir, 'missing')
    expect(resolveWebuiDir()).toBeNull()
  })

  it('免认证提供首页与静态资源，并带 CSP 与缓存头', async () => {
    const dir = createWebuiFixture()
    withWebuiDir(dir)
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: 'test-token' })

    const index = await app.inject({ method: 'GET', url: '/' })
    expect(index.statusCode).toBe(200)
    expect(index.headers['content-type']).toContain('text/html')
    expect(index.headers['content-security-policy']).toContain("connect-src 'self'")
    expect(index.headers['cache-control']).toBe('no-cache')
    expect(index.body).toContain('YOUJI')

    const asset = await app.inject({ method: 'GET', url: '/assets/app.js' })
    expect(asset.statusCode).toBe(200)
    expect(asset.headers['content-type']).toContain('text/javascript')
    expect(asset.headers['cache-control']).toContain('immutable')

    const icon = await app.inject({ method: 'GET', url: '/brand-mark.svg' })
    expect(icon.statusCode).toBe(200)
    expect(icon.headers['content-type']).toContain('image/svg+xml')
    await app.close()
  })

  it('SPA 路由回退到 index.html，API 未知路径仍返回 JSON 404', async () => {
    const dir = createWebuiFixture()
    withWebuiDir(dir)
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: 'test-token' })

    const spa = await app.inject({
      method: 'GET',
      url: '/settings/devices',
      headers: { accept: 'text/html' },
    })
    expect(spa.statusCode).toBe(200)
    expect(spa.body).toContain('YOUJI')

    const apiMissing = await app.inject({
      method: 'GET',
      url: '/api/not-a-route',
      headers: { accept: 'text/html', authorization: 'Bearer test-token' },
    })
    expect(apiMissing.statusCode).toBe(404)
    expect(apiMissing.json()).toEqual({ detail: 'Not Found' })

    const denied = await app.inject({ method: 'GET', url: '/api/sessions' })
    expect(denied.statusCode).toBe(401)
    const unknownDenied = await app.inject({
      method: 'GET',
      url: '/api/not-a-route',
      headers: { accept: 'text/html' },
    })
    expect(unknownDenied.statusCode).toBe(401)
    await app.close()
  })

  it('拒绝路径穿越，不泄露 webui 目录之外的文件', async () => {
    const dir = createWebuiFixture()
    const outside = join(dir, '..', `secret-${Date.now()}.txt`)
    writeFileSync(outside, 'top-secret')
    dirs.push(outside)
    withWebuiDir(dir)
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: 'test-token' })

    const traversal = await app.inject({
      method: 'GET',
      url: '/..%2f..%2fetc%2fpasswd',
    })
    expect(traversal.statusCode).toBe(404)
    expect(traversal.body).not.toContain('root:')

    const sibling = await app.inject({
      method: 'GET',
      url: `/${encodeURIComponent(`../${outside.split('/').pop()}`)}`,
    })
    expect(sibling.statusCode).toBe(404)
    expect(sibling.body).not.toContain('top-secret')
    await app.close()
  })
})
