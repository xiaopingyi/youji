import { copyFileSync, existsSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'

import {
  MemoryCore,
  applyLegacyMigration,
  loadLegacySnapshot,
  watchMirror,
  type MigrationReport,
  type MirrorWatcherHandle,
  type SqliteLike,
} from '@ops-agent/memory-core'
import { OpsMemoryRuntime, defaultOpsContext } from '@ops-agent/memory-ops-adapter'

export interface MemoryServiceOptions {
  /** app.db 路径；memory.db 默认与它同目录。 */
  databasePath: string
  memoryPath?: string
  mirrorRoot?: string | null
  tenantId?: string
  userId?: string
  agentId?: string
  /** 租户删除等危险操作；默认按环境变量 OPS_AGENT_MEMORY_ADMIN 判定。 */
  admin?: boolean
}

let runtime: OpsMemoryRuntime | null = null
let core: MemoryCore | null = null
let configuredPath: string | null = null
let mirrorWatcher: MirrorWatcherHandle | null = null

export function resolveMemoryDatabasePath(opsDatabasePath: string): string {
  const explicit = process.env.OPS_AGENT_MEMORY_DB?.trim()
  if (explicit) return resolve(explicit)
  if (opsDatabasePath === ':memory:') return ':memory:'
  return join(dirname(resolve(opsDatabasePath)), 'memory.db')
}

function resolveMirrorRoot(databasePath: string): string | null {
  const explicit = process.env.OPS_AGENT_MEMORY_MIRROR_DIR?.trim()
  if (explicit) return resolve(explicit)
  if (databasePath === ':memory:') return null
  return join(dirname(resolve(databasePath)), 'memory')
}

/** 由服务端入口显式配置，避免模块内隐式单例在测试中落盘。 */
export function configureMemoryRuntime(options: MemoryServiceOptions): OpsMemoryRuntime {
  closeMemoryRuntime()
  const memoryPath = options.memoryPath ?? resolveMemoryDatabasePath(options.databasePath)
  const mirrorRoot = options.mirrorRoot ?? resolveMirrorRoot(options.databasePath)
  core = MemoryCore.open(memoryPath, { defaultMirrorRoot: mirrorRoot })
  const base = defaultOpsContext()
  runtime = new OpsMemoryRuntime(
    core,
    {
      tenantId: options.tenantId ?? base.tenantId,
      userId: options.userId ?? base.userId,
      agentId: options.agentId ?? base.agentId,
      permissions: {
        read: true,
        write: true,
        admin:
          options.admin ?? /^(1|true|yes|on)$/i.test(process.env.OPS_AGENT_MEMORY_ADMIN ?? ''),
      },
    },
    { mirrorRoot },
  )
  configuredPath = memoryPath
  if (/^(1|true|yes|on)$/i.test(process.env.OPS_AGENT_MEMORY_WATCH ?? '') && mirrorRoot) {
    mirrorWatcher = watchMirror(core.sqlite, runtime.ctx, {
      defaultRoot: mirrorRoot,
      onError: (error) => console.warn('[memory] 镜像监听失败', error),
    })
  }
  return runtime
}

export function getMemoryRuntime(): OpsMemoryRuntime | null {
  return runtime
}

export function getMemoryCore(): MemoryCore | null {
  return core
}

export function getMemoryPath(): string | null {
  return configuredPath
}

export function closeMemoryRuntime(): void {
  mirrorWatcher?.close()
  mirrorWatcher = null
  runtime = null
  core?.close()
  core = null
  configuredPath = null
}

/**
 * 把旧 memory_entries 中尚未进入 memory.db 的条目导入一次（按 legacy 映射幂等）。
 * 旧表已停写，导入完成后再次启动不会有新增；写入前先备份 memory.db。
 */
export function importLegacyMemories(appSqlite: SqliteLike): MigrationReport | null {
  if (!runtime || !core) return null
  const hasTable = appSqlite
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'memory_entries'")
    .get() as { present?: number } | undefined
  if (!hasTable?.present) return null
  const legacyIds = (appSqlite.prepare('SELECT id FROM memory_entries').all() as Array<{ id: string }>).map(
    (row) => String(row.id),
  )
  if (legacyIds.length === 0) return null
  const known = new Set<string>()
  for (const sql of [
    "SELECT legacy_id AS id FROM memory_legacy_map WHERE legacy_table = 'memory_entries'",
    'SELECT legacy_id AS id FROM long_term_memory WHERE legacy_id IS NOT NULL',
    'SELECT legacy_id AS id FROM short_term_memory WHERE legacy_id IS NOT NULL',
  ]) {
    for (const row of core.sqlite.prepare(sql).all() as Array<{ id: string }>) known.add(String(row.id))
  }
  if (legacyIds.every((id) => known.has(id))) return null
  if (configuredPath && configuredPath !== ':memory:' && existsSync(configuredPath)) {
    try {
      core.sqlite.pragma('wal_checkpoint(TRUNCATE)')
    } catch {
      // WAL checkpoint 失败时不阻断备份，但尽量先落盘。
    }
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').replace(/\..+$/, '')
    copyFileSync(configuredPath, `${configuredPath}.pre-legacy-import-${stamp}`)
  }
  const report = applyLegacyMigration(core.sqlite, runtime.ctx, loadLegacySnapshot(appSqlite))
  core.rebuildIndexes(runtime.ctx)
  return report
}
