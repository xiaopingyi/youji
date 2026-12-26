#!/usr/bin/env node
/**
 * Memory Core 迁移前备份 / 校验 / 恢复（M0-2、M0-8）。
 *
 *   tsx scripts/memory-backup.mjs                       # 备份默认数据目录
 *   tsx scripts/memory-backup.mjs --data-dir .data --out /tmp/backups/run1
 *   tsx scripts/memory-backup.mjs --verify /tmp/backups/run1
 *   tsx scripts/memory-backup.mjs --restore /tmp/backups/run1 --confirm
 *
 * 迁移期间应先停写（停 server/worker）再备份。
 */
import BetterSqlite3 from 'better-sqlite3'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  return process.argv[index + 1] ?? fallback
}

function stamp() {
  return new Date().toISOString().replace(/[-:T]/g, '').replace(/\..+$/, '')
}

function dataDirDefault() {
  return process.env.OPS_AGENT_DATA_DIR?.trim() || join(homedir(), '.ops-agent')
}

const dataDir = resolve(arg('data-dir', dataDirDefault()))
const dbName = arg('db-name', 'ops-agent.db')
const memoryName = arg('memory-db', 'memory.db')
const verifyDir = arg('verify', null)
const restoreDir = arg('restore', null)
const confirm = process.argv.includes('--confirm')
const out = resolve(arg('out', join(process.cwd(), 'backups', `memory-core-${stamp()}`)))

const DB_FILES = [dbName, memoryName]
const COPY_DIRS = ['memory', 'attachments', 'agent-uploads', 'connections', 'certs', 'tssh-compat', 'wiki']
const COPY_FILES = ['settings.json', 'settings.key', 'api-token']

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function walk(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, acc)
    else if (entry.isFile()) acc.push(full)
  }
  return acc
}

function collectEntries(root) {
  const files = []
  for (const name of DB_FILES) {
    const path = join(root, name)
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(`${path}${suffix}`)) {
        files.push({ source: `${path}${suffix}`, relative: `${name}${suffix}` })
      }
    }
  }
  for (const name of COPY_FILES) {
    const path = join(root, name)
    if (existsSync(path)) files.push({ source: path, relative: name })
  }
  for (const name of COPY_DIRS) {
    const path = join(root, name)
    if (!existsSync(path) || !statSync(path).isDirectory()) continue
    for (const file of walk(path)) {
      files.push({ source: file, relative: file.slice(root.length + 1) })
    }
  }
  return files
}

function verifyDatabase(path) {
  if (!existsSync(path)) return { path, present: false }
  const db = new BetterSqlite3(path, { readonly: true })
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check ?? 'unknown'
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => row.name)
    const counts = {}
    for (const [table, key] of [
      ['memory_entries', 'legacyEntries'],
      ['memory_revisions', 'legacyRevisions'],
      ['long_term_memory', 'longTerm'],
      ['short_term_memory', 'shortTerm'],
      ['memory_operation_log', 'operations'],
    ]) {
      if (!tables.includes(table)) continue
      counts[key] = Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n)
    }
    return { path, present: true, integrity, tables: tables.length, counts }
  } finally {
    db.close()
  }
}

function runBackup() {
  if (!existsSync(dataDir)) throw new Error(`数据目录不存在: ${dataDir}`)
  mkdirSync(out, { recursive: true })
  const entries = collectEntries(dataDir)
  if (entries.length === 0) throw new Error(`数据目录没有可备份内容: ${dataDir}`)
  const manifestFiles = []
  for (const entry of entries) {
    const target = join(out, entry.relative)
    mkdirSync(dirname(target), { recursive: true })
    cpSync(entry.source, target)
    manifestFiles.push({
      path: entry.relative,
      size: statSync(target).size,
      sha256: sha256File(target),
    })
  }
  const manifest = {
    kind: 'memory-core-backup',
    createdAt: new Date().toISOString(),
    dataDir,
    out,
    files: manifestFiles,
    databases: DB_FILES.map((name) => verifyDatabase(join(out, name))),
  }
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  console.log(
    JSON.stringify(
      { mode: 'backup', out, files: manifestFiles.length, databases: manifest.databases },
      null,
      2,
    ),
  )
}

function runVerify(dir) {
  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(manifestPath)) throw new Error(`备份清单不存在: ${manifestPath}`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const mismatches = []
  for (const file of manifest.files) {
    const path = join(dir, file.path)
    if (!existsSync(path)) {
      mismatches.push({ path: file.path, reason: 'missing' })
      continue
    }
    const hash = sha256File(path)
    if (hash !== file.sha256) mismatches.push({ path: file.path, reason: 'sha256' })
  }
  const databases = DB_FILES.map((name) => verifyDatabase(join(dir, name))).filter(
    (item) => item.present,
  )
  const ok =
    mismatches.length === 0 && databases.every((item) => item.integrity === 'ok')
  console.log(JSON.stringify({ mode: 'verify', dir, ok, mismatches, databases }, null, 2))
  if (!ok) process.exitCode = 1
}

function runRestore(dir) {
  if (!confirm) {
    throw new Error('恢复会覆盖当前数据目录，必须显式加 --confirm（会先把当前数据移到 pre-restore 备份）')
  }
  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(manifestPath)) throw new Error(`备份清单不存在: ${manifestPath}`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const aside = join(dataDir, 'backups', `pre-restore-${stamp()}`)
  mkdirSync(aside, { recursive: true })
  const moved = []
  const targetPaths = new Set(manifest.files.map((file) => join(dataDir, file.path)))
  // 清理恢复目标数据库残留的 -wal / -shm，防止旧 WAL 重放到新恢复的主库上导致损坏。
  for (const file of manifest.files) {
    if (file.path.endsWith('.db')) {
      targetPaths.add(join(dataDir, `${file.path}-wal`))
      targetPaths.add(join(dataDir, `${file.path}-shm`))
    }
  }
  for (const target of targetPaths) {
    if (!existsSync(target)) continue
    const relative = target.slice(dataDir.length + 1)
    const backup = join(aside, relative)
    mkdirSync(dirname(backup), { recursive: true })
    renameSync(target, backup)
    moved.push(relative)
  }
  for (const file of manifest.files) {
    const source = join(dir, file.path)
    const target = join(dataDir, file.path)
    mkdirSync(dirname(target), { recursive: true })
    cpSync(source, target)
  }
  const databases = DB_FILES.map((name) => verifyDatabase(join(dataDir, name))).filter(
    (item) => item.present,
  )
  console.log(
    JSON.stringify(
      {
        mode: 'restore',
        from: resolve(dir),
        dataDir,
        movedAsideTo: aside,
        restoredFiles: manifest.files.length,
        moved,
        databases,
      },
      null,
      2,
    ),
  )
}

if (verifyDir) runVerify(resolve(verifyDir))
else if (restoreDir) runRestore(resolve(restoreDir))
else runBackup()
