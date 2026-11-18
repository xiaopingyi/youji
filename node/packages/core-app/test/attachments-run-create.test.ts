import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createSession,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import {
  createAttachmentService,
  isTextualContentType,
  MAX_ATTACHMENT_BYTES,
} from '../src/services/attachments'
import { createRunService } from '../src/services/runs'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const previousDataDir = process.env.OPS_AGENT_DATA_DIR

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-attachments-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-attachments-data-'))
  dirs.push(dir)
  process.env.OPS_AGENT_DATA_DIR = dir
})

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (previousDataDir === undefined) delete process.env.OPS_AGENT_DATA_DIR
  else process.env.OPS_AGENT_DATA_DIR = previousDataDir
})

describe('attachment service', () => {
  it('uploads a file to the session directory and returns the row', async () => {
    const { db } = createDatabase()
    const session = createSession(db, { title: '附件会话' })
    const service = createAttachmentService(db)

    const row = await service.create(session.id, {
      filename: 'notes.txt',
      contentType: 'text/plain',
      dataBase64: Buffer.from('hello ops').toString('base64'),
    })

    expect(row.sessionId).toBe(session.id)
    expect(row.filename).toBe('notes.txt')
    expect(row.contentType).toBe('text/plain')
    expect(row.size).toBe(9)
    expect(row.storagePath).toBe(
      join(process.env.OPS_AGENT_DATA_DIR as string, 'attachments', session.id, row.id),
    )
    expect(existsSync(row.storagePath as string)).toBe(true)
    expect(readFileSync(row.storagePath as string, 'utf8')).toBe('hello ops')
  })

  it('rejects attachments above the 10MB limit', async () => {
    const { db } = createDatabase()
    const session = createSession(db, { title: '超限' })
    const service = createAttachmentService(db)
    const oversized = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1).toString('base64')

    await expect(
      service.create(session.id, { filename: 'big.bin', dataBase64: oversized }),
    ).rejects.toThrow('10MB')
  })

  it('lists attachments for a session only', async () => {
    const { db } = createDatabase()
    const first = createSession(db, { title: '一' })
    const second = createSession(db, { title: '二' })
    const service = createAttachmentService(db)

    const a = await service.create(first.id, { filename: 'a.txt', dataBase64: 'YQ==' })
    const b = await service.create(first.id, { filename: 'b.txt', dataBase64: 'Yg==' })
    await service.create(second.id, { filename: 'c.txt', dataBase64: 'Yw==' })

    const rows = service.list(first.id)

    expect(rows.map((row) => row.id)).toEqual([a.id, b.id])
    expect(rows.map((row) => row.filename)).toEqual(['a.txt', 'b.txt'])
  })

  it('exposes download path with filename and content type', async () => {
    const { db } = createDatabase()
    const session = createSession(db, { title: '下载' })
    const service = createAttachmentService(db)
    const row = await service.create(session.id, {
      filename: 'report.json',
      contentType: 'application/json',
      dataBase64: 'e30=',
    })

    const download = service.downloadPath(row.id)

    expect(download.path).toBe(row.storagePath)
    expect(download.filename).toBe('report.json')
    expect(download.contentType).toBe('application/json')
    expect(() => service.downloadPath('missing-id')).toThrow('附件不存在')
  })

  it('deletes the database row and the stored file', async () => {
    const { db } = createDatabase()
    const session = createSession(db, { title: '删除' })
    const service = createAttachmentService(db)
    const row = await service.create(session.id, { filename: 'tmp.bin', dataBase64: 'AAE=' })

    expect(await service.remove(row.id)).toBe(true)
    expect(service.get(row.id)).toBeNull()
    expect(existsSync(row.storagePath as string)).toBe(false)
    expect(await service.remove(row.id)).toBe(false)
  })

  it('extracts text content for textual types only', async () => {
    const { db } = createDatabase()
    const session = createSession(db, { title: '文本' })
    const service = createAttachmentService(db)

    const text = await service.create(session.id, {
      filename: 'run.yaml',
      contentType: 'application/yaml',
      dataBase64: Buffer.from('key: value').toString('base64'),
    })
    const binary = await service.create(session.id, {
      filename: 'blob.bin',
      contentType: 'application/octet-stream',
      dataBase64: Buffer.from([0, 1, 2]).toString('base64'),
    })

    expect(text.textContent).toBe('key: value')
    expect(binary.textContent).toBeNull()
    expect(isTextualContentType('text/markdown')).toBe(true)
    expect(isTextualContentType('image/png')).toBe(false)
  })
})

describe('run service create', () => {
  it('creates a queued run for an existing session', () => {
    const { db } = createDatabase()
    const session = createSession(db, { title: '运行' })
    const service = createRunService(db)

    const run = service.create(session.id, {
      question: '磁盘占用',
      attachmentIds: ['att-1'],
      readOnly: true,
    })

    expect(run.sessionId).toBe(session.id)
    expect(run.status).toBe('queued')
    expect(run.question).toBe('磁盘占用')
    expect(run.attachmentIds).toEqual(['att-1'])
    expect(run.readOnly).toBe(true)
    expect(service.get(run.id)?.id).toBe(run.id)
  })

  it('rejects run creation when the session is missing', () => {
    const { db } = createDatabase()
    const service = createRunService(db)

    expect(() => service.create('missing-session', { question: '无会话' })).toThrow('会话不存在')
  })
})
