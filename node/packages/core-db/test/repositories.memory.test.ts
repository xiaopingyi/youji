import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  memoryEntries,
  memoryRevisions,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '../src'
import { createWorkspace, getWorkspace } from '../src/repositories/workspaces'
import {
  addMemorySource,
  confirmMemoryEntry,
  createMemoryEntry,
  decodeMemoryRevisionContent,
  detectMemoryConflict,
  FORGET_REASON,
  forgetMemoryEntry,
  getMemoryEntry,
  listMemoryEntries,
  listMemoryRevisions,
  listMemorySources,
  listSuppressions,
  markMemoriesUsed,
  MemoryValidationError,
  reviseMemoryEntry,
  searchMemoryEntries,
  updateMemoryMetadata,
  suppressMemory,
  type CreateMemoryEntryInput,
} from '../src/repositories/memory'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

const WS = 'ws-1'
const OTHER_WS = 'ws-2'

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-memory-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

let entitySeq = 0

function newEntry(db: OpsDatabase, overrides: Partial<CreateMemoryEntryInput> = {}) {
  return createMemoryEntry(db, {
    workspaceId: WS,
    entity: `host-${++entitySeq}`,
    predicate: 'fact',
    value: 'value',
    confidence: 0.8,
    ...overrides,
  })
}

function revisionRowsFor(db: OpsDatabase, entryId: string) {
  return db.select().from(memoryRevisions).where(eq(memoryRevisions.entryId, entryId)).all()
}

describe('createMemoryEntry', () => {
  it('creates an entry with its first active revision', () => {
    const db = createDatabase()
    const created = newEntry(db, {
      entity: 'web-01',
      predicate: 'ssh_port',
      value: '22',
      confidence: 0.9,
    })

    expect(created.id).toBeTruthy()
    expect(created.status).toBe('active')
    expect(created.kind).toBe('fact')
    expect(created.currentRevisionId).toBeTruthy()
    expect(created.value).toBe('22')
    expect(created.confidence).toBe(0.9)
    expect(created.revisionNo).toBe(1)

    const revisions = listMemoryRevisions(db, created.id)
    expect(revisions).toHaveLength(1)
    expect(revisions[0]?.revisionNo).toBe(1)
    expect(revisions[0]?.validTo).toBeNull()
    expect(revisions[0]?.origin).toBe('manual')
    expect(decodeMemoryRevisionContent(revisions[0]?.content)).toEqual({
      value: '22',
      confidence: 0.9,
    })
    expect(revisions[0]?.contentHash).toHaveLength(64)
  })

  it('records a manual source for the creating session', () => {
    const db = createDatabase()
    const created = newEntry(db, { sourceSessionId: 'sess-1' })
    const sources = listMemorySources(db, created.currentRevisionId as string)

    expect(sources).toHaveLength(1)
    expect(sources[0]).toMatchObject({
      sourceType: 'manual',
      sourceSessionId: 'sess-1',
      readable: true,
    })
  })

  it('normalizes identity and rejects a duplicate identity', () => {
    const db = createDatabase()
    const created = newEntry(db, { entity: '  Web-01 ', predicate: ' SSH_Port ' })
    expect(created.entity).toBe('web-01')
    expect(created.predicate).toBe('ssh_port')

    expect(() => newEntry(db, { entity: 'WEB-01', predicate: 'ssh_port' })).toThrow(
      MemoryValidationError,
    )
  })

  it('rejects blank values, blank identity and out-of-range confidence', () => {
    const db = createDatabase()
    expect(() => newEntry(db, { value: '   ' })).toThrow(/记忆内容不能为空/)
    expect(() => newEntry(db, { entity: '  ' })).toThrow(/entity 不能为空/)
    expect(() => newEntry(db, { predicate: '' })).toThrow(/predicate 不能为空/)
    expect(() => newEntry(db, { confidence: 1.5 })).toThrow(/0 到 1/)
    expect(() => newEntry(db, { workspaceId: ' ' })).toThrow(/workspaceId 不能为空/)
  })

  it('bumps the workspace retrieval revision on writes', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '空间' })
    const created = newEntry(db, { workspaceId: workspace.id })
    expect(getWorkspace(db, workspace.id)?.retrievalRevision).toBe(1)
    reviseMemoryEntry(db, created.id, 'next')
    forgetMemoryEntry(db, created.id)
    expect(getWorkspace(db, workspace.id)?.retrievalRevision).toBe(3)
  })
})

