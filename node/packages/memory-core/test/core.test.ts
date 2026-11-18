import BetterSqlite3 from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  MEMORY_SCHEMA_SQL,
  MemoryCore,
  applyMemorySchema,
  getCategoryProfile,
  listCategoryProfiles,
  trigramQueryTokens,
  type MemoryContext,
} from '../src/index'

const ctx: MemoryContext = {
  tenantId: 'tenant-1',
  userId: 'user-1',
  agentId: 'agent-1',
  permissions: { read: true, write: true },
}

function setup() {
  const core = new MemoryCore(new BetterSqlite3(':memory:'))
  const scope = core.ensureScope(ctx, { scopeKey: 'workspace:prod' })
  return { core, scope }
}

describe('memory core schema', () => {
  it('is idempotent and matches the published schema tables', () => {
    const sqlite = new BetterSqlite3(':memory:')
    applyMemorySchema(sqlite)
    applyMemorySchema(sqlite)
    const migrations = sqlite
      .prepare('SELECT version FROM memory_schema_migrations ORDER BY version')
      .all() as Array<{ version: number }>
    expect(migrations.map((row) => row.version)).toEqual([1, 2])

    const docsSql = readFileSync(resolve(process.cwd(), '../docs/memory-schema-v1.sql'), 'utf8')
    const tables = (sql: string) =>
      [...sql.matchAll(/CREATE (?:VIRTUAL )?TABLE IF NOT EXISTS (\w+)/g)].map((match) => match[1]).sort()
    expect(tables(MEMORY_SCHEMA_SQL)).toEqual(tables(docsSql))
    const shortColumns = (
      sqlite.prepare('PRAGMA table_info(short_term_memory)').all() as Array<{ name: string }>
    ).map((row) => row.name)
    expect(shortColumns).toContain('completeness_state')
    const longColumns = (
      sqlite.prepare('PRAGMA table_info(long_term_memory)').all() as Array<{ name: string }>
    ).map((row) => row.name)
    expect(longColumns).toContain('timeliness')
  })

  it('migrates v1 rows to completeness_state and timeliness', () => {
    const sqlite = new BetterSqlite3(':memory:')
    applyMemorySchema(sqlite)
    sqlite.exec('DELETE FROM memory_schema_migrations WHERE version = 2')
    sqlite.exec('ALTER TABLE short_term_memory DROP COLUMN completeness_state')
    sqlite.exec('ALTER TABLE long_term_memory DROP COLUMN timeliness')
    sqlite
      .prepare("UPDATE memory_category_profile SET auto_extract = 1 WHERE code IN ('behavior','decision')")
      .run()
    const now = '2026-01-01 00:00:00'
    sqlite
      .prepare(
        `INSERT INTO short_term_memory
          (id, tenant_id, agent_id, scope_id, owner_user_id, title, digest, summary_json,
           completeness, created_at, updated_at)
         VALUES ('st-old', 't', 'a', 's', 'u', '旧任务', '摘要', '{}', 0.5, ?, ?)`,
      )
      .run(now, now)
    sqlite
      .prepare(
        `INSERT INTO long_term_memory
          (id, tenant_id, agent_id, scope_id, owner_user_id, title, created_at, updated_at)
         VALUES ('lt-old', 't', 'a', 's', 'u', '旧事实', ?, ?)`,
      )
      .run(now, now)
    applyMemorySchema(sqlite)
    const short = sqlite
      .prepare('SELECT completeness_state FROM short_term_memory WHERE id = ?')
      .get('st-old') as { completeness_state: string }
    expect(short.completeness_state).toBe('partial')
    const long = sqlite
      .prepare('SELECT timeliness FROM long_term_memory WHERE id = ?')
      .get('lt-old') as { timeliness: string }
    expect(long.timeliness).toBe('CAN_FORGET')
    const autoRows = sqlite
      .prepare(
        "SELECT code, auto_extract FROM memory_category_profile WHERE code IN ('behavior','decision','goal') ORDER BY code",
      )
      .all() as Array<{ code: string; auto_extract: number }>
    expect(autoRows.find((row) => row.code === 'behavior')?.auto_extract).toBe(0)
    expect(autoRows.find((row) => row.code === 'decision')?.auto_extract).toBe(0)
    expect(autoRows.find((row) => row.code === 'goal')?.auto_extract).toBe(1)
  })

  it('ships 29 unique categories and only enables auto extract on a subset', () => {
    const sqlite = new BetterSqlite3(':memory:')
    applyMemorySchema(sqlite)
    const categories = listCategoryProfiles(sqlite)
    expect(categories).toHaveLength(29)
    const auto = categories.filter((category) => category.autoExtract)
    expect(auto).toHaveLength(10)
    expect(auto.every((category) => category.groupCode === 'fact')).toBe(true)
    expect(getCategoryProfile(sqlite, 'goal')?.autoExtract).toBe(true)
    expect(getCategoryProfile(sqlite, 'relationship')?.autoExtract).toBe(true)
    expect(getCategoryProfile(sqlite, 'behavior')?.autoExtract).toBe(false)
    expect(getCategoryProfile(sqlite, 'quality')?.autoExtract).toBe(false)
    expect(getCategoryProfile(sqlite, 'diagnosis')?.autoExtract).toBe(false)
    expect(getCategoryProfile(sqlite, 'decision')?.autoExtract).toBe(false)
    expect(getCategoryProfile(sqlite, 'style')?.autoExtract).toBe(false)
    expect(getCategoryProfile(sqlite, 'environment_config')?.autoExtract).toBe(true)
  })

  it('builds trigram tokens for Chinese, terms and paths', () => {
    const tokens = trigramQueryTokens('生产数据库 waiting_approval /etc/nginx/nginx.conf')
    expect(tokens).toContain('生产数')
    expect(tokens).toContain('waiting_approval')
    expect(tokens).toContain('nginx')
  })
})

