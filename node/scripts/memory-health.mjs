#!/usr/bin/env node
/**
 * Memory Core 健康快照：切流观察期用的 CLI 指标（可接监控）。
 *
 *   tsx scripts/memory-health.mjs --memory .data/memory.db --json
 */
import BetterSqlite3 from 'better-sqlite3'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  return process.argv[index + 1] ?? fallback
}

const memoryPath = resolve(arg('memory', '.data/memory.db'))
if (!existsSync(memoryPath)) throw new Error(`memory.db 不存在: ${memoryPath}`)
const db = new BetterSqlite3(memoryPath, { readonly: true })

function scalar(sql, ...params) {
  try {
    return db.prepare(sql).get(...params)
  } catch {
    return null
  }
}

function all(sql, ...params) {
  try {
    return db.prepare(sql).all(...params)
  } catch {
    return []
  }
}

try {
  const integrity = scalar('PRAGMA integrity_check')?.integrity_check ?? 'unknown'
  const migrations = all('SELECT version, applied_at FROM memory_schema_migrations ORDER BY version')
  const status = all('SELECT status, count(*) AS n FROM long_term_memory GROUP BY status')
  const latest = scalar(
    "SELECT max(updated_at) AS latest FROM long_term_memory WHERE status = 'active'",
  )
  const embedding = all(
    'SELECT embedding_status, count(*) AS n FROM long_term_memory_revision GROUP BY embedding_status',
  )
  const shortcuts = all(
    "SELECT status, count(*) AS n FROM short_term_memory GROUP BY status",
  )
  const completeness = all(
    'SELECT completeness_state, count(*) AS n FROM short_term_memory GROUP BY 1',
  )
  const timeliness = all(
    'SELECT timeliness, count(*) AS n FROM long_term_memory GROUP BY 1',
  )
  const tasks = all('SELECT task_type, status, count(*) AS n FROM task_run GROUP BY task_type, status')
  const outbox = all('SELECT state, count(*) AS n FROM memory_outbox GROUP BY state')
  const reviews = all(
    "SELECT kind, count(*) AS n FROM memory_review_queue WHERE status = 'open' GROUP BY kind",
  )
  const mirror = all('SELECT conflict_state, count(*) AS n FROM memory_mirror_state GROUP BY conflict_state')
  const scopes = scalar('SELECT count(*) AS n FROM memory_scope')?.n ?? 0
  const ftsLong = scalar('SELECT count(*) AS n FROM long_term_memory_fts')?.n ?? 0
  const ftsShort = scalar('SELECT count(*) AS n FROM short_term_memory_fts')?.n ?? 0
  const vecLong = scalar('SELECT count(*) AS n FROM long_term_memory_vec')?.n ?? 0
  const vecShort = scalar('SELECT count(*) AS n FROM short_term_memory_vec')?.n ?? 0
  const oldestPendingTask = scalar(
    "SELECT min(created_at) AS oldest FROM task_run WHERE status = 'pending'",
  )?.oldest ?? null
  const oldestPendingOutbox = scalar(
    "SELECT min(created_at) AS oldest FROM memory_outbox WHERE state = 'pending'",
  )?.oldest ?? null

  const snapshot = {
    generatedAt: new Date().toISOString(),
    memoryPath,
    integrity,
    migrations,
    scopes,
    longTerm: status,
    latestActiveUpdate: latest?.latest ?? null,
    shortTerm: shortcuts,
    completeness,
    timeliness,
    embedding,
    fts: { longTerm: ftsLong, shortTerm: ftsShort },
    vectors: { longTerm: vecLong, shortTerm: vecShort },
    tasks,
    outbox,
    openReviews: reviews,
    mirror,
    oldestPendingTask,
    oldestPendingOutbox,
  }
  const asJson = process.argv.includes('--json')
  if (asJson) {
    console.log(JSON.stringify(snapshot, null, 2))
  } else {
    console.log(`integrity=${integrity} scopes=${scopes}`)
    console.log(`long_term=${JSON.stringify(status)} short_term=${JSON.stringify(shortcuts)}`)
    console.log(`completeness=${JSON.stringify(completeness)} timeliness=${JSON.stringify(timeliness)}`)
    console.log(`fts=${ftsLong}/${ftsShort} vectors=${vecLong}/${vecShort}`)
    console.log(`embedding=${JSON.stringify(embedding)}`)
    console.log(`tasks=${JSON.stringify(tasks)} outbox=${JSON.stringify(outbox)}`)
    console.log(`reviews=${JSON.stringify(reviews)} mirror=${JSON.stringify(mirror)}`)
    if (oldestPendingTask) console.log(`oldest pending task=${oldestPendingTask}`)
    if (oldestPendingOutbox) console.log(`oldest pending outbox=${oldestPendingOutbox}`)
  }
  if (integrity !== 'ok') process.exitCode = 1
} finally {
  db.close()
}
