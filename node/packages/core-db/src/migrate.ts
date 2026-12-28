import type BetterSqlite3 from 'better-sqlite3'
import { readFileSync } from 'node:fs'

export function readSchemaFile(path: string): string {
  return readFileSync(path, 'utf8')
}

export function applySchema(sqlite: BetterSqlite3.Database, ddl: string): void {
  sqlite.exec(ddl)
}

/**
 * 幂等增量建表/建索引：对存量老库升级时自动补齐缺失的新表与索引，避免升级后报 no such table。
 */
export function ensureSchemaTables(sqlite: BetterSqlite3.Database, ddl: string): void {
  const idempotent = ddl
    .replace(/\bCREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)/gi, 'CREATE TABLE IF NOT EXISTS ')
    .replace(
      /\bCREATE\s+(UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS\b)/gi,
      (_match, unique?: string) => `CREATE ${unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS `,
    )
  sqlite.exec(idempotent)
}

export function listTables(sqlite: BetterSqlite3.Database): string[] {
  const rows = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>
  return rows.map((row) => row.name)
}

export function countTables(sqlite: BetterSqlite3.Database): number {
  return listTables(sqlite).length
}

export function tableColumns(sqlite: BetterSqlite3.Database, table: string): string[] {
  const rows = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return rows.map((row) => row.name)
}

export function hasTable(sqlite: BetterSqlite3.Database, table: string): boolean {
  const row = sqlite
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { present?: number } | undefined
  return Boolean(row?.present)
}

