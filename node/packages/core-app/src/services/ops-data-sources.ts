import {
  getDataSource,
  listDataSources,
  listQueryExecutions,
  type DataSourceRow,
  type OpsDatabase,
  type QueryExecutionRow,
} from '@ops-agent/core-db'

export interface OpsDataSourcesService {
  list(workspaceId?: string): DataSourceRow[]
  get(sourceId: string): DataSourceRow | null
  executions(sourceId: string, filter?: { limit?: number }): QueryExecutionRow[]
}

/**
 * 数据源读服务：按工作区列表、按 id 详情、按数据源列查询执行记录。
 */
export function createOpsDataSourcesService(db: OpsDatabase): OpsDataSourcesService {
  return {
    list(workspaceId) {
      return listDataSources(db, workspaceId ? { workspaceId } : {})
    },
    get(sourceId) {
      return getDataSource(db, sourceId)
    },
    executions(sourceId, filter = {}) {
      return listQueryExecutions(db, sourceId, filter)
    },
  }
}

const DATA_SOURCE_KIND_LABELS: Record<string, string> = {
  postgres: 'PostgreSQL',
  mysql: 'MySQL',
  sqlite: 'SQLite',
  redis: 'Redis',
}

/** 对齐前端 OpsDataSourceInfo：snake_case + kind_label + password_set。 */
export function dataSourceView(row: DataSourceRow): Record<string, unknown> {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    kind_label: DATA_SOURCE_KIND_LABELS[row.kind] ?? row.kind,
    endpoint: row.endpoint,
    port: row.port,
    database: row.database,
    username: row.username,
    options: row.options ?? {},
    workspace_id: row.workspaceId,
    server_id: row.serverId,
    enabled: Boolean(row.enabled),
    read_only: Boolean(row.readOnly),
    password_set: Boolean(row.passwordCiphertext),
    created_at: row.createdAt ?? null,
    updated_at: row.updatedAt ?? null,
  }
}
