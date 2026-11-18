/** 工作区视图：HTTP 路由与 RPC 通道共用，避免两条通道返回不同字段。 */
export function workspaceView(row: any, sessionCount: number | null = null) {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    folders: row.folders ?? [],
    instructions: row.instructions ?? null,
    icon: row.icon ?? null,
    color: row.color ?? null,
    index_enabled: Boolean(row.indexEnabled),
    enabled: Boolean(row.enabled),
    sort_order: Number(row.sortOrder ?? 0),
    retrieval_revision: Number(row.retrievalRevision ?? 0),
    archived_at: row.archivedAt ?? null,
    session_count: sessionCount,
    created_at: row.createdAt ?? null,
    updated_at: row.updatedAt ?? null,
  }
}