/** 旧库增量补列：CREATE TABLE IF NOT EXISTS 不会给已存在的表加列。 */
export function ensureColumns(
  sqlite: BetterSqlite3.Database,
  table: string,
  columns: Array<[string, string]>,
): string[] {
  if (!hasTable(sqlite, table)) return []
  const existing = new Set(tableColumns(sqlite, table))
  const added: string[] = []
  for (const [name, type] of columns) {
    if (existing.has(name)) continue
    sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`)
    added.push(name)
  }
  return added
}

/** 会话级选择（服务器/技能/MCP）在 Python 之后新增的列。 */
export function migrateSessionSettings(sqlite: BetterSqlite3.Database): string[] {
  return ensureColumns(sqlite, 'sessions', [
    ['project_alias', 'VARCHAR(128)'],
    ['project_aliases', 'TEXT'],
    ['skill_item_ids', 'TEXT'],
    ['mcp_server_ids', 'TEXT'],
  ])
}

/** 监控采样开关、默认权限模式与出站代理配置补齐到 app_settings。 */
export function migrateOpsMonitoring(sqlite: BetterSqlite3.Database): string[] {
  return ensureColumns(sqlite, 'app_settings', [
    ['ops_monitoring_enabled', 'INTEGER NOT NULL DEFAULT 0'],
    ['default_permission_mode', "VARCHAR(16) NOT NULL DEFAULT 'auto'"],
    ['proxy_mode', "VARCHAR(16) NOT NULL DEFAULT 'direct'"],
    ['proxy_url', 'VARCHAR(500)'],
    ['proxy_username', 'VARCHAR(200)'],
    ['proxy_no_proxy', 'TEXT'],
  ])
}

/** 模型服务商独立代理模式：inherit（跟随全局）/ direct（直连）/ proxy（强制走代理）。 */
export function migrateModelProviderProxy(sqlite: BetterSqlite3.Database): string[] {
  return ensureColumns(sqlite, 'model_providers', [
    ['proxy_mode', "VARCHAR(16) NOT NULL DEFAULT 'inherit'"],
  ])
}

/**
 * 一次性把旧默认值 system 迁移到新语义：
 * - 已保存手动代理地址（proxy_url 非空）的旧配置视为「手动代理」；
 * - 其余旧默认 system 视为「直连」，不再隐式继承启动 shell 的代理环境变量。
 * 通过 app_state 标记保证只执行一次，之后用户显式选择「跟随系统」不会被覆盖。
 */
export function migrateProxyDefaults(sqlite: BetterSqlite3.Database): string[] {
  if (!hasTable(sqlite, 'app_settings')) return []
  if (!hasTable(sqlite, 'app_state')) return []
  const marker = sqlite
    .prepare('SELECT 1 AS present FROM app_state WHERE key = ?')
    .get('proxy_defaults_v1') as { present?: number } | undefined
  if (marker?.present) return []
  const changes: string[] = []
  const toCustom = sqlite
    .prepare(
      "UPDATE app_settings SET proxy_mode = 'custom' WHERE proxy_mode = 'system' AND proxy_url IS NOT NULL AND TRIM(proxy_url) <> ''",
    )
    .run().changes
  if (toCustom > 0) changes.push(`proxy_system_to_custom:${toCustom}`)
  const toDirect = sqlite
    .prepare("UPDATE app_settings SET proxy_mode = 'direct' WHERE proxy_mode = 'system'")
    .run().changes
  if (toDirect > 0) changes.push(`proxy_system_to_direct:${toDirect}`)
  sqlite
    .prepare(
      "INSERT OR REPLACE INTO app_state (key, value_json, updated_at) VALUES (?, ?, datetime('now'))",
    )
    .run('proxy_defaults_v1', JSON.stringify({ changes }))
  return changes
}

/** Wiki 版本保存结构化事实与来源快照，回滚时不再只剩 Markdown。 */
export function migrateWikiVersionStructuredColumns(sqlite: BetterSqlite3.Database): string[] {
  return ensureColumns(sqlite, 'wiki_versions', [
    ['content_json', 'TEXT'],
    ['source_json', 'TEXT'],
  ])
}

/** 命令规则组：自然语言草稿一次保存多条规则，可整组启停。 */
export function migrateCommandPolicyGroups(sqlite: BetterSqlite3.Database): string[] {
  return ensureColumns(sqlite, 'command_policy_rules', [
    ['group_id', 'VARCHAR(36)'],
    ['group_name', 'VARCHAR(100)'],
  ])
}

/** 记忆条目元数据：标题、召回场景、关键词、来源与最近使用时间。 */
export function migrateMemoryMetadata(sqlite: BetterSqlite3.Database): string[] {
  return ensureColumns(sqlite, 'memory_entries', [
    ['title', 'VARCHAR(200)'],
    ['usage_scenario', 'TEXT'],
    ['keywords', 'TEXT'],
    ['source', 'VARCHAR(16)'],
    ['last_used_at', 'DATETIME'],
  ])
}

const MEMORY_FTS_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS memory_entry_fts USING fts5(
  entry_id UNINDEXED, workspace_id UNINDEXED, title, entity, predicate, keywords,
  usage_scenario, content, tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS memory_entries_fts_ai AFTER INSERT ON memory_entries BEGIN
  INSERT INTO memory_entry_fts(entry_id, workspace_id, title, entity, predicate, keywords, usage_scenario, content)
  VALUES (NEW.id, NEW.workspace_id, coalesce(NEW.title, ''), NEW.entity, NEW.predicate, coalesce(NEW.keywords, ''), coalesce(NEW.usage_scenario, ''), '');
END;
CREATE TRIGGER IF NOT EXISTS memory_entries_fts_au AFTER UPDATE ON memory_entries BEGIN
  DELETE FROM memory_entry_fts WHERE entry_id = NEW.id;
  INSERT INTO memory_entry_fts(entry_id, workspace_id, title, entity, predicate, keywords, usage_scenario, content)
  SELECT e.id, e.workspace_id, coalesce(e.title, ''), e.entity, e.predicate, coalesce(e.keywords, ''), coalesce(e.usage_scenario, ''),
    CASE WHEN json_valid(r.content) THEN coalesce(json_extract(r.content, '$.value'), '') ELSE coalesce(r.content, '') END
  FROM memory_entries e LEFT JOIN memory_revisions r ON r.id = e.current_revision_id
  WHERE e.id = NEW.id AND e.status != 'forgotten';
END;
CREATE TRIGGER IF NOT EXISTS memory_entries_fts_ad AFTER DELETE ON memory_entries BEGIN
  DELETE FROM memory_entry_fts WHERE entry_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS memory_revisions_fts_ai AFTER INSERT ON memory_revisions BEGIN
  DELETE FROM memory_entry_fts WHERE entry_id = NEW.entry_id;
  INSERT INTO memory_entry_fts(entry_id, workspace_id, title, entity, predicate, keywords, usage_scenario, content)
  SELECT e.id, e.workspace_id, coalesce(e.title, ''), e.entity, e.predicate, coalesce(e.keywords, ''), coalesce(e.usage_scenario, ''),
    CASE WHEN json_valid(r.content) THEN coalesce(json_extract(r.content, '$.value'), '') ELSE coalesce(r.content, '') END
  FROM memory_entries e LEFT JOIN memory_revisions r ON r.id = e.current_revision_id
  WHERE e.id = NEW.entry_id AND e.status != 'forgotten';
END;
CREATE TRIGGER IF NOT EXISTS memory_revisions_fts_au AFTER UPDATE OF content ON memory_revisions BEGIN
  DELETE FROM memory_entry_fts WHERE entry_id = NEW.entry_id;
  INSERT INTO memory_entry_fts(entry_id, workspace_id, title, entity, predicate, keywords, usage_scenario, content)
  SELECT e.id, e.workspace_id, coalesce(e.title, ''), e.entity, e.predicate, coalesce(e.keywords, ''), coalesce(e.usage_scenario, ''),
    CASE WHEN json_valid(r.content) THEN coalesce(json_extract(r.content, '$.value'), '') ELSE coalesce(r.content, '') END
  FROM memory_entries e LEFT JOIN memory_revisions r ON r.id = e.current_revision_id
  WHERE e.id = NEW.entry_id AND e.status != 'forgotten';
END;
`

/** 已下线功能：按工具审批从未接入运行时判定，随功能下线删除其配置表。 */
export function migrateRetiredFeatures(sqlite: BetterSqlite3.Database): string[] {
  const retired: string[] = []
  if (hasTable(sqlite, 'tool_policies')) {
    sqlite.exec('DROP TABLE tool_policies')
    retired.push('tool_policies')
  }
  // AI 手册下线：只归档模型生成的页面（content_json.ai = true），保留内容与版本，人工页面不受影响。
  if (hasTable(sqlite, 'wiki_pages')) {
    const archived = sqlite
      .prepare(
        `UPDATE wiki_pages
            SET content_json = json_set(content_json, '$.archivedAt', datetime('now')),
                updated_at = datetime('now')
          WHERE json_valid(content_json)
            AND json_extract(content_json, '$.ai') = 1
            AND json_extract(content_json, '$.archivedAt') IS NULL`,
      )
      .run().changes
    if (archived > 0) retired.push(`ai_wiki_pages:${archived}`)
  }
  return retired
}

/** 记忆全文索引：旧库补建 FTS5 表、触发器并全量回填。 */
export function migrateMemorySearch(sqlite: BetterSqlite3.Database): number {
  if (!hasTable(sqlite, 'memory_entries')) return 0
  sqlite.exec(MEMORY_FTS_DDL)
  sqlite.exec('DELETE FROM memory_entry_fts')
  sqlite.exec(`
    INSERT INTO memory_entry_fts(entry_id, workspace_id, title, entity, predicate, keywords, usage_scenario, content)
    SELECT e.id, e.workspace_id, coalesce(e.title, ''), e.entity, e.predicate,
      coalesce(e.keywords, ''), coalesce(e.usage_scenario, ''),
      CASE WHEN json_valid(r.content) THEN coalesce(json_extract(r.content, '$.value'), '') ELSE coalesce(r.content, '') END
    FROM memory_entries e
    LEFT JOIN memory_revisions r ON r.id = e.current_revision_id
    WHERE e.status != 'forgotten'
  `)
  return Number(
    (sqlite.prepare('SELECT count(*) AS n FROM memory_entry_fts').get() as { n: number } | undefined)?.n ??
      0,
  )
}
