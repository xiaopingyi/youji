#!/usr/bin/env node
/**
 * 旧记忆迁移 CLI：默认 dry-run；--apply 才写 memory.db。
 *
 * 用法：
 *   tsx scripts/memory-migrate.mjs --source .data/ops-agent.db --target .data/memory.db
 *   tsx scripts/memory-migrate.mjs --source .data/ops-agent.db --target .data/memory.db --apply
 *   tsx scripts/memory-migrate.mjs --rollback .data/memory.db.backup-20261116
 *
 * 不修改旧库：source 以 readonly 打开。
 */
import BetterSqlite3 from 'better-sqlite3'
import { copyFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import {
  MemoryCore,
  applyLegacyMigration,
  loadLegacySnapshot,
  reconcileMigration,
} from '@ops-agent/memory-core'
import { defaultOpsContext } from '@ops-agent/memory-ops-adapter'

function parseArgs(argv) {
  const options = {
    source: '.data/ops-agent.db',
    target: null,
    apply: false,
    backup: true,
    mirror: null,
    embeddingDim: null,
    report: null,
    rebuildIndexes: true,
    json: false,
    rollback: null,
    exportLegacy: null,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => argv[++index]
    if (arg === '--source') options.source = next()
    else if (arg === '--target') options.target = next()
    else if (arg === '--apply') options.apply = true
    else if (arg === '--dry-run') options.apply = false
    else if (arg === '--no-backup') options.backup = false
    else if (arg === '--mirror') options.mirror = next()
    else if (arg === '--embedding-dim') options.embeddingDim = Number(next())
    else if (arg === '--report') options.report = next()
    else if (arg === '--no-rebuild-indexes') options.rebuildIndexes = false
    else if (arg === '--rollback') options.rollback = next()
    else if (arg === '--export-legacy') options.exportLegacy = next()
    else if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') {
      console.log(
        '用法: tsx scripts/memory-migrate.mjs [--source <app.db>] [--target <memory.db>] [--apply] [--dry-run] [--no-backup] [--mirror <dir>] [--embedding-dim <n>] [--report <json>] [--rollback <backup.db>]',
      )
      process.exit(0)
    } else {
      throw new Error(`未知参数: ${arg}`)
    }
  }
  options.source = resolve(options.source)
  options.target = resolve(options.target ?? join(dirname(options.source), 'memory.db'))
  options.report = resolve(options.report ?? `${options.target}.migration-report.json`)
  if (options.exportLegacy) options.exportLegacy = resolve(options.exportLegacy)
  return options
}

function timestamp() {
  return new Date().toISOString().replace(/[-:T]/g, '').replace(/\..+$/, '')
}

function copyDatabase(source, target) {
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(source, target)
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(`${source}${suffix}`)) copyFileSync(`${source}${suffix}`, `${target}${suffix}`)
  }
}

function backupTarget(target, label = 'backup') {
  if (!existsSync(target)) return null
  let attempt = 0
  let backup = `${target}.${label}-${timestamp()}`
  while (existsSync(backup)) {
    attempt += 1
    backup = `${target}.${label}-${timestamp()}-${attempt}`
  }
  copyDatabase(target, backup)
  return backup
}

function verifyDatabase(path, label) {
  const sqlite = new BetterSqlite3(path, { readonly: true })
  try {
    const integrity = sqlite.prepare('PRAGMA integrity_check').get()
    const tables = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => row.name)
    if (!tables.includes('memory_schema_migrations')) {
      throw new Error(`${label} 缺少 memory_schema_migrations，不是 Memory Core 数据库`)
    }
    return { path, integrity: String(integrity?.integrity_check ?? ''), tables: tables.length }
  } finally {
    sqlite.close()
  }
}

function tableExists(sqlite, table) {
  const row = sqlite
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name = ?")
    .get(table)
  return Boolean(row?.present)
}

