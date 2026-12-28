import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  openDatabase,
  readSchemaFile,
  sessions,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const previousDataDir = process.env.OPS_AGENT_DATA_DIR

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-library-'))
  dirs.push(dir)
  process.env.OPS_AGENT_DATA_DIR = join(dir, 'data')
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

function addSession(db: any): void {
  db.insert(sessions)
    .values({
      id: 's-1',
      title: '会话',
      permissionMode: 'auto',
      planApproval: false,
      goalMode: false,
      goalMaxRounds: 5,
      shareMemory: true,
      pinned: false,
      unread: false,
    })
    .run()
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (previousDataDir === undefined) delete process.env.OPS_AGENT_DATA_DIR
  else process.env.OPS_AGENT_DATA_DIR = previousDataDir
})

describe('library api', () => {
  it('creates, lists, updates and deletes an item', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/library',
      payload: { kind: 'skill', name: '磁盘巡检', draft_content: '# 技能' },
    })
    expect(created.statusCode).toBe(201)
    const item = created.json()
    expect(item).toMatchObject({ kind: 'skill', name: '磁盘巡检' })

    const listed = await app.inject({ method: 'GET', url: '/api/library?kind=skill' })
    expect(listed.json()).toHaveLength(1)
    expect(listed.json()[0]).toMatchObject({
      id: item.id,
      kind: 'skill',
      name: '磁盘巡检',
      draft_content: '# 技能',
      latest_version: null,
    })

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/library/${item.id}`,
      payload: { description: '说明' },
    })
    expect(updated.json()).toMatchObject({ description: '说明' })

    const deleted = await app.inject({ method: 'DELETE', url: `/api/library/${item.id}` })
    expect(deleted.json()).toEqual({ id: item.id, deleted: true })
    await app.close()
  })

  it('publishes versions', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const item = (
      await app.inject({
        method: 'POST',
        url: '/api/library',
        payload: { kind: 'skill', name: '技能', draft_content: 'v1' },
      })
    ).json()
    const first = await app.inject({
      method: 'POST',
      url: `/api/library/${item.id}/publish`,
    })
    expect(first.statusCode).toBe(201)
    expect(first.json()).toMatchObject({ version: 1, content: 'v1' })

    const second = await app.inject({
      method: 'POST',
      url: `/api/library/${item.id}/publish`,
      payload: { content: 'v2' },
    })
    expect(second.json()).toMatchObject({ version: 2, content: 'v2' })

    const versions = await app.inject({ method: 'GET', url: `/api/library/${item.id}/versions` })
    expect(versions.json().map((row: any) => row.version)).toEqual([2, 1])

    const latest = await app.inject({ method: 'GET', url: `/api/library/${item.id}/latest` })
    expect(latest.json()).toMatchObject({ version: 2 })

    const listed = await app.inject({ method: 'GET', url: '/api/library?kind=skill' })
    expect(listed.json()[0]).toMatchObject({ id: item.id, latest_version: 2 })
    await app.close()
  })

  it('404s for missing items', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'GET', url: '/api/library/missing/versions' })
    expect(response.statusCode).toBe(404)
    await app.close()
  })
})

describe('attachments api', () => {
  it('uploads, lists, downloads and deletes a text attachment', async () => {
    const { db } = createDatabase()
    addSession(db)
    const app = buildApp({ db, apiToken: null })
    const content = Buffer.from('日志内容', 'utf8').toString('base64')
    const uploaded = await app.inject({
      method: 'POST',
      url: '/api/sessions/s-1/attachments',
      payload: { filename: 'app.log', content_type: 'text/plain', data_base64: content },
    })
    expect(uploaded.statusCode).toBe(201)
    const attachment = uploaded.json()
    expect(attachment).toMatchObject({ filename: 'app.log', has_text: true })

    const listed = await app.inject({ method: 'GET', url: '/api/sessions/s-1/attachments' })
    expect(listed.json()).toHaveLength(1)

    const downloaded = await app.inject({
      method: 'GET',
      url: `/api/attachments/${attachment.id}/download`,
    })
    expect(downloaded.statusCode).toBe(200)
    expect(downloaded.body).toBe('日志内容')

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/attachments/${attachment.id}`,
    })
    expect(deleted.json()).toEqual({ id: attachment.id, deleted: true })
    await app.close()
  })

  it('stores binary attachments without text extraction', async () => {
    const { db } = createDatabase()
    addSession(db)
    const app = buildApp({ db, apiToken: null })
    const content = Buffer.from([0, 1, 2, 3]).toString('base64')
    const uploaded = await app.inject({
      method: 'POST',
      url: '/api/sessions/s-1/attachments',
      payload: {
        filename: 'blob.bin',
        content_type: 'application/octet-stream',
        data_base64: content,
      },
    })
    expect(uploaded.json()).toMatchObject({ has_text: false, size: 4 })
    await app.close()
  })

  it('serves image attachments with image content type and inline preview option', async () => {
    const { db } = createDatabase()
    addSession(db)
    const app = buildApp({ db, apiToken: null })
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const uploaded = await app.inject({
      method: 'POST',
      url: '/api/sessions/s-1/attachments',
      payload: {
        filename: 'screenshot.png',
        content_type: 'image/png',
        data_base64: pngBytes.toString('base64'),
      },
    })
    expect(uploaded.statusCode).toBe(201)
    const attachment = uploaded.json()

    const download = await app.inject({
      method: 'GET',
      url: `/api/attachments/${attachment.id}/download`,
    })
    expect(download.statusCode).toBe(200)
    expect(download.headers['content-type']).toBe('image/png')
    expect(String(download.headers['content-disposition'])).toMatch(/^attachment;/)
    expect(download.headers['x-content-type-options']).toBe('nosniff')
    expect(download.rawPayload.equals(pngBytes)).toBe(true)

    const inline = await app.inject({
      method: 'GET',
      url: `/api/attachments/${attachment.id}/download?inline=1`,
    })
    expect(inline.statusCode).toBe(200)
    expect(inline.headers['content-type']).toBe('image/png')
    expect(String(inline.headers['content-disposition'])).toMatch(/^inline;/)
    await app.close()
  })

  it('infers image content type from filename when upload has no image content type', async () => {
    const { db } = createDatabase()
    addSession(db)
    const app = buildApp({ db, apiToken: null })
    const uploaded = await app.inject({
      method: 'POST',
      url: '/api/sessions/s-1/attachments',
      payload: {
        filename: 'photo.JPG',
        content_type: 'application/octet-stream',
        data_base64: Buffer.from([1, 2, 3]).toString('base64'),
      },
    })
    const attachment = uploaded.json()
    const download = await app.inject({
      method: 'GET',
      url: `/api/attachments/${attachment.id}/download?inline=true`,
    })
    expect(download.headers['content-type']).toBe('image/jpeg')
    expect(String(download.headers['content-disposition'])).toMatch(/^inline;/)
    await app.close()
  })

  it('validates uploads and missing sessions', async () => {
    const { db } = createDatabase()
    addSession(db)
    const app = buildApp({ db, apiToken: null })
    const missing = await app.inject({
      method: 'POST',
      url: '/api/sessions/missing/attachments',
      payload: { filename: 'x', data_base64: 'eA==' },
    })
    expect(missing.statusCode).toBe(404)
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/sessions/s-1/attachments',
      payload: { filename: '' },
    })
    expect(invalid.statusCode).toBe(422)
    await app.close()
  })
})
