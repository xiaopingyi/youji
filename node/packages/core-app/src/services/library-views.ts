import { latestLibraryVersion, type OpsDatabase } from '@ops-agent/core-db'

/** 对齐 Python 资源库列表：snake_case + latest_version，前端技能菜单依赖该字段。 */
export function libraryItemView(
  db: OpsDatabase,
  row: {
    id: string
    kind: string
    name: string
    description: string | null
    draftContent: string | null
    catalogKey: string | null
    permissions: unknown
    createdAt: string | null
    updatedAt: string | null
  },
): Record<string, unknown> {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    description: row.description,
    draft_content: row.draftContent ?? '',
    catalog_key: row.catalogKey,
    permissions: row.permissions ?? {},
    latest_version: latestLibraryVersion(db, row.id)?.version ?? null,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}
