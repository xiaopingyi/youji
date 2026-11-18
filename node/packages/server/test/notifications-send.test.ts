import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createNotificationChannel,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { createNotificationSendService } from '@ops-agent/core-app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const servers: Server[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-notify-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

async function mockServer(
  respond: (
    body: Record<string, unknown>,
    headers: Record<string, string | string[] | undefined>,
  ) => unknown,
): Promise<{
  url: string
  lastHeaders: () => Record<string, string | string[] | undefined>
  lastBody: () => Record<string, unknown>
}> {
  let headers: Record<string, string | string[] | undefined> = {}
  let body: Record<string, unknown> = {}
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      headers = request.headers
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(respond(body, headers)))
    })
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mock server 启动失败')
  return {
    url: `http://127.0.0.1:${address.port}`,
    lastHeaders: () => headers,
    lastBody: () => body,
  }
}

function channel(db: OpsDatabase, kind: string, config: Record<string, unknown>) {
  return createNotificationChannel(db, {
    name: `${kind} 测试`,
    kind,
    configCiphertext: JSON.stringify(config),
    events: ['alert'],
    enabled: true,
  })
}

afterEach(async () => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))),
  )
})

describe('notification send', () => {
  it('posts a signed JSON webhook', async () => {
    const db = createDatabase()
    const mock = await mockServer(() => ({ ok: true }))
    const row = channel(db, 'webhook', { url: mock.url, secret: 's3cret', format: 'json' })
    const service = createNotificationSendService(db, { decrypt: (value) => value })
    const result = (await service['notifications.channels'].test({ channel_id: row.id })) as {
      ok: boolean
    }
    expect(result.ok).toBe(true)
    expect(mock.lastHeaders()['x-ops-signature']).toMatch(/^sha256=[0-9a-f]{64}$/)
    expect(mock.lastBody()).toMatchObject({ source: 'ops-agent', title: '[YOUJI] 通知渠道测试' })
  })

  it('checks WeCom errcode and reports failures', async () => {
    const db = createDatabase()
    const ok = await mockServer(() => ({ errcode: 0 }))
    const service = createNotificationSendService(db, { decrypt: (value) => value })
    const okRow = channel(db, 'wecom', { webhook: ok.url })
    await expect(
      service['notifications.channels'].test({ channel_id: okRow.id }),
    ).resolves.toMatchObject({ ok: true })

    const failed = await mockServer(() => ({ errcode: 93000, errmsg: 'invalid webhook' }))
    const failRow = channel(db, 'wecom', { webhook: failed.url })
    await expect(
      service['notifications.channels'].test({ channel_id: failRow.id }),
    ).rejects.toThrow(/invalid webhook/)
  })

  it('validates email config and reports SMTP connection failures', async () => {
    const db = createDatabase()
    const service = createNotificationSendService(db, { decrypt: (value) => value })

    const missingFrom = channel(db, 'email', { smtp_host: 'localhost', mail_to: ['a@b.c'] })
    await expect(
      service['notifications.channels'].test({ channel_id: missingFrom.id }),
    ).rejects.toMatchObject({ code: 'invalid_argument' })

    const unreachable = channel(db, 'email', {
      smtp_host: '127.0.0.1',
      smtp_port: 1,
      security: 'none',
      mail_from: 'a@b.c',
      mail_to: ['a@b.c'],
    })
    await expect(
      service['notifications.channels'].test({ channel_id: unreachable.id }),
    ).rejects.toMatchObject({ code: 'unavailable' })
  })
})