describe('getMemoryEntry', () => {
  it('reads an entry by id', () => {
    const db = createDatabase()
    const created = newEntry(db, { entity: 'db-01', value: '15.4' })
    expect(getMemoryEntry(db, created.id)).toMatchObject({
      id: created.id,
      entity: 'db-01',
      value: '15.4',
    })
  })

  it('returns null for a missing entry or a foreign workspace', () => {
    const db = createDatabase()
    const created = newEntry(db)
    expect(getMemoryEntry(db, 'missing')).toBeNull()
    expect(getMemoryEntry(db, created.id, { workspaceId: OTHER_WS })).toBeNull()
    expect(getMemoryEntry(db, created.id, { workspaceId: WS })?.id).toBe(created.id)
  })
})

describe('listMemoryEntries', () => {
  it('filters entries by workspace', () => {
    const db = createDatabase()
    const mine = newEntry(db, { workspaceId: WS, entity: 'a' })
    const second = newEntry(db, { workspaceId: WS, entity: 'b' })
    const foreign = newEntry(db, { workspaceId: OTHER_WS, entity: 'c' })

    const ids = listMemoryEntries(db, { workspaceId: WS }).map((row) => row.id)
    expect(new Set(ids)).toEqual(new Set([mine.id, second.id]))
    expect(listMemoryEntries(db, { workspaceId: OTHER_WS }).map((row) => row.id)).toEqual([
      foreign.id,
    ])
  })

  it('hides forgotten entries unless includeArchived is set', () => {
    const db = createDatabase()
    const keep = newEntry(db, { entity: 'keep' })
    const gone = newEntry(db, { entity: 'gone' })
    forgetMemoryEntry(db, gone.id)

    expect(listMemoryEntries(db, { workspaceId: WS }).map((row) => row.id)).toEqual([keep.id])
    const all = listMemoryEntries(db, { workspaceId: WS, includeArchived: true })
    expect(new Set(all.map((row) => row.id))).toEqual(new Set([keep.id, gone.id]))
  })
})

describe('reviseMemoryEntry', () => {
  it('appends a revision, closes the previous one and moves the pointer', () => {
    const db = createDatabase()
    const created = newEntry(db, { entity: 'web-02', value: '22', confidence: 0.9 })
    const revised = reviseMemoryEntry(db, created.id, ' 2222 ', 'sess-2')

    expect(revised).not.toBeNull()
    expect(revised?.value).toBe('2222')
    expect(revised?.confidence).toBe(0.9)
    expect(revised?.revisionNo).toBe(2)
    expect(revised?.currentRevisionId).not.toBe(created.currentRevisionId)

    const revisions = listMemoryRevisions(db, created.id)
    expect(revisions.map((row) => row.revisionNo)).toEqual([2, 1])
    expect(revisions[0]?.validTo).toBeNull()
    expect(revisions[1]?.validTo).toBeTruthy()

    const sources = listMemorySources(db, revised?.currentRevisionId as string)
    expect(sources[0]?.sourceSessionId).toBe('sess-2')
  })

  it('increments revision numbers monotonically', () => {
    const db = createDatabase()
    const created = newEntry(db, { entity: 'web-03' })

    const second = reviseMemoryEntry(db, created.id, 'v2')
    const third = reviseMemoryEntry(db, created.id, 'v3')
    const fourth = reviseMemoryEntry(db, created.id, 'v4')

    expect(second?.revisionNo).toBe(2)
    expect(third?.revisionNo).toBe(3)
    expect(fourth?.revisionNo).toBe(4)
    expect(listMemoryRevisions(db, created.id).map((row) => row.revisionNo)).toEqual([4, 3, 2, 1])
    expect(revisedCount(db, created.id)).toBe(4)
  })

  it('returns null for a missing entry and rejects blank values', () => {
    const db = createDatabase()
    const created = newEntry(db)
    expect(reviseMemoryEntry(db, 'missing', 'x')).toBeNull()
    expect(() => reviseMemoryEntry(db, created.id, '   ')).toThrow(/记忆内容不能为空/)
  })
})

function revisedCount(db: OpsDatabase, entryId: string): number {
  return revisionRowsFor(db, entryId).length
}

describe('confirmMemoryEntry', () => {
  it('restores an entry to active and clears entry-level suppression', () => {
    const db = createDatabase()
    const created = newEntry(db, { entity: 'web-04' })
    db.update(memoryEntries)
      .set({ status: 'conflict' })
      .where(eq(memoryEntries.id, created.id))
      .run()
    suppressMemory(db, { workspaceId: WS, entryId: created.id, reason: 'auto_conflict' })

    const confirmed = confirmMemoryEntry(db, created.id)
    expect(confirmed?.status).toBe('active')
    expect(confirmed?.value).toBe(created.value)
    expect(listSuppressions(db, { workspaceId: WS, entryId: created.id })).toHaveLength(0)
  })

  it('returns null for missing entries, foreign workspaces or foreign revisions', () => {
    const db = createDatabase()
    const created = newEntry(db)
    const other = newEntry(db)

    expect(confirmMemoryEntry(db, 'missing')).toBeNull()
    expect(confirmMemoryEntry(db, created.id, { workspaceId: OTHER_WS })).toBeNull()
    expect(
      confirmMemoryEntry(db, created.id, { revisionId: other.currentRevisionId as string }),
    ).toBeNull()
  })
})

