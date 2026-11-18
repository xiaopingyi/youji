import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** 与 Python `core/storage.py` 对齐：仅本地 SQLite，PostgreSQL 明确拒绝。 */

export const POSTGRES_DISABLED_MESSAGE =
  '当前版本仅支持 SQLite：PostgreSQL 模式已冻结。如需多人共用一个后端，请先实现服务端 + 同步服务，再评估服务端数据库选型。'

export interface StorageTarget {
  databasePath: string
  mode: 'local' | 'auto'
  url: string | null
}

export function resolveStorageTarget(
  env: NodeJS.ProcessEnv = process.env,
  options: { defaultPath?: string } = {},
): StorageTarget {
  const mode =
    String(env.OPS_AGENT_STORAGE ?? 'auto')
      .trim()
      .toLowerCase() || 'auto'
  const url = String(env.OPS_AGENT_DATABASE_URL ?? '').trim() || null
  if (mode === 'postgres' || (url ?? '').startsWith('postgresql')) {
    throw new Error(POSTGRES_DISABLED_MESSAGE)
  }
  if (mode !== 'local' && mode !== 'auto') {
    throw new Error('OPS_AGENT_STORAGE 只能是 local 或 auto（PostgreSQL 已冻结）')
  }
  if (env.OPS_AGENT_DB?.trim()) {
    return { databasePath: resolve(env.OPS_AGENT_DB.trim()), mode, url }
  }
  if (mode === 'auto' && url) {
    if (!url.startsWith('sqlite:///')) {
      throw new Error('无法识别的数据库连接串，请使用 sqlite:/// 本地数据库')
    }
    return { databasePath: url.slice('sqlite:///'.length), mode, url }
  }
  const fallback =
    options.defaultPath ??
    join(env.OPS_AGENT_DATA_DIR?.trim() || join(homedir(), '.ops-agent'), 'ops-agent.db')
  return { databasePath: fallback, mode, url }
}
