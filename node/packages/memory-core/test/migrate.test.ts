import BetterSqlite3 from 'better-sqlite3'
import { describe, expect, it } from 'vitest'

import {
  MemoryCore,
  applyLegacyMigration,
  reconcileMigration,
  sha256,
  type LegacySnapshot,
  type MemoryContext,
} from '../src/index'

const ctx: MemoryContext = {
  tenantId: 'tenant-migrate',
  userId: 'user-migrate',
  agentId: 'agent-migrate',
  permissions: { read: true, write: true },
}

function snapshot(): LegacySnapshot {
  return {
    entries: [
      {
        id: 'entry-fact',
        workspace_id: 'ws-1',
        environment_alias: 'prod',
        environment_key: 'prod',
        kind: 'fact',
        title: '生产数据库版本',
        entity: '生产数据库',
        predicate: '版本',
        usage_scenario: '["查询版本时"]',
        keywords: '["postgres","生产"]',
        source: 'auto',
        status: 'active',
        current_revision_id: 'rev-2',
        created_at: '2024-01-01 00:00:00',
        updated_at: '2025-02-01 00:00:00',
        revisions: [
          {
            id: 'rev-1',
            revision_no: 1,
            content: JSON.stringify({ value: 'PostgreSQL 15', confidence: 0.6 }),
            content_hash: sha256('PostgreSQL 15'),
            origin: 'manual',
            valid_from: '2024-01-01 00:00:00',
            valid_to: '2025-01-01 00:00:00',
            sources: [
              {
                source_type: 'run',
                source_id: 'run-a',
                source_session_id: 'session-a',
                source_time: '2024-01-01 00:00:00',
                readable: 1,
              },
            ],
          },
          {
            id: 'rev-2',
            revision_no: 2,
            content: JSON.stringify({ value: 'PostgreSQL 16', confidence: 0.9 }),
            content_hash: sha256('PostgreSQL 16'),
            origin: 'auto',
            valid_from: '2025-01-01 00:00:00',
            valid_to: null,
            embedding: [0.1, 0.2, 0.3],
            embedding_model_key: 'test|embedding',
            embedding_status: 'ready',
            sources: [
              {
                source_type: 'run',
                source_id: 'run-b',
                source_session_id: 'session-b',
                source_time: '2025-01-01 00:00:00',
                readable: 1,
              },
            ],
          },
        ],
      },
      {
        id: 'entry-summary',
        workspace_id: 'ws-1',
        kind: 'task_summary',
        title: '修复 502',
        entity: 'task',
        predicate: 'run:run-77',
        keywords: '["nginx"]',
        source: 'auto',
        status: 'active',
        current_revision_id: 'rev-s1',
        created_at: '2025-03-01 00:00:00',
        updated_at: '2025-03-01 01:00:00',
        revisions: [
          {
            id: 'rev-s1',
            revision_no: 1,
            content: '检查 upstream 后重启，502 恢复。',
            origin: 'auto',
            valid_from: '2025-03-01 01:00:00',
            sources: [],
          },
        ],
      },
      {
        id: 'entry-forgotten',
        workspace_id: 'ws-1',
        kind: 'fact',
        title: '旧密码',
        entity: '旧系统',
        predicate: '密码',
        source: 'manual',
        status: 'forgotten',
        current_revision_id: 'rev-f1',
        created_at: '2023-01-01 00:00:00',
        updated_at: '2023-02-01 00:00:00',
        revisions: [
          {
            id: 'rev-f1',
            revision_no: 1,
            content: JSON.stringify({ value: 'secret-old-value', confidence: 0.8 }),
            content_hash: sha256('secret-old-value'),
            origin: 'manual',
            valid_from: '2023-01-01 00:00:00',
            sources: [],
          },
        ],
      },
    ],
    suppressions: [
      {
        workspace_id: 'ws-1',
        entry_id: 'entry-forgotten',
        source_type: null,
        source_id: null,
        reason: 'user_forgot',
      },
    ],
    jobs: [
      {
        workspace_id: 'ws-1',
        source_type: 'run',
        source_id: 'run-42',
        pipeline_version: '2',
        state: 'pending',
        attempts: 0,
        not_before: '2025-04-01 00:00:00',
        error_code: null,
      },
    ],
  }
}

function setup() {
  const sqlite = new BetterSqlite3(':memory:')
  const core = new MemoryCore(sqlite)
  return { sqlite, core }
}

function count(sqlite: BetterSqlite3.Database, table: string): number {
  const row = sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }
  return Number(row.n)
}