describe('forgetMemoryEntry', () => {
  it('marks forgotten, closes the revision and suppresses entry plus evidence', () => {
    const db = createDatabase()
    const created = newEntry(db, { entity: 'web-05', sourceSessionId: 'sess-5' })

    const forgotten = forgetMemoryEntry(db, created.id)
    expect(forgotten?.status).toBe('forgotten')

    const revisions = listMemoryRevisions(db, created.id)
    expect(revisions.every((row) => row.validTo !== null)).toBe(true)

    const suppressions = listSuppressions(db, { workspaceId: WS })
    expect(
      suppressions.some((row) => row.entryId === created.id && row.reason === FORGET_REASON),
    ).toBe(true)
    expect(
      suppressions.some((row) => row.sourceType === 'manual' && row.reason === FORGET_REASON),
    ).toBe(true)
  })

  it('returns null for missing entries or a foreign workspace', () => {
    const db = createDatabase()
    const created = newEntry(db)
    expect(forgetMemoryEntry(db, 'missing')).toBeNull()
    expect(forgetMemoryEntry(db, created.id, { workspaceId: OTHER_WS })).toBeNull()
  })
})

describe('memory sources', () => {
  it('adds sources idempotently and upgrades readability', () => {
    const db = createDatabase()
    const created = newEntry(db, { entity: 'web-06' })
    const revisionId = created.currentRevisionId as string

    const first = addMemorySource(db, revisionId, {
      sourceType: 'run',
      sourceId: 'run-1',
      sourceSessionId: 'sess-9',
      readable: false,
    })
    expect(first).not.toBeNull()

    const second = addMemorySource(db, revisionId, {
      sourceType: 'run',
      sourceId: 'run-1',
      readable: true,
    })
    expect(second?.id).toBe(first?.id)
    expect(second?.readable).toBe(true)

    const third = addMemorySource(db, revisionId, {
      sourceType: 'wiki',
      sourceId: 'page-1',
      readable: true,
    })
    expect(third).not.toBeNull()

    const sources = listMemorySources(db, revisionId)
    expect(sources).toHaveLength(2)
    expect(sources.map((row) => row.sourceId)).toEqual(['run-1', 'page-1'])
  })

  it('returns null for a missing revision and rejects blank identity', () => {
    const db = createDatabase()
    const created = newEntry(db)
    expect(addMemorySource(db, 'missing', { sourceType: 'run', sourceId: 'x' })).toBeNull()
    expect(() =>
      addMemorySource(db, created.currentRevisionId as string, {
        sourceType: 'run',
        sourceId: ' ',
      }),
    ).toThrow(MemoryValidationError)
  })
})

describe('memory suppressions', () => {
  it('suppresses entries and sources, filtered by workspace', () => {
    const db = createDatabase()
    const created = newEntry(db, { entity: 'web-07' })

    const entrySuppression = suppressMemory(db, {
      workspaceId: WS,
      entryId: created.id,
      reason: 'manual',
    })
    const sourceSuppression = suppressMemory(db, {
      workspaceId: WS,
      sourceType: 'run',
      sourceId: 'run-3',
      reason: 'noise',
    })
    suppressMemory(db, { workspaceId: OTHER_WS, entryId: created.id, reason: 'other' })

    expect(listSuppressions(db, { workspaceId: WS }).map((row) => row.id)).toEqual([
      entrySuppression.id,
      sourceSuppression.id,
    ])
    expect(listSuppressions(db, { workspaceId: WS, entryId: created.id })).toHaveLength(1)
    expect(listSuppressions(db, { workspaceId: OTHER_WS })).toHaveLength(1)
  })

  it('is idempotent for identical suppressions', () => {
    const db = createDatabase()
    const created = newEntry(db)
    const first = suppressMemory(db, { workspaceId: WS, entryId: created.id, reason: 'r' })
    const again = suppressMemory(db, { workspaceId: WS, entryId: created.id, reason: 'r' })
    expect(again.id).toBe(first.id)
    expect(listSuppressions(db, { workspaceId: WS })).toHaveLength(1)
  })

  it('rejects suppressions without a target', () => {
    const db = createDatabase()
    expect(() => suppressMemory(db, { workspaceId: WS })).toThrow(MemoryValidationError)
    expect(() => suppressMemory(db, { workspaceId: WS, sourceType: 'run' })).toThrow(
      MemoryValidationError,
    )
  })
})

