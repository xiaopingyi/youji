import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  migrateRetiredFeatures,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '../src'
import {
  addNote,
  archivePage,
  createPage,
  createVersion,
  getPage,
  getVersion,
  isPageArchived,
  listWikiChunks,
  listNotes,
  listPages,
  listVersions,
  replaceWikiChunks,
  searchPages,
  updatePage,
  wikiContentHash,
} from '../src/repositories/wiki'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-wiki-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

function seedPage(db: OpsDatabase, overrides: Partial<Parameters<typeof createPage>[1]> = {}) {
  return createPage(db, {
    workspaceId: 'ws-1',
    scopeType: 'server',
    scopeId: 'srv-1',
    category: 'overview',
    title: '生产服务器概览',
    content: '# 概览\nnginx 反代 10.0.0.1',
    ...overrides,
  })
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('createPage / getPage', () => {
  it('creates a page with initial version and content hash', () => {
    const db = createDatabase()
    const page = seedPage(db, { category: 'deploy' })
    const content = '# 概览\nnginx 反代 10.0.0.1'

    expect(page.id).toBeTruthy()
    expect(page.workspaceId).toBe('ws-1')
    expect(page.scopeType).toBe('server')
    expect(page.scopeId).toBe('srv-1')
    expect(page.category).toBe('deploy')
    expect(page.currentVersion).toBe(1)
    expect(page.contentHash).toBe(wikiContentHash(content))
    expect(page.createdAt).toBeTruthy()
    expect(isPageArchived(page)).toBe(false)

    const versions = listVersions(db, page.id)
    expect(versions).toHaveLength(1)
    expect(versions[0]?.version).toBe(1)
    expect(versions[0]?.changeKind).toBe('initial')
  })

  it('persists structured content and source snapshot on versions', () => {
    const db = createDatabase()
    const page = seedPage(db, {
      category: 'identity',
      contentJson: { schema_version: 1, fact_count: 2 },
      sourceJson: { batches: ['batch-1'] },
    })
    expect(listVersions(db, page.id)[0]).toMatchObject({
      contentJson: { schema_version: 1, fact_count: 2 },
      sourceJson: { batches: ['batch-1'] },
    })

    updatePage(db, page.id, {
      content: '# 身份与访问\n更新后的内容',
      contentJson: { schema_version: 1, fact_count: 3 },
      sourceJson: { batches: ['batch-2'] },
    })
    const versions = listVersions(db, page.id)
    expect(versions[0]).toMatchObject({
      version: 2,
      contentJson: { schema_version: 1, fact_count: 3 },
      sourceJson: { batches: ['batch-2'] },
    })
  })

  it('returns null for an unknown page id', () => {
    const db = createDatabase()
    expect(getPage(db, 'missing-page')).toBeNull()
  })

  it('retires AI manual pages by archiving them and keeps authored manual pages', () => {
    const db = createDatabase()
    const sqlite = handles.at(-1)!.sqlite
    const ai = seedPage(db, {
      category: 'manual',
      title: 'srv-1 · AI 运维手册',
      contentJson: { ai: true, model: 'm' },
    })
    const guide = seedPage(db, {
      scopeType: 'guide',
      scopeId: 'daily-inspection',
      category: 'manual',
      title: '每日巡检与报告规范',
    })

    expect(migrateRetiredFeatures(sqlite)).toContain('ai_wiki_pages:1')
    expect(isPageArchived(getPage(db, ai.id)!)).toBe(true)
    expect(getPage(db, ai.id)?.contentJson).toMatchObject({ ai: true, model: 'm' })
    expect(isPageArchived(getPage(db, guide.id)!)).toBe(false)
    expect(listPages(db, { workspaceId: 'ws-1' }).map((page) => page.id)).toEqual([guide.id])
    expect(migrateRetiredFeatures(sqlite)).toEqual([])
  })

  it('applies defaults for scope and category', () => {
    const db = createDatabase()
    const page = createPage(db, { workspaceId: 'ws-1', title: '默认页面' })
    expect(page.scopeType).toBe('server')
    expect(page.category).toBe('overview')
    expect(page.scopeId).toBe('ws-1')
  })

  it('rejects an empty title', () => {
    const db = createDatabase()
    expect(() => createPage(db, { workspaceId: 'ws-1', title: '   ' })).toThrow()
  })
})

describe('listPages', () => {
  it('filters by workspace', () => {
    const db = createDatabase()
    seedPage(db, { scopeId: 'srv-1', category: 'overview' })
    seedPage(db, { scopeId: 'srv-2', category: 'overview' })
    seedPage(db, { workspaceId: 'ws-2', scopeId: 'srv-1', category: 'overview' })

    expect(listPages(db)).toHaveLength(3)
    expect(listPages(db, { workspaceId: 'ws-1' })).toHaveLength(2)
    expect(listPages(db, { workspaceId: 'ws-2' }).map((page) => page.workspaceId)).toEqual(['ws-2'])
  })

  it('hides archived pages unless includeArchived is set', () => {
    const db = createDatabase()
    const kept = seedPage(db, { scopeId: 'srv-1' })
    const archived = seedPage(db, { scopeId: 'srv-2' })

    const result = archivePage(db, archived.id)
    expect(result).not.toBeNull()
    expect(isPageArchived(result!)).toBe(true)

    const visible = listPages(db)
    expect(visible.map((page) => page.id)).toEqual([kept.id])

    const all = listPages(db, { includeArchived: true })
    expect(all).toHaveLength(2)
    expect(all.some((page) => page.id === archived.id)).toBe(true)
  })

  it('returns an empty list for an empty database', () => {
    const db = createDatabase()
    expect(listPages(db)).toEqual([])
  })
})

describe('updatePage', () => {
  it('updates title without creating a new version', () => {
    const db = createDatabase()
    const page = seedPage(db)
    const updated = updatePage(db, page.id, { title: '生产服务器概览（新）' })

    expect(updated?.title).toBe('生产服务器概览（新）')
    expect(updated?.currentVersion).toBe(1)
    expect(listVersions(db, page.id)).toHaveLength(1)
  })

  it('bumps the version when content changes', () => {
    const db = createDatabase()
    const page = seedPage(db)
    const updated = updatePage(db, page.id, { content: '新的正文内容' })

    expect(updated?.currentVersion).toBe(2)
    expect(updated?.contentHash).toBe(wikiContentHash('新的正文内容'))
    const versions = listVersions(db, page.id)
    expect(versions).toHaveLength(2)
    expect(versions[0]?.version).toBe(2)
    expect(versions[0]?.contentMd).toBe('新的正文内容')
  })

  it('returns null for an unknown page', () => {
    const db = createDatabase()
    expect(updatePage(db, 'missing-page', { title: 'x' })).toBeNull()
  })
})

describe('archivePage', () => {
  it('returns null for an unknown page', () => {
    const db = createDatabase()
    expect(archivePage(db, 'missing-page')).toBeNull()
  })

  it('keeps versions and chunks after archiving', () => {
    const db = createDatabase()
    const page = seedPage(db)
    replaceWikiChunks(db, page.id, [{ content: '分块一' }])
    archivePage(db, page.id)

    expect(listVersions(db, page.id)).toHaveLength(1)
    expect(listWikiChunks(db, page.id)).toHaveLength(1)
    expect(getPage(db, page.id)).not.toBeNull()
  })
})

describe('createVersion / listVersions / getVersion', () => {
  it('increments version numbers sequentially and syncs the page', () => {
    const db = createDatabase()
    const page = seedPage(db)

    const v2 = createVersion(db, page.id, {
      title: '生产服务器概览 v2',
      content: '正文 v2',
      author: 'alice',
    })
    const v3 = createVersion(db, page.id, { title: '生产服务器概览 v3', content: '正文 v3' })

    expect(v2?.version).toBe(2)
    expect(v3?.version).toBe(3)
    expect(v2?.contentHash).toBe(wikiContentHash('正文 v2'))
    expect(v3?.pinned).toBe(false)

    const synced = getPage(db, page.id)
    expect(synced?.currentVersion).toBe(3)
    expect(synced?.title).toBe('生产服务器概览 v3')
    expect(synced?.contentMd).toBe('正文 v3')
    expect((synced?.contentJson as Record<string, unknown>).lastAuthor).toBe('alice')
  })

  it('lists versions newest first and reads a single version', () => {
    const db = createDatabase()
    const page = seedPage(db)
    createVersion(db, page.id, { title: 't2', content: 'v2' })
    createVersion(db, page.id, { title: 't3', content: 'v3' })

    expect(listVersions(db, page.id).map((row) => row.version)).toEqual([3, 2, 1])
    expect(getVersion(db, page.id, 2)?.contentMd).toBe('v2')
    expect(getVersion(db, page.id, 99)).toBeNull()
    expect(listVersions(db, page.id, { limit: 2 }).map((row) => row.version)).toEqual([3, 2])
    expect(listVersions(db, 'missing-page')).toEqual([])
  })

  it('returns null when the page is missing', () => {
    const db = createDatabase()
    expect(createVersion(db, 'missing-page', { title: 'x', content: 'y' })).toBeNull()
    expect(getVersion(db, 'missing-page', 1)).toBeNull()
  })
})

describe('replaceWikiChunks / listWikiChunks', () => {
  it('replaces chunks with sequential seq and inherited workspace', () => {
    const db = createDatabase()
    const page = seedPage(db)

    const first = replaceWikiChunks(db, page.id, [
      { heading: '概览', content: '块一' },
      { heading: '部署', content: '块二' },
      { content: '块三' },
    ])
    expect(first).toHaveLength(3)
    expect(first.map((chunk) => chunk.seq)).toEqual([0, 1, 2])
    expect(first[0]?.heading).toBe('概览')
    expect(first[2]?.heading).toBe('')
    expect(first.every((chunk) => chunk.workspaceId === 'ws-1')).toBe(true)
    expect(first.every((chunk) => chunk.embeddingStatus === 'pending')).toBe(true)

    const second = replaceWikiChunks(db, page.id, [{ content: '唯一块', embedding: [0.1, 0.2] }])
    expect(second).toHaveLength(1)
    expect(second[0]?.seq).toBe(0)
    expect(second[0]?.content).toBe('唯一块')
    expect(second[0]?.embeddingStatus).toBe('ready')
    expect(second[0]?.embedding).toEqual([0.1, 0.2])
    expect(listWikiChunks(db, page.id)).toHaveLength(1)
  })

  it('returns empty results for a page without chunks or a missing page', () => {
    const db = createDatabase()
    const page = seedPage(db)
    expect(listWikiChunks(db, page.id)).toEqual([])
    expect(replaceWikiChunks(db, 'missing-page', [{ content: 'x' }])).toEqual([])
  })
})

describe('addNote / listNotes', () => {
  it('keeps a single note per page and overwrites it', () => {
    const db = createDatabase()
    const page = seedPage(db)

    const created = addNote(db, page.id, { content: '第一条备注' })
    expect(created?.pageId).toBe(page.id)
    expect(created?.updatedBy).toBe('local-user')

    const updated = addNote(db, page.id, { content: '更新后的备注', updatedBy: 'bob' })
    expect(updated?.id).toBe(created?.id)
    expect(updated?.contentMd).toBe('更新后的备注')
    expect(updated?.updatedBy).toBe('bob')

    const notes = listNotes(db, page.id)
    expect(notes).toHaveLength(1)
    expect(notes[0]?.contentMd).toBe('更新后的备注')
  })

  it('returns null for a missing page and empty list for no notes', () => {
    const db = createDatabase()
    const page = seedPage(db)
    expect(addNote(db, 'missing-page', { content: 'x' })).toBeNull()
    expect(listNotes(db, page.id)).toEqual([])
  })
})

describe('searchPages', () => {
  it('matches title and content with LIKE', () => {
    const db = createDatabase()
    const nginx = seedPage(db, { scopeId: 'srv-1', title: 'Nginx 反代配置', content: '监听 80' })
    const pg = seedPage(db, {
      scopeId: 'srv-2',
      category: 'database',
      title: '数据库运维',
      content: 'PostgreSQL 备份脚本',
    })

    expect(searchPages(db, 'nginx').map((page) => page.id)).toEqual([nginx.id])
    expect(searchPages(db, 'postgresql').map((page) => page.id)).toEqual([pg.id])
    expect(searchPages(db, '备份 脚本').map((page) => page.id)).toEqual([pg.id])
  })

  it('respects workspace filter and excludes archived pages', () => {
    const db = createDatabase()
    const mine = seedPage(db, { scopeId: 'srv-1', title: 'nginx 主站' })
    seedPage(db, { workspaceId: 'ws-2', scopeId: 'srv-1', title: 'nginx 备站' })
    const archived = seedPage(db, { scopeId: 'srv-3', title: 'nginx 归档站' })
    archivePage(db, archived.id)

    expect(searchPages(db, 'nginx', { workspaceId: 'ws-1' }).map((page) => page.id)).toEqual([
      mine.id,
    ])
    expect(searchPages(db, 'nginx')).toHaveLength(2)
    expect(searchPages(db, 'nginx', { includeArchived: true })).toHaveLength(3)
  })

  it('returns empty results for blank and unmatched queries', () => {
    const db = createDatabase()
    seedPage(db)
    expect(searchPages(db, '   ')).toEqual([])
    expect(searchPages(db, '不存在的词')).toEqual([])
  })
})