describe('long-term memory', () => {
  it('writes, retrieves Chinese phrases and keeps FTS/vector coverage', () => {
    const { core, scope } = setup()
    core.remember(ctx, {
      scopeId: scope.id,
      title: '生产数据库版本',
      content: '生产数据库是 PostgreSQL 16，端口 5432，路径 /etc/nginx/nginx.conf',
      category: 'environment_config',
      entity: '生产数据库',
      predicate: '版本',
      sourceLevel: 'user_confirmed',
      keywords: ['postgres', '生产'],
      embedding: [0.1, 0.2, 0.3],
      embeddingModel: 'test-model',
    })
    const result = core.retrieve(ctx, { query: '生产数据库', scopeIds: [scope.id] })
    expect(result.hits.length).toBe(1)
    expect(result.hits[0]?.kind).toBe('long_term')
    expect(result.hits[0]?.needsVerification).toBe(false)

    const term = core.retrieve(ctx, { query: 'waiting_approval', scopeIds: [scope.id] })
    expect(term.hits).toHaveLength(0)

    const path = core.retrieve(ctx, { query: 'nginx.conf', scopeIds: [scope.id] })
    expect(path.hits.length).toBe(1)
    expect(path.hits[0]?.citation).toMatch(/^memory:\/\/long_term\//)

    const coverage = core.coverage(ctx)
    expect(coverage.longTerm).toMatchObject({ total: 1, fts: 1, vectors: 1 })
    expect(coverage.dimensions['3']).toBe(1)
  })

  it('flags expired memory for verification but keeps it retrievable', () => {
    const { core, scope } = setup()
    core.remember(ctx, {
      scopeId: scope.id,
      title: '旧环境',
      content: '旧生产环境使用 CentOS 7',
      category: 'environment_config',
      entity: '旧生产环境',
      predicate: '系统',
      timelinessTime: '2024-01-01 00:00:00',
      sourceLevel: 'user_confirmed',
    })
    const result = core.retrieve(ctx, { query: 'CentOS', scopeIds: [scope.id] })
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0]?.needsVerification).toBe(true)
  })

  it('turns conflicting writes into conflict instead of overwriting', () => {
    const { core, scope } = setup()
    const first = core.remember(ctx, {
      scopeId: scope.id,
      title: '生产数据库版本',
      content: 'PostgreSQL 15',
      category: 'environment_config',
      entity: '生产数据库',
      predicate: '版本',
      sourceLevel: 'user_confirmed',
    })
    const second = core.remember(ctx, {
      scopeId: scope.id,
      title: '生产数据库版本',
      content: 'PostgreSQL 16',
      category: 'environment_config',
      entity: '生产数据库',
      predicate: '版本',
      sourceLevel: 'assistant_inferred',
      replacesPrevious: false,
    })
    expect(second.status).toBe('conflict')
    expect(second.content).toBe('PostgreSQL 15')
    expect(core.listReviews(ctx).some((item) => item.kind === 'conflict')).toBe(false)

    const confirmed = core.confirm(ctx, first.id, second.revisions[0]?.id)
    expect(confirmed?.status).toBe('active')
    expect(confirmed?.content).toBe('PostgreSQL 16')
    expect(core.getMemory(ctx, first.id)?.revisions).toHaveLength(2)
  })

  it('forgets memory and removes it from FTS and vectors', () => {
    const { core, scope } = setup()
    const view = core.remember(ctx, {
      scopeId: scope.id,
      title: '临时凭据位置',
      content: '凭据放在 vault 的 ops/prod 路径',
      category: 'resource',
      embedding: [1, 0, 0],
    })
    core.forget(ctx, view.id, 'test')
    expect(core.retrieve(ctx, { query: '凭据', scopeIds: [scope.id] }).hits).toHaveLength(0)
    expect(core.coverage(ctx).longTerm).toMatchObject({ total: 0, fts: 0, vectors: 0 })
    expect(core.getMemory(ctx, view.id)?.status).toBe('forgotten')
  })

  it('dedupes identical content and records evidence', () => {
    const { core, scope } = setup()
    const input = {
      scopeId: scope.id,
      title: '部署目录',
      content: '发布目录是 /opt/app',
      category: 'engineering_config',
      entity: '发布目录',
      predicate: '路径',
    }
    const first = core.remember(ctx, {
      ...input,
      evidence: [{ sourceType: 'run', sourceId: 'run-1' }],
    })
    const second = core.remember(ctx, {
      ...input,
      evidence: [{ sourceType: 'run', sourceId: 'run-2' }],
    })
    expect(second.id).toBe(first.id)
    expect(second.revisions).toHaveLength(1)
    expect(second.evidence.map((item) => item.sourceId).sort()).toEqual(['run-1', 'run-2'])
  })
})