describe('detectMemoryConflict', () => {
  it('hints a conflict when the same fact has a different value', () => {
    const db = createDatabase()
    const created = newEntry(db, {
      entity: 'web-08',
      predicate: 'ssh_port',
      value: '22',
    })

    const hint = detectMemoryConflict(db, {
      workspaceId: WS,
      entity: 'web-08',
      predicate: 'ssh_port',
      value: '2222',
    })
    expect(hint.hasConflict).toBe(true)
    expect(hint.entryId).toBe(created.id)
    expect(hint.existingValue).toBe('22')
    expect(hint.existingStatus).toBe('active')
    expect(hint.message).toContain('22')
  })

  it('reports no conflict for equal values, other workspaces or forgotten entries', () => {
    const db = createDatabase()
    const created = newEntry(db, { entity: 'web-09', value: '22' })
    const identity = { entity: 'web-09', predicate: 'fact' }

    expect(
      detectMemoryConflict(db, { workspaceId: WS, ...identity, value: '22' }).hasConflict,
    ).toBe(false)
    expect(
      detectMemoryConflict(db, { workspaceId: OTHER_WS, ...identity, value: '99' }).hasConflict,
    ).toBe(false)

    forgetMemoryEntry(db, created.id)
    expect(
      detectMemoryConflict(db, { workspaceId: WS, ...identity, value: '99' }).hasConflict,
    ).toBe(false)
  })
})


describe('memory recall metadata', () => {
  it('stores title/scenario/keywords/source and searches by keyword', () => {
    const db = createDatabase()
    const entry = newEntry(db, {
      workspaceId: WS,
      entity: 'NAS',
      predicate: 'FlareSolverr 配置',
      value: 'MDC 的 metadata.flaresolverr 填 http://192.168.1.226:8191',
      title: 'MDC 刮削 FlareSolverr 地址',
      usageScenario: ['MDC 刮削 403 时'],
      keywords: ['mdc', 'flaresolverr', '8191'],
      source: 'auto',
    })

    expect(entry.title).toBe('MDC 刮削 FlareSolverr 地址')
    expect(entry.usageScenarios).toEqual(['MDC 刮削 403 时'])
    expect(entry.keywordList).toEqual(['mdc', 'flaresolverr', '8191'])

    const hits = searchMemoryEntries(db, { workspaceId: WS, query: 'mdc 刮削 flaresolverr 在哪配' })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]?.id).toBe(entry.id)
    expect(hits[0]?.keywordScore).toBeGreaterThan(0)

    markMemoriesUsed(db, [entry.id], '2026-02-01 00:00:00')
    expect(getMemoryEntry(db, entry.id)?.lastUsedAt).toBe('2026-02-01 00:00:00')
  })

  it('includes global memories and filters by kind/environment/query', () => {
    const db = createDatabase()
    const scoped = newEntry(db, {
      workspaceId: WS,
      entity: 'scoped',
      predicate: 'kind',
      value: '工作区记忆',
      kind: 'pitfall',
      environmentAlias: 'nas',
      title: 'NAS 的坑',
      keywords: ['nas'],
    })
    const global = newEntry(db, {
      workspaceId: 'global',
      entity: 'user',
      predicate: 'preference',
      value: '全局偏好：先只读排查',
      kind: 'preference',
      title: '只读排查偏好',
      keywords: ['只读'],
    })

    const all = listMemoryEntries(db, { workspaceId: WS, includeGlobal: true })
    expect(all.map((item) => item.id)).toEqual(expect.arrayContaining([scoped.id, global.id]))

    const pitfalls = listMemoryEntries(db, {
      workspaceId: WS,
      includeGlobal: true,
      kind: 'pitfall',
    })
    expect(pitfalls.map((item) => item.id)).toEqual([scoped.id])

    const searched = listMemoryEntries(db, {
      workspaceId: WS,
      includeGlobal: true,
      query: '只读排查',
    })
    expect(searched.map((item) => item.id)).toEqual([global.id])

    const updated = updateMemoryMetadata(db, scoped.id, {
      title: '新的标题',
      keywords: ['mdc', '刮削'],
    })
    expect(updated?.title).toBe('新的标题')
    expect(updated?.keywordList).toEqual(['mdc', '刮削'])
  })
})