function rollback(target, backupPath) {
  if (!existsSync(backupPath)) throw new Error(`回滚备份不存在: ${backupPath}`)
  const snapshot = backupTarget(target, 'pre-rollback')
  copyDatabase(backupPath, target)
  const verify = verifyDatabase(target, '回滚后的 memory.db')
  return { target, restoredFrom: backupPath, replacedSnapshot: snapshot, verify }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.rollback) {
    const report = rollback(options.target, resolve(options.rollback))
    console.log(JSON.stringify({ mode: 'rollback', ...report }, null, 2))
    return
  }
  if (!existsSync(options.source)) throw new Error(`旧库不存在: ${options.source}`)
  const sourceStat = statSync(options.source)
  const legacy = new BetterSqlite3(options.source, { readonly: true })
  let snapshot
  try {
    if (!tableExists(legacy, 'memory_entries')) {
      throw new Error('旧库没有 memory_entries，确认 --source 是否指向 ops-agent.db')
    }
    snapshot = loadLegacySnapshot(legacy)
  } finally {
    legacy.close()
  }
  if (options.exportLegacy) {
    mkdirSync(dirname(options.exportLegacy), { recursive: true })
    writeFileSync(
      options.exportLegacy,
      JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          source: options.source,
          entries: snapshot.entries.length,
          revisions: snapshot.entries.reduce((sum, entry) => sum + entry.revisions.length, 0),
          snapshot,
        },
        null,
        2,
      ),
      { encoding: 'utf8', mode: 0o600 },
    )
    console.log(`旧数据已导出（含正文，权限 0600）: ${options.exportLegacy}`)
  }

  const ctx = defaultOpsContext()
  const backup = options.apply && options.backup ? backupTarget(options.target) : null
  const core = MemoryCore.open(options.target)
  let report
  let reconciliation = null
  try {
    report = applyLegacyMigration(core.sqlite, ctx, snapshot, {
      dryRun: !options.apply,
      mirrorPath: options.mirror ? resolve(options.mirror) : null,
      embeddingDim: options.embeddingDim,
    })
    if (options.apply) {
      if (options.rebuildIndexes) core.rebuildIndexes(ctx)
      reconciliation = reconcileMigration(core.sqlite, ctx, snapshot, report)
      const coverage = core.coverage(ctx)
      if (options.mirror) {
        core.syncMirror(ctx, {
          scopeIds: core.listScopes(ctx).map((scope) => scope.id),
        })
      }
      writeFileSync(
        options.report,
        JSON.stringify(
          {
            generatedAt: new Date().toISOString(),
            source: options.source,
            target: options.target,
            sourceBytes: sourceStat.size,
            backup,
            report,
            reconciliation,
            coverage,
          },
          null,
          2,
        ),
        'utf8',
      )
    }
  } finally {
    core.close()
  }

  if (options.json) {
    console.log(JSON.stringify({ report, reconciliation, backup }, null, 2))
  } else {
    console.log(`模式: ${options.apply ? 'APPLY' : 'DRY-RUN'}`)
    console.log(`旧库: ${options.source}`)
    console.log(`新库: ${options.target}`)
    if (backup) console.log(`已备份: ${backup}`)
    console.log(
      `条目: long_term=${report.entries.longTerm} short_term=${report.entries.shortTerm} forgotten=${report.entries.forgotten} skipped=${report.entries.skipped}`,
    )
    console.log(
      `revision: legacy=${report.revisions.legacy} migrated=${report.revisions.migrated} hashMismatch=${report.revisions.hashMismatches.length}`,
    )
    console.log(`来源: ${report.sources} · 抑制: ${report.suppressions} · 任务: ${report.jobs}`)
    console.log(`FTS: long=${report.fts.longTerm} short=${report.fts.shortTerm}`)
    console.log(
      `向量: ready=${report.embeddings.ready} incompatible=${report.embeddings.incompatible} missing=${report.embeddings.missing} dims=${JSON.stringify(report.embeddings.dims)}`,
    )
    if (report.errors.length > 0) console.log(`错误: ${report.errors.join('; ')}`)
    if (reconciliation) {
      console.log(`对账: ${reconciliation.ok ? 'PASS' : 'FAIL'}`)
      for (const check of reconciliation.checks) {
        console.log(
          `  - ${check.name}: expected=${check.expected} actual=${check.actual} ${check.ok ? 'ok' : 'FAIL'}`,
        )
      }
      console.log(`报告: ${options.report}`)
    }
  }
  if (report.errors.length > 0 || (reconciliation && !reconciliation.ok)) process.exitCode = 1
}

main()