describe('short-term memory and reflection', () => {
  it('reflects task summary into short-term only and promotes verified facts', () => {
    const { core, scope } = setup()
    const result = core.reflect(ctx, {
      scopeId: scope.id,
      sessionRef: 'session-1',
      runRef: 'run-1',
      summary: {
        title: '修复 nginx 502',
        digest: '重启 upstream 后恢复',
        summary: {
          task: '修复 502',
          process: '检查 upstream 与日志',
          result: '重启 upstream 后恢复',
        },
        keywords: ['nginx', '502'],
      },
      facts: [
        {
          category: 'environment_config',
          entity: '生产网关',
          predicate: '上游端口',
          content: '生产网关上游端口是 8080',
          sourceLevel: 'tool_verified',
          evidenceKind: 'tool',
          verified: true,
        },
        {
          category: 'environment_config',
          entity: '未验证主机',
          predicate: '端口',
          content: '某主机端口 9999',
          sourceLevel: 'tool_verified',
          evidenceKind: 'tool',
          verified: false,
        },
        {
          category: 'style',
          entity: '命名',
          predicate: '风格',
          content: '变量用驼峰',
          sourceLevel: 'assistant_inferred',
        },
      ],
    })
    expect(result.shortTermId).toBeTruthy()
    expect(result.longTermIds).toHaveLength(1)
    expect(result.skipped).toBe(2)

    const shortTerm = core.listShortTerm(ctx, { scopeId: scope.id })
    expect(shortTerm).toHaveLength(1)
    expect(shortTerm[0]?.runRef).toBe('run-1')
    expect(shortTerm[0]?.completenessState).toBe('partial')

    const longTerm = core.listMemories(ctx, { scopeIds: [scope.id], status: 'all' })
    expect(longTerm).toHaveLength(1)
    expect(longTerm[0]?.category).toBe('environment_config')

    const recalled = core.retrieve(ctx, { query: 'nginx', scopeIds: [scope.id] })
    expect(recalled.hits.some((hit) => hit.kind === 'short_term')).toBe(true)

    core.reflect(ctx, {
      scopeId: scope.id,
      sessionRef: 'session-1',
      runRef: 'run-1',
      summary: {
        title: '修复 nginx 502',
        digest: '重启 upstream 后恢复',
        summary: { task: '修复 502', result: '重启 upstream 后恢复' },
      },
      facts: [],
    })
    expect(core.listShortTerm(ctx, { scopeId: scope.id })).toHaveLength(1)
  })

  it('evaluates memory and queues low quality reviews', () => {
    const { core, scope } = setup()
    const view = core.remember(ctx, {
      scopeId: scope.id,
      title: '可疑结论',
      content: '数据库可以在不备份的情况下直接升级',
      category: 'domain_knowledge',
    })
    const evaluation = core.evaluate(ctx, {
      memoryId: view.id,
      relevance: 1,
      adherence: 1,
      quality: 1,
      reason: '与事实不符',
    })
    expect(evaluation.qualityScore).toBeLessThan(view.qualityScore)
    expect(core.listReviews(ctx, { kind: 'low_quality' })).toHaveLength(1)
  })
})