describe('legacy migration', () => {
  it('dry-run reports without persisting', () => {
    const { core } = setup()
    const report = applyLegacyMigration(core.sqlite, ctx, snapshot(), { dryRun: true })
    expect(report.dryRun).toBe(true)
    expect(report.entries).toMatchObject({ total: 3, longTerm: 2, shortTerm: 1, forgotten: 1 })
    expect(count(core.sqlite, 'long_term_memory')).toBe(0)
    expect(count(core.sqlite, 'short_term_memory')).toBe(0)
    expect(count(core.sqlite, 'task_run')).toBe(0)
  })

  it('migrates entries, revisions, sources, suppressions and jobs with reconciliation', () => {
    const { core } = setup()
    const report = applyLegacyMigration(core.sqlite, ctx, snapshot(), { embeddingDim: 3 })
    expect(report.errors).toEqual([])
    expect(report.revisions).toMatchObject({ legacy: 3, migrated: 3, hashMismatches: [] })
    expect(report.sources).toBe(2)
    expect(report.suppressions).toBe(1)
    expect(report.jobs).toBe(1)
    expect(report.embeddings).toMatchObject({ ready: 1, incompatible: 0, missing: 2 })
    expect(report.embeddings.dims['3']).toBe(1)
    expect(report.fts).toEqual({ longTerm: 1, shortTerm: 1 })

    expect(count(core.sqlite, 'long_term_memory')).toBe(2)
    expect(count(core.sqlite, 'short_term_memory')).toBe(1)
    expect(count(core.sqlite, 'long_term_memory_revision')).toBe(3)
    expect(count(core.sqlite, 'memory_embedding_staging')).toBe(1)
    expect(count(core.sqlite, 'task_run')).toBe(1)
    expect(count(core.sqlite, 'memory_legacy_map')).toBe(6)

    const reconciled = reconcileMigration(core.sqlite, ctx, snapshot(), report)
    expect(reconciled.ok).toBe(true)

    const hits = core.retrieve(ctx, { query: 'PostgreSQL', scopeIds: core.listScopes(ctx).map((scope) => scope.id) })
    expect(hits.hits).toHaveLength(1)
    expect(hits.hits[0]?.title).toBe('生产数据库版本')

    const summaryHits = core.retrieve(ctx, { query: 'upstream', scopeIds: core.listScopes(ctx).map((scope) => scope.id) })
    expect(summaryHits.hits.some((hit) => hit.kind === 'short_term')).toBe(true)
    const shortTermRows = core.listShortTerm(ctx)
    expect(shortTermRows[0]?.completenessState).toBe('unknown')
    const activeLong = core.listMemories(ctx, { status: 'active' })
    expect(activeLong[0]?.timeliness).toBe('CAN_FORGET')
    expect(activeLong[0]?.timelinessTime).toBe('2025-01-01 00:00:00')

    const forgotten = core.listMemories(ctx, { status: 'forgotten' })
    expect(forgotten).toHaveLength(1)
    expect(core.retrieve(ctx, { query: 'secret-old-value', scopeIds: core.listScopes(ctx).map((scope) => scope.id) }).hits).toHaveLength(0)

    const task = core.claimTask({ taskType: 'reflect' })
    expect(task?.taskId).toBe('run-42')
  })

  it('is idempotent when re-run', () => {
    const { core } = setup()
    applyLegacyMigration(core.sqlite, ctx, snapshot())
    const second = applyLegacyMigration(core.sqlite, ctx, snapshot())
    expect(second.entries.skipped).toBe(3)
    expect(count(core.sqlite, 'long_term_memory')).toBe(2)
    expect(count(core.sqlite, 'short_term_memory')).toBe(1)
    expect(count(core.sqlite, 'task_run')).toBe(1)
    expect(count(core.sqlite, 'memory_suppression')).toBe(2)
  })

  it('flags incompatible embedding dimensions for re-embedding', () => {
    const { core } = setup()
    const report = applyLegacyMigration(core.sqlite, ctx, snapshot(), { embeddingDim: 512 })
    expect(report.embeddings.incompatible).toBe(1)
    expect(report.entries).toMatchObject({ longTerm: 2 })
    expect(core.listReviews(ctx, { kind: 'no_embedding' })).toHaveLength(1)
    expect(core.coverage(ctx).longTerm.vectors).toBe(0)
  })
})


describe('legacy dedupe', () => {
  it('merges identical titles/content and records the merge', () => {
    const { core } = setup()
    const base = snapshot()
    base.entries.push({
      id: 'entry-dup',
      workspace_id: 'ws-1',
      environment_alias: 'prod',
      environment_key: 'prod',
      kind: 'fact',
      title: '生产数据库版本',
      entity: '生产库别名',
      predicate: '版本号',
      source: 'auto',
      status: 'active',
      current_revision_id: 'rev-d1',
      created_at: '2025-01-01 00:00:00',
      updated_at: '2025-02-01 00:00:00',
      revisions: [
        {
          id: 'rev-d1',
          revision_no: 1,
          content: JSON.stringify({ value: 'PostgreSQL 16', confidence: 0.9 }),
          content_hash: sha256('PostgreSQL 16'),
          origin: 'auto',
          valid_from: '2025-01-01 00:00:00',
          sources: [],
        },
      ],
    })
    const report = applyLegacyMigration(core.sqlite, ctx, base)
    expect(report.dedupe.merged).toBe(1)
    const active = core.listMemories(ctx, { status: 'active' })
    expect(active).toHaveLength(1)
    const forgotten = core.listMemories(ctx, { status: 'forgotten' })
    expect(forgotten).toHaveLength(2)
    expect(forgotten.map((item) => item.legacyId)).toContain('entry-forgotten')
    expect(active[0]?.legacyId).toMatch(/entry-(fact|dup)/)
  })
})
