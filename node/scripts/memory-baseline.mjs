#!/usr/bin/env node
/**
 * 迁移基线指标（M0-3）：旧表条数、revision、FTS、embedding 模型/维度、队列状态。
 *
 *   tsx scripts/memory-baseline.mjs --db .data/ops-agent.db --out /tmp/baseline.json
 */
import BetterSqlite3 from 'better-sqlite3'
import { existsSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  return process.argv[index + 1] ?? fallback
}

const dataDir = process.env.OPS_AGENT_DATA_DIR?.trim() || join(homedir(), '.ops-agent')
const dbPath = resolve(arg('db', join(dataDir, 'ops-agent.db')))
const memoryPath = resolve(arg('memory', join(dirname(dbPath), 'memory.db')))
const out = arg('out', null)
if (!existsSync(dbPath)) throw new Error(`数据库不存在: ${dbPath}`)

function open(path, readonly = true) {
  return new BetterSqlite3(path, { readonly })
}

function tableExists(db, table) {
  return Boolean(
    db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name = ?").get(table)
      ?.present,
  )
}

function count(db, table, where = '', params = []) {
  if (!tableExists(db, table)) return null
  return Number(db.prepare(`SELECT count(*) AS n FROM ${table} ${where}`).get(...params).n)
}

function parseEmbedding(value) {
  if (value == null) return null
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value
    return Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

const legacy = open(dbPath)
const baseline = { generatedAt: new Date().toISOString(), dbPath, memoryPath }
try {
  baseline.dbBytes = statSync(dbPath).size
  baseline.entries = count(legacy, 'memory_entries')
  baseline.entriesByKind = tableExists(legacy, 'memory_entries')
    ? legacy.prepare('SELECT kind, count(*) AS n FROM memory_entries GROUP BY kind').all()
    : []
  baseline.entriesByStatus = tableExists(legacy, 'memory_entries')
    ? legacy.prepare('SELECT status, count(*) AS n FROM memory_entries GROUP BY status').all()
    : []
  baseline.revisions = count(legacy, 'memory_revisions')
  baseline.sources = count(legacy, 'memory_sources')
  baseline.suppressions = count(legacy, 'memory_suppressions')
  baseline.jobs = tableExists(legacy, 'memory_jobs')
    ? legacy.prepare('SELECT state, count(*) AS n FROM memory_jobs GROUP BY state').all()
    : []
  baseline.taskSummaries = tableExists(legacy, 'memory_entries')
    ? count(legacy, 'memory_entries', "WHERE kind = 'task_summary'")
    : 0
  baseline.fts = count(legacy, 'memory_entry_fts')
  const embedding = { models: {}, dims: {}, status: {} }
  if (tableExists(legacy, 'memory_revisions')) {
    const rows = legacy
      .prepare('SELECT embedding, embedding_model_key, embedding_status FROM memory_revisions')
      .all()
    for (const row of rows) {
      const model = String(row.embedding_model_key ?? 'unknown') || 'unknown'
      embedding.models[model] = (embedding.models[model] ?? 0) + 1
      const status = String(row.embedding_status ?? 'unknown')
      embedding.status[status] = (embedding.status[status] ?? 0) + 1
      const vector = parseEmbedding(row.embedding)
      if (vector) embedding.dims[String(vector.length)] = (embedding.dims[String(vector.length)] ?? 0) + 1
    }
  }
  baseline.embedding = embedding

  if (existsSync(memoryPath)) {
    const memory = open(memoryPath)
    try {
      baseline.memory = {
        bytes: statSync(memoryPath).size,
        scopes: count(memory, 'memory_scope'),
        longTerm: tableExists(memory, 'long_term_memory')
          ? memory.prepare('SELECT status, count(*) AS n FROM long_term_memory GROUP BY status').all()
          : [],
        shortTerm: count(memory, 'short_term_memory'),
        revisions: count(memory, 'long_term_memory_revision'),
        fts: {
          longTerm: count(memory, 'long_term_memory_fts'),
          shortTerm: count(memory, 'short_term_memory_fts'),
        },
        vectors: {
          longTerm: count(memory, 'long_term_memory_vec'),
          shortTerm: count(memory, 'short_term_memory_vec'),
        },
        embeddingStatus: tableExists(memory, 'long_term_memory_revision')
          ? memory
              .prepare(
                'SELECT embedding_status, count(*) AS n FROM long_term_memory_revision GROUP BY embedding_status',
              )
              .all()
          : [],
      }
    } finally {
      memory.close()
    }
  }
} finally {
  legacy.close()
}

if (out) writeFileSync(resolve(out), JSON.stringify(baseline, null, 2), 'utf8')
console.log(JSON.stringify(baseline, null, 2))
