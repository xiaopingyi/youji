#!/usr/bin/env node
/**
 * 切流前 go/no-go 检查（M11-1/2/8）：备份、迁移对账、索引覆盖、队列与冲突。
 *
 *   tsx scripts/memory-cutover-check.mjs \
 *     --source .data/ops-agent.db --target .data/memory.db \
 *     --report .data/memory.db.migration-report.json \
 *     --backup backups/memory-core-<时间戳>
 *
 * 有 blocker 时退出码 1；warning 不阻塞但会输出。
 */
import BetterSqlite3 from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  return process.argv[index + 1] ?? fallback
}

const sourcePath = resolve(arg('source', '.data/ops-agent.db'))
const targetPath = resolve(arg('target', join(dirname(sourcePath), 'memory.db')))
const reportPath = resolve(arg('report', `${targetPath}.migration-report.json`))
const backupDir = arg('backup', null)
const blockers = []
const warnings = []
const checks = []

function check(name, ok, detail, level = 'blocker') {
  checks.push({ name, ok, detail })
  if (!ok) (level === 'blocker' ? blockers : warnings).push({ name, detail })
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

if (!existsSync(sourcePath)) blockers.push({ name: 'source exists', detail: sourcePath })
if (!existsSync(targetPath)) blockers.push({ name: 'target exists', detail: targetPath })

let memory = null
let legacy = null
try {
  if (existsSync(targetPath)) {
    memory = new BetterSqlite3(targetPath, { readonly: true })
    const integrity = memory.prepare('PRAGMA integrity_check').get()?.integrity_check
    check('memory.db integrity', integrity === 'ok', integrity)
    const version = memory
      .prepare('SELECT max(version) AS v FROM memory_schema_migrations')
      .get()?.v
    check('memory schema version', Number(version) >= 2, version)
    const autoLeaks = Number(
      memory
        .prepare(
          "SELECT count(*) AS n FROM memory_category_profile WHERE group_code != 'fact' AND auto_extract = 1",
        )
        .get().n,
    )
    check('auto_extract only fact categories', autoLeaks === 0, { autoLeaks })
    checks.push({
      name: 'completeness states',
      ok: true,
      detail: memory
        .prepare('SELECT completeness_state, count(*) AS n FROM short_term_memory GROUP BY 1')
        .all(),
    })
    checks.push({
      name: 'timeliness tiers',
      ok: true,
      detail: memory
        .prepare('SELECT timeliness, count(*) AS n FROM long_term_memory GROUP BY 1')
        .all(),
    })
    const longActive = Number(
      memory
        .prepare(
          "SELECT count(*) AS n FROM long_term_memory WHERE status = 'active'",
        )
        .get().n,
    )
    const fts = Number(
      memory
        .prepare(
          `SELECT count(*) AS n FROM long_term_memory_fts f
           JOIN long_term_memory m ON m.id = f.memory_id
           WHERE m.status = 'active'`,
        )
        .get().n,
    )
    check('FTS covers active long-term', fts === longActive, { fts, longActive })
    const vectors = Number(memory.prepare('SELECT count(*) AS n FROM long_term_memory_vec').get().n)
    if (longActive > 0) {
      check(
        'vector coverage',
        vectors > 0,
        { vectors, longActive },
        vectors * 2 < longActive ? 'blocker' : 'warning',
      )
    }
    const embeddingPending = Number(
      memory
        .prepare(
          "SELECT count(*) AS n FROM long_term_memory_revision WHERE embedding_status IN ('pending','failed','incompatible')",
        )
        .get().n,
    )
    check('no pending embeddings', embeddingPending === 0, { embeddingPending }, 'warning')

    const mirrorConflicts = Number(
      memory
        .prepare(
          "SELECT count(*) AS n FROM memory_mirror_state WHERE conflict_state IN ('conflict','missing')",
        )
        .get().n,
    )
    check('mirror conflicts resolved', mirrorConflicts === 0, { mirrorConflicts })

    const openReviews = memory
      .prepare(
        "SELECT kind, count(*) AS n FROM memory_review_queue WHERE status = 'open' GROUP BY kind",
      )
      .all()
    const conflicts = openReviews.find((row) => row.kind === 'conflict')?.n ?? 0
    check('no open conflicts', Number(conflicts) === 0, { conflicts })
    const noEmbedding = openReviews.find((row) => row.kind === 'no_embedding')?.n ?? 0
    check('no unprocessed embedding reviews', Number(noEmbedding) === 0, { noEmbedding }, 'warning')
    check('open review queue size', openReviews.length === 0, openReviews, 'warning')

    const outbox = memory
      .prepare("SELECT state, count(*) AS n FROM memory_outbox GROUP BY state")
      .all()
    const failedOutbox = outbox.find((row) => row.state === 'failed')?.n ?? 0
    check('outbox has no failed events', Number(failedOutbox) === 0, { failedOutbox })
    const pendingTasks = memory
      .prepare("SELECT count(*) AS n FROM task_run WHERE status = 'pending'")
      .get().n
    check('pending reflect/reembed tasks', Number(pendingTasks) === 0, { pendingTasks }, 'warning')

    const retrieveLogs = Number(
      memory
        .prepare("SELECT count(*) AS n FROM memory_operation_log WHERE op_type = 'retrieve'")
        .get().n,
    )
    checks.push({ name: 'observe', ok: true, detail: { retrieveLogs } })
  }

  if (existsSync(sourcePath)) {
    legacy = new BetterSqlite3(sourcePath, { readonly: true })
    const legacyIntegrity = legacy.prepare('PRAGMA integrity_check').get()?.integrity_check
    check('legacy db integrity', legacyIntegrity === 'ok', legacyIntegrity)
  }

  if (existsSync(reportPath)) {
    const report = JSON.parse(readFileSync(reportPath, 'utf8'))
    check('migration reconciliation', report.reconciliation?.ok === true, report.reconciliation)
    check('migration errors', Number(report.report?.errors?.length ?? 0) === 0, {
      errors: report.report?.errors,
    })
    check(
      'content hash mismatches',
      Number(report.report?.revisions?.hashMismatches?.length ?? 0) === 0,
      report.report?.revisions?.hashMismatches,
    )
  } else {
    warnings.push({ name: 'migration report', detail: `未找到 ${reportPath}` })
  }

  if (backupDir) {
    const dir = resolve(backupDir)
    const manifestPath = join(dir, 'manifest.json')
    check('backup manifest exists', existsSync(manifestPath), manifestPath)
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      const mismatches = []
      for (const file of manifest.files ?? []) {
        const path = join(dir, file.path)
        if (!existsSync(path)) mismatches.push({ path: file.path, reason: 'missing' })
        else if (sha256File(path) !== file.sha256) {
          mismatches.push({ path: file.path, reason: 'sha256' })
        }
      }
      check('backup checksums', mismatches.length === 0, mismatches)
      const dbOk = (manifest.databases ?? [])
        .filter((item) => item.present)
        .every((item) => item.integrity === 'ok')
      check('backup db integrity', dbOk, manifest.databases)
    }
  } else {
    warnings.push({ name: 'backup', detail: '未提供 --backup，切流前必须完成备份并校验' })
  }

  const summary = {
    ok: blockers.length === 0,
    sourcePath,
    targetPath,
    reportPath,
    checks,
    blockers,
    warnings,
  }
  console.log(JSON.stringify(summary, null, 2))
  if (blockers.length > 0) process.exitCode = 1
} finally {
  memory?.close()
  legacy?.close()
}