describe('timeliness semantics', () => {
  it('stores expiry, supports tiers and resets on content change', () => {
    const { core, scope } = setup()
    const shortLived = core.remember(ctx, {
      scopeId: scope.id,
      title: '短时效',
      content: '端口临时变更',
      category: 'environment_config',
      timeliness: 'SHORT',
    })
    expect(shortLived.timeliness).toBe('SHORT')
    expect(shortLived.timelinessTime).toBeTruthy()
    expect(shortLived.needsVerification).toBe(false)

    const revised = core.revise(ctx, shortLived.id, { content: '端口再次变更' })
    expect(revised?.timeliness).toBe('SHORT')
    expect(revised?.timelinessTime).toBeTruthy()
    expect(revised?.needsVerification).toBe(false)

    const expired = core.remember(ctx, {
      scopeId: scope.id,
      title: '过期事实',
      content: '旧端口 8080',
      category: 'environment_config',
      timelinessTime: '2024-01-01 00:00:00',
    })
    expect(expired.needsVerification).toBe(true)

    const forever = core.remember(ctx, {
      scopeId: scope.id,
      title: '永久事实',
      content: '组织名称不变',
      category: 'domain_knowledge',
      timeliness: 'FOREVER',
    })
    expect(forever.timeliness).toBe('FOREVER')
    expect(forever.timelinessTime).toBeNull()
    expect(forever.needsVerification).toBe(false)

    const foreverWithTime = core.remember(ctx, {
      scopeId: scope.id,
      title: '永久事实二',
      content: '这条显式给了时间也不应过期',
      category: 'domain_knowledge',
      timeliness: 'FOREVER',
      timelinessTime: '2030-01-01 00:00:00',
    })
    expect(foreverWithTime.timelinessTime).toBeNull()
  })
})

describe('auto extraction policy', () => {
  it('only auto-promotes fact categories, not specification or experience', () => {
    const { core, scope } = setup()
    const result = core.reflect(ctx, {
      scopeId: scope.id,
      runRef: 'run-policy',
      summary: null,
      facts: [
        {
          category: 'decision',
          entity: '架构决策',
          predicate: '结论',
          content: '选择 PostgreSQL 16',
          sourceLevel: 'assistant_inferred',
        },
        {
          category: 'behavior',
          entity: '行为',
          predicate: '约束',
          content: '写操作前先说明影响',
          sourceLevel: 'assistant_inferred',
        },
        {
          category: 'goal',
          entity: '项目目标',
          predicate: '目标',
          content: '三季度完成迁移',
          sourceLevel: 'user_confirmed',
        },
      ],
    })
    expect(result.skipped).toBe(2)
    expect(result.longTermIds).toHaveLength(1)
    const memories = core.listMemories(ctx, { scopeIds: [scope.id] })
    expect(memories.map((item) => item.category)).toEqual(['goal'])
  })
})

