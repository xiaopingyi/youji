#!/usr/bin/env node
/**
 * 双读对比：旧 ops-agent.db 与迁移后的 memory.db 逐条核对。
 *
 *   tsx scripts/memory-diff.mjs --source .data/ops-agent.db --target .data/memory.db
 *
 * 退出码 1 表示存在差异；报告可写入 --report。
 */
import BetterSqlite3 from 'better-sqlite3'
import { existsSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  return process.argv[index + 1] ?? fallback
}

function decode(content) {
  let raw = String(content ?? '')
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && typeof parsed.value === 'string') {
      return parsed.value
    }
  } catch {
    // plain text
  }
  return raw
}

const sourcePath = resolve(arg('source', '.data/ops-agent.db'))
const targetPath = resolve(arg('target', '.data/memory.db'))
const reportPath = arg('report', null)
if (!existsSync(sourcePath)) throw new Error(`旧库不存在: ${sourcePath}`)
if (!existsSync(targetPath)) throw new Error(`新库不存在: ${targetPath}`)

const legacy = new BetterSqlite3(sourcePath, { readonly: true })
const memory = new BetterSqlite3(targetPath, { readonly: true })
const checks = []
const differences = []

function check(name, ok, detail) {
  checks.push({ name, ok, ...(detail ? { detail } : {}) })
  if (!ok) differences.push({ name, ...(detail ? { detail } : {}) })
}

try {
  const entries = legacy
    .prepare('SELECT * FROM memory_entries ORDER BY id')
    .all()
  const legacyRevisions = legacy
    .prepare('SELECT entry_id, revision_no, content FROM memory_revisions')
    .all()
  const revisionCount = new Map()
  for (const row of legacyRevisions) {
    revisionCount.set(row.entry_id, (revisionCount.get(row.entry_id) ?? 0) + 1)
  }
  const mapped = memory
    .prepare(
      "SELECT legacy_id, new_table, new_id FROM memory_legacy_map WHERE legacy_table = 'memory_entries'",
    )
    .all()
  check('legacy entries have id map', mapped.length === entries.length, {
    legacy: entries.length,
    mapped: mapped.length,
  })

  let longTerm = 0
  let shortTerm = 0
  for (const entry of entries) {
    const map = mapped.find((row) => row.legacy_id === entry.id)
    if (!map) {
      differences.push({ entry: entry.id, reason: 'missing id map' })
      continue
    }
    if (entry.kind === 'task_summary') {
      shortTerm += 1
      const row = memory.prepare('SELECT * FROM short_term_memory WHERE id = ?').get(map.new_id)
      check(`short term ${entry.id} exists`, Boolean(row))
      if (row) {
        check(`short term ${entry.id} run ref`, String(row.run_ref ?? '').length > 0)
        const digestOk = String(row.digest ?? '').length > 0
        check(`short term ${entry.id} digest`, digestOk)
      }
      continue
    }
    longTerm += 1
    const row = memory.prepare('SELECT * FROM long_term_memory WHERE id = ?').get(map.new_id)
    check(`long term ${entry.id} exists`, Boolean(row))
    if (!row) continue
    const current = memory
      .prepare('SELECT * FROM long_term_memory_revision WHERE id = ?')
      .get(row.current_revision_id)
    const legacyCurrent = legacy
      .prepare('SELECT * FROM memory_revisions WHERE id = ?')
      .get(entry.current_revision_id)
    const expected = decode(legacyCurrent?.content)
    check(`long term ${entry.id} current content`, current?.content === expected, {
      expected: expected?.slice(0, 80),
      actual: String(current?.content ?? '').slice(0, 80),
    })
    const newRevisionCount = Number(
      memory
        .prepare('SELECT count(*) AS n FROM long_term_memory_revision WHERE memory_id = ?')
        .get(map.new_id)?.n ?? 0,
    )
    check(
      `long term ${entry.id} revision count`,
      newRevisionCount === (revisionCount.get(entry.id) ?? 0),
      { legacy: revisionCount.get(entry.id) ?? 0, actual: newRevisionCount },
    )
    check(
      `long term ${entry.id} scope`,
      Boolean(memory.prepare('SELECT 1 FROM memory_scope WHERE id = ?').get(row.scope_id)),
    )
    if (row.status === 'active') {
      const fts = memory
        .prepare('SELECT 1 FROM long_term_memory_fts WHERE memory_id = ?')
        .get(map.new_id)
      check(`long term ${entry.id} FTS`, Boolean(fts))
    }
    const legacyVector = legacyCurrent?.embedding
    if (legacyVector && String(legacyVector) !== 'null') {
      const vec = memory
        .prepare('SELECT dim FROM long_term_memory_vec WHERE memory_id = ?')
        .get(map.new_id)
      check(`long term ${entry.id} vector`, Boolean(vec))
    }
  }
  check('long term count', longTerm >= 0, { longTerm })
  check('short term count', shortTerm >= 0, { shortTerm })
  const integrity = memory.prepare('PRAGMA integrity_check').get()
  check('memory.db integrity', integrity?.integrity_check === 'ok', integrity)

  const report = {
    generatedAt: new Date().toISOString(),
    source: sourcePath,
    target: targetPath,
    ok: differences.length === 0,
    checks,
    differences,
  }
  if (reportPath) writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8')
  console.log(JSON.stringify({ ok: report.ok, checks: checks.length, differences }, null, 2))
  if (!report.ok) process.exitCode = 1
} finally {
  legacy.close()
  memory.close()
}
