import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '../src'
import {
  archiveDocument,
  createDocument,
  deleteDocument,
  getDocument,
  listChunks,
  listDocuments,
  replaceChunks,
  restoreDocument,
  searchDocumentText,
} from '../src/repositories/knowledge'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

interface TestDb {
  db: OpsDatabase
  handle: DatabaseHandle
}

function createDatabase(): TestDb {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-knowledge-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return { db: handle.db, handle }
}

function chunkCount(handle: DatabaseHandle, documentId: string): number {
  const row = handle.sqlite
    .prepare('SELECT count(*) AS count FROM document_chunks WHERE document_id = ?')
    .get(documentId) as { count: number }
  return row.count
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('createDocument / getDocument', () => {
  it('creates a document with uuid, defaults and null archived_at', () => {
    const { db } = createDatabase()
    const row = createDocument(db, {
      title: '部署手册',
      content: '使用 systemctl 重启服务',
      workspaceId: null,
    })

    expect(row.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(row.title).toBe('部署手册')
    expect(row.content).toBe('使用 systemctl 重启服务')
    expect(row.workspaceId).toBeNull()
    expect(row.archivedAt).toBeNull()
    expect(row.chunkCount).toBe(0)
    expect(row.visibility).toBe('public')
    expect(row.createdAt).toBeTruthy()
    expect(getDocument(db, row.id)).toEqual(row)
  })

  it('returns null for a missing document', () => {
    const { db } = createDatabase()
    expect(getDocument(db, 'does-not-exist')).toBeNull()
  })
})

describe('listDocuments', () => {
  it('lists all documents newest first by default', () => {
    const { db } = createDatabase()
    const first = createDocument(db, { title: '一', content: 'a' })
    const second = createDocument(db, { title: '二', content: 'b' })
    const ids = listDocuments(db).map((row) => row.id)
    expect(ids).toHaveLength(2)
    expect(ids).toContain(first.id)
    expect(ids).toContain(second.id)
  })

  it('filters by workspace while including global documents by default', () => {
    const { db } = createDatabase()
    const globalDoc = createDocument(db, { title: '全局', content: 'g' })
    const wsDoc = createDocument(db, { title: '工作区', content: 'w', workspaceId: 'ws-1' })
    const otherDoc = createDocument(db, { title: '其他', content: 'o', workspaceId: 'ws-2' })

    const scoped = listDocuments(db, { workspaceId: 'ws-1' }).map((row) => row.id)
    expect(scoped).toContain(wsDoc.id)
    expect(scoped).toContain(globalDoc.id)
    expect(scoped).not.toContain(otherDoc.id)

    const strict = listDocuments(db, { workspaceId: 'ws-1', includeGlobal: false }).map(
      (row) => row.id,
    )
    expect(strict).toEqual([wsDoc.id])
  })

  it('excludes archived documents unless requested', () => {
    const { db } = createDatabase()
    const active = createDocument(db, { title: '在用', content: 'a' })
    const archived = createDocument(db, { title: '归档', content: 'b' })
    archiveDocument(db, archived.id)

    expect(listDocuments(db).map((row) => row.id)).toEqual([active.id])
    const all = listDocuments(db, { includeArchived: true }).map((row) => row.id)
    expect(all).toContain(active.id)
    expect(all).toContain(archived.id)
  })

  it('restores an archived document into the default listing', () => {
    const { db } = createDatabase()
    const row = createDocument(db, { title: '恢复', content: 'r' })
    expect(archiveDocument(db, row.id)?.archivedAt).toBeTruthy()
    expect(listDocuments(db)).toHaveLength(0)

    const restored = restoreDocument(db, row.id)
    expect(restored?.archivedAt).toBeNull()
    expect(listDocuments(db).map((item) => item.id)).toEqual([row.id])
  })

  it('returns null or false when archiving, restoring or deleting a missing document', () => {
    const { db } = createDatabase()
    expect(archiveDocument(db, 'missing')).toBeNull()
    expect(restoreDocument(db, 'missing')).toBeNull()
    expect(deleteDocument(db, 'missing')).toBe(false)
  })
})

describe('deleteDocument', () => {
  it('cascades chunk deletion', () => {
    const { db, handle } = createDatabase()
    const row = createDocument(db, { title: '待删', content: 'd' })
    replaceChunks(db, row.id, [
      { index: 0, text: '第一段' },
      { index: 1, text: '第二段' },
    ])
    expect(chunkCount(handle, row.id)).toBe(2)

    expect(deleteDocument(db, row.id)).toBe(true)
    expect(getDocument(db, row.id)).toBeNull()
    expect(listChunks(db, row.id)).toEqual([])
    expect(chunkCount(handle, row.id)).toBe(0)
  })
})

describe('replaceChunks / listChunks', () => {
  it('replaces existing chunks in a transaction and refreshes chunk_count', () => {
    const { db } = createDatabase()
    const row = createDocument(db, { title: '替换', content: 'r' })
    replaceChunks(db, row.id, [
      { index: 0, text: '旧一' },
      { index: 1, text: '旧二' },
    ])
    replaceChunks(db, row.id, [{ index: 0, text: '新一' }])

    expect(listChunks(db, row.id)).toHaveLength(1)
    expect(listChunks(db, row.id)[0]?.text).toBe('新一')
    expect(getDocument(db, row.id)?.chunkCount).toBe(1)

    replaceChunks(db, row.id, [])
    expect(listChunks(db, row.id)).toEqual([])
    expect(getDocument(db, row.id)?.chunkCount).toBe(0)
  })

  it('returns chunks ordered by chunk index regardless of insertion order', () => {
    const { db } = createDatabase()
    const row = createDocument(db, { title: '顺序', content: 's' })
    replaceChunks(db, row.id, [
      { index: 2, text: '第三段' },
      { index: 0, text: '第一段' },
      { index: 1, text: '第二段' },
    ])

    const chunks = listChunks(db, row.id)
    expect(chunks.map((chunk) => chunk.index)).toEqual([0, 1, 2])
    expect(chunks.map((chunk) => chunk.text)).toEqual(['第一段', '第二段', '第三段'])
  })

  it('stores embeddings as JSON and reads them back as arrays', () => {
    const { db, handle } = createDatabase()
    const row = createDocument(db, { title: '向量', content: 'v' })
    replaceChunks(db, row.id, [
      { index: 0, text: '带向量', embedding: [0.1, 0.2, 0.3] },
      { index: 1, text: '无向量' },
    ])

    const raw = handle.sqlite
      .prepare('SELECT embedding FROM document_chunks WHERE document_id = ? ORDER BY seq')
      .all(row.id) as Array<{ embedding: string }>
    expect(typeof raw[0]?.embedding).toBe('string')
    expect(JSON.parse(raw[0]?.embedding ?? 'null')).toEqual([0.1, 0.2, 0.3])
    expect(JSON.parse(raw[1]?.embedding ?? 'null')).toEqual([])
    expect(listChunks(db, row.id)[0]?.embedding).toEqual([0.1, 0.2, 0.3])
  })
})

describe('searchDocumentText', () => {
  it('matches title or content with a case-insensitive LIKE filter', () => {
    const { db } = createDatabase()
    const byTitle = createDocument(db, { title: 'Deploy Runbook', content: 'nothing here' })
    const byContent = createDocument(db, {
      title: '故障排查',
      content: '检查请求 TIMEOUT 的原因',
    })
    createDocument(db, { title: '无关', content: '完全无关' })

    const titleHits = searchDocumentText(db, 'deploy').map((row) => row.id)
    expect(titleHits).toEqual([byTitle.id])

    const contentHits = searchDocumentText(db, 'timeout').map((row) => row.id)
    expect(contentHits).toEqual([byContent.id])
  })

  it('returns an empty list for no match or blank query', () => {
    const { db } = createDatabase()
    createDocument(db, { title: '文档', content: '内容' })
    expect(searchDocumentText(db, 'not-present')).toEqual([])
    expect(searchDocumentText(db, '   ')).toEqual([])
    expect(searchDocumentText(db, '')).toEqual([])
  })

  it('scopes results to the workspace plus global documents', () => {
    const { db } = createDatabase()
    const globalDoc = createDocument(db, { title: 'global nginx', content: 'g' })
    const wsDoc = createDocument(db, {
      title: 'workspace nginx',
      content: 'w',
      workspaceId: 'ws-1',
    })
    const otherDoc = createDocument(db, {
      title: 'other nginx',
      content: 'o',
      workspaceId: 'ws-2',
    })

    const scoped = searchDocumentText(db, 'nginx', { workspaceId: 'ws-1' }).map((row) => row.id)
    expect(scoped).toContain(globalDoc.id)
    expect(scoped).toContain(wsDoc.id)
    expect(scoped).not.toContain(otherDoc.id)
  })
})
