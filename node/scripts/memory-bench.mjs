#!/usr/bin/env node
/**
 * Memory Core 性能基线：插入 + 召回 p50/p95 + 索引重建。
 *
 *   tsx scripts/memory-bench.mjs --count 1000
 *   tsx scripts/memory-bench.mjs --count 10000 --queries 100
 *
 * 使用内存库，结果只反映单机 SQLite/FTS/JS cosine 的纯内核开销。
 */
import BetterSqlite3 from 'better-sqlite3'
import { performance } from 'node:perf_hooks'

import { MemoryCore } from '@ops-agent/memory-core'

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  return process.argv[index + 1] ?? fallback
}

const count = Math.max(1, Number(arg('count', 1000)))
const queries = Math.max(1, Number(arg('queries', 50)))
const bulk = process.argv.includes('--bulk')
const ctx = {
  tenantId: 'bench',
  userId: 'bench',
  agentId: 'bench',
  permissions: { read: true, write: true },
}

const core = new MemoryCore(new BetterSqlite3(':memory:'))
const scope = core.ensureScope(ctx, { scopeKey: 'workspace:bench' })
const scopes = [scope.id]
const categories = ['environment_config', 'domain_knowledge', 'engineering_config']

const insertStart = performance.now()
if (bulk) {
  const now = '2026-01-01 00:00:00'
  const insertMemory = core.sqlite.prepare(
    `INSERT INTO long_term_memory
      (id, tenant_id, agent_id, scope_id, owner_user_id, kind, category, title, entity, predicate,
       identity_key, status, quality_score, retention_score, forget_count, keywords, source,
       source_level, current_revision_id, content_updated_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'fact', ?, ?, ?, '配置', ?, 'active', 3, 1, 0, ?, 'bench',
             'user_confirmed', ?, ?, ?, ?)`,
  )
  const insertRevision = core.sqlite.prepare(
    `INSERT INTO long_term_memory_revision
      (id, memory_id, tenant_id, revision_no, content, content_hash, embedding_status, origin,
       source_level, valid_from)
     VALUES (?, ?, ?, 1, ?, ?, 'ready', 'bench', 'user_confirmed', ?)`,
  )
  const insertFts = core.sqlite.prepare(
    `INSERT INTO long_term_memory_fts (memory_id, title, content, keywords, usage_scenario)
     VALUES (?, ?, ?, ?, '')`,
  )
  const insertVec = core.sqlite.prepare(
    `INSERT INTO long_term_memory_vec
      (memory_id, embedding_type, tenant_id, agent_id, scope_id, embedding, embedding_model, dim, updated_at)
     VALUES (?, 'content', ?, ?, ?, ?, 'bench', 3, ?)`,
  )
  const transaction = core.sqlite.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      const id = `bench-${index}`
      const revisionId = `bench-rev-${index}`
      const title = `生产服务 ${index}`
      const content = `生产服务 ${index} 使用端口 ${8000 + (index % 1000)}，部署在 /opt/app/${index}，状态 waiting_approval`
      const category = categories[index % categories.length] ?? 'environment_config'
      insertMemory.run(
        id, ctx.tenantId, ctx.agentId, scope.id, ctx.userId, category, title,
        `生产服务${index}`, `bench|${index}`, JSON.stringify([`svc-${index}`, '生产']),
        revisionId, now, now, now,
      )
      insertRevision.run(
        revisionId, id, ctx.tenantId, content, `${index}`.padStart(64, '0'), now,
      )
      insertFts.run(id, title, content, `svc-${index} 生产`)
      insertVec.run(
        id, ctx.tenantId, ctx.agentId, scope.id,
        JSON.stringify([Math.sin(index), Math.cos(index), (index % 10) / 10]), now,
      )
    }
  })
  transaction()
} else {
  for (let index = 0; index < count; index += 1) {
    core.remember(ctx, {
      scopeId: scope.id,
      title: `生产服务 ${index}`,
      content: `生产服务 ${index} 使用端口 ${8000 + (index % 1000)}，部署在 /opt/app/${index}，状态 waiting_approval`,
      category: categories[index % categories.length] ?? 'environment_config',
      entity: `生产服务${index}`,
      predicate: '配置',
      keywords: [`svc-${index}`, '生产'],
      embedding: [Math.sin(index), Math.cos(index), (index % 10) / 10],
      embeddingModel: 'bench',
    })
  }
}
const insertMs = performance.now() - insertStart

const samples = []
const queryList = ['生产服务', '端口 8001', 'waiting_approval', '/opt/app/42', '生产 部署']
for (let round = 0; round < queries; round += 1) {
  const query = queryList[round % queryList.length]
  const start = performance.now()
  core.retrieve(ctx, {
    query,
    scopeIds: scopes,
    limit: 5,
    tokenBudget: 1200,
    embedding: [0.5, 0.5, 0.2],
  })
  samples.push(performance.now() - start)
}
samples.sort((a, b) => a - b)
const percentile = (p) => samples[Math.min(samples.length - 1, Math.floor(samples.length * p))]
const rebuildStart = performance.now()
if (!bulk) core.rebuildIndexes(ctx)
const rebuildMs = performance.now() - rebuildStart
const coverage = core.coverage(ctx)
const stats = core.stats(ctx)

console.log(
  JSON.stringify(
    {
      count,
      queries,
      bulk,
      insertMs: Number(insertMs.toFixed(1)),
      insertPerMemoryMs: Number((insertMs / count).toFixed(2)),
      retrieve: {
        p50Ms: Number(percentile(0.5).toFixed(2)),
        p95Ms: Number(percentile(0.95).toFixed(2)),
        maxMs: Number(samples[samples.length - 1].toFixed(2)),
      },
      rebuildMs: Number(rebuildMs.toFixed(1)),
      coverage,
      stats,
    },
    null,
    2,
  ),
)