describe('source-level gates', () => {
  it('rejects auto extraction for non auto_extract categories', () => {
    const { core, scope } = setup()
    expect(() =>
      core.remember(ctx, {
        scopeId: scope.id,
        title: '命名风格',
        content: '变量用驼峰',
        category: 'style',
        autoExtracted: true,
      }),
    ).toThrow(/未启用自动抽取/)
  })
})


describe('audit redaction', () => {
  it('never stores plaintext secrets in operation log snapshots', () => {
    const { core, scope } = setup()
    core.remember(ctx, {
      scopeId: scope.id,
      title: '数据库连接',
      content: '生产库 password: hunter2secret',
      category: 'environment_config',
    })
    const operations = core.listOperations(ctx, { opType: 'create' })
    expect(operations).toHaveLength(1)
    expect(operations[0]?.afterSnapshot).not.toContain('hunter2secret')
    expect(operations[0]?.afterSnapshot).toContain('[REDACTED]')
  })
})


describe('query plans', () => {
  it('uses the scope index and FTS virtual table instead of full scans', () => {
    const { core, scope } = setup()
    core.remember(ctx, {
      scopeId: scope.id,
      title: '生产数据库版本',
      content: '生产数据库是 PostgreSQL 16',
      category: 'environment_config',
    })
    const scopePlan = (core.sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT * FROM long_term_memory
         WHERE tenant_id = ? AND agent_id = ? AND scope_id = ? AND status = 'active'
         ORDER BY updated_at DESC`,
      )
      .all(ctx.tenantId, ctx.agentId, scope.id) as Array<{ detail: string }>)
      .map((row) => row.detail)
      .join(' | ')
    expect(scopePlan).toContain('idx_long_term_scope')

    const ftsPlan = (core.sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT memory_id FROM long_term_memory_fts WHERE long_term_memory_fts MATCH ?`,
      )
      .all('"生产数"') as Array<{ detail: string }>)
      .map((row) => row.detail)
      .join(' | ')
    expect(ftsPlan).toContain('VIRTUAL TABLE INDEX')
  })
})

describe('遗忘与冲突', () => {
  const fact = (content: string) => ({
    kind: 'fact',
    category: 'environment_config',
    entity: 'nginx',
    predicate: 'version',
    content,
    environment: 'web-1',
    sourceLevel: 'assistant_inferred' as const,
    evidenceKind: 'assistant' as const,
  })

  it('用户忘掉的事实不会被自动抽取写回，手动写入仍可恢复', () => {
    const { core, scope } = setup()
    const first = core.reflect(ctx, { scopeId: scope.id, facts: [fact('nginx 1.24')] })
    const id = first.longTermIds[0]!
    core.forget(ctx, id)

    const again = core.reflect(ctx, { scopeId: scope.id, facts: [fact('nginx 1.24')] })
    expect(again.longTermIds).toEqual([])
    expect(again.skipped).toBe(1)
    expect(() =>
      core.remember(ctx, {
        scopeId: scope.id,
        title: 'nginx · version',
        content: 'nginx 1.24',
        entity: 'nginx',
        predicate: 'version',
        environment: 'web-1',
        origin: 'agent',
        sourceLevel: 'assistant_inferred',
      }),
    ).toThrow(/忘掉/)

    const manual = core.remember(ctx, {
      scopeId: scope.id,
      title: 'nginx · version',
      content: 'nginx 1.26',
      entity: 'nginx',
      predicate: 'version',
      environment: 'web-1',
    })
    expect(manual.status).toBe('active')
  })

  it('值冲突期间仍召回旧值并标记需核实', () => {
    const { core, scope } = setup()
    core.reflect(ctx, { scopeId: scope.id, facts: [fact('nginx 版本 1.24')] })
    const conflicted = core.reflect(ctx, { scopeId: scope.id, facts: [fact('nginx 版本 1.26')] })
    expect(conflicted.conflicts).toBe(1)
    const result = core.retrieve(ctx, { scopeIds: [scope.id], query: 'nginx 版本' })
    const hit = result.hits.find((item) => item.kind === 'long_term')
    expect(hit?.snippet).toContain('1.24')
    expect(hit?.needsVerification).toBe(true)
  })
})
