import BetterSqlite3 from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import { MemoryCoreError } from './errors'
import { nowIso } from './ids'
import { seedDefaultMemoryConfig } from './rules'
import { MEMORY_SCHEMA_SQL } from './schema'
import { MEMORY_SCHEMA_VERSION, type MemoryContext } from './types'

export interface MemoryDatabase {
  sqlite: BetterSqlite3.Database
  path: string
}

export type SqliteLike = BetterSqlite3.Database

/**
 * 打开/初始化 memory.db。DDL 全部 IF NOT EXISTS，重复执行幂等；
 * memory_schema_migrations 记录版本，后续迁移按版本追加。
 */
export function openMemoryDatabase(path: string): MemoryDatabase {
  if (path !== ':memory:') {
    mkdirSync(dirname(resolve(path)), { recursive: true })
  }
  const sqlite = new BetterSqlite3(path)
  sqlite.pragma('journal_mode = WAL')
  sqlite.pragma('foreign_keys = ON')
  sqlite.pragma('busy_timeout = 5000')
  sqlite.pragma('synchronous = NORMAL')
  applyMemorySchema(sqlite, path)
  return { sqlite, path }
}

function columnNames(sqlite: SqliteLike, table: string): Set<string> {
  const rows = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return new Set(rows.map((row) => String(row.name)))
}

function ensureColumn(
  sqlite: SqliteLike,
  table: string,
  name: string,
  ddl: string,
  applied: string[],
): void {
  if (!columnNames(sqlite, table).has(name)) {
    sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)
    applied.push(`${table}.${name}`)
  }
}

/** v2：短期 completeness_state 枚举 + 长期 timeliness 有效期档位。 */
function migrateV2(sqlite: SqliteLike, applied: string[]): void {
  ensureColumn(
    sqlite,
    'short_term_memory',
    'completeness_state',
    "completeness_state TEXT NOT NULL DEFAULT 'unknown' CHECK (completeness_state IN ('completed', 'partial', 'failed', 'unknown'))",
    applied,
  )
  ensureColumn(
    sqlite,
    'long_term_memory',
    'timeliness',
    "timeliness TEXT NOT NULL DEFAULT 'CAN_FORGET' CHECK (timeliness IN ('CAN_FORGET', 'SHORT', 'MEDIUM', 'LONG', 'FOREVER'))",
    applied,
  )
  sqlite.exec(`
    UPDATE short_term_memory SET completeness_state = CASE
      WHEN completeness >= 0.99 THEN 'completed'
      WHEN completeness > 0 THEN 'partial'
      ELSE 'unknown'
    END
    WHERE completeness_state = 'unknown' AND completeness > 0
  `)
  // 已有 profile 也要切到 fact-only 自动抽取，不能只靠新库 seed。
  sqlite
    .prepare(
      `UPDATE memory_category_profile SET
         auto_extract = CASE WHEN group_code = 'fact' THEN 1 ELSE 0 END,
         updated_at = ?
       WHERE group_code != 'fact' OR auto_extract = 0`,
    )
    .run(nowIso())
}

export function applyMemorySchema(sqlite: SqliteLike, path = ':memory:'): string[] {
  sqlite.exec(MEMORY_SCHEMA_SQL)
  const applied: string[] = []
  const existing = sqlite
    .prepare('SELECT version FROM memory_schema_migrations')
    .all() as Array<{ version: number }>
  const versions = new Set(existing.map((row) => Number(row.version)))
  const record = sqlite.prepare(
    'INSERT INTO memory_schema_migrations (version, description, applied_at) VALUES (?, ?, ?)',
  )
  if (!versions.has(1)) {
    record.run(1, 'initial memory core schema', nowIso())
    applied.push('1')
  }
  if (!versions.has(2)) {
    migrateV2(sqlite, applied)
    record.run(2, 'semantic alignment: completeness_state/timeliness', nowIso())
    applied.push('2')
  }
  seedDefaultMemoryConfig(sqlite)
  return applied
}

export function tableExists(sqlite: SqliteLike, table: string): boolean {
  const row = sqlite
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { present?: number } | undefined
  return Boolean(row?.present)
}

export function assertContext(ctx: MemoryContext): MemoryContext {
  const tenantId = String(ctx?.tenantId ?? '').trim()
  const userId = String(ctx?.userId ?? '').trim()
  const agentId = String(ctx?.agentId ?? '').trim()
  if (!tenantId || !userId || !agentId) {
    throw new MemoryCoreError('validation', 'MemoryContext 需要 tenantId/userId/agentId')
  }
  return {
    tenantId,
    userId,
    agentId,
    scopes: ctx.scopes?.map((item) => String(item)).filter(Boolean),
    teams: ctx.teams?.map((item) => String(item)).filter(Boolean),
    permissions: ctx.permissions ?? {},
  }
}

export function hasPermission(ctx: MemoryContext, permission: 'read' | 'write' | 'admin'): boolean {
  return Boolean(ctx.permissions?.[permission])
}

export function transaction<T>(sqlite: SqliteLike, run: () => T): T {
  const wrapped = sqlite.transaction(run)
  return wrapped()
}
