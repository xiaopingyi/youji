import {
  addNote,
  createPage,
  createVersion,
  findingInstances,
  getPage,
  getVersion,
  listNotes,
  listPages,
  listResults,
  updatePage,
  wikiVersions,
  type FindingRow,
  type OpsDatabase,
  type WikiPageRow,
} from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'
import { and, eq } from 'drizzle-orm'

/**
 * RPC 批次 A：ops.wiki.pages 四动作与 ops.findings.get。manifest 的 http 与 operation 名漂移
 * （list→export、update→note、create→pin），故带 version 走版本动作，带 content_md 走备注。
 */
function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}
function requireText(value: unknown, field: string): string {
  const out = text(value)
  if (!out) throw new RpcError('invalid_argument', `${field}不能为空`)
  return out
}
function parseVersion(value: unknown): number {
  const version = Number(value)
  if (!Number.isInteger(version) || version < 1)
    throw new RpcError('invalid_argument', 'version 必须为正整数')
  return version
}
export function createRpcBatchAServices(
  db: OpsDatabase,
): Record<string, Record<string, (payload: any) => unknown>> {
  function requirePage(pageId: string): WikiPageRow {
    const row = getPage(db, pageId)
    if (!row) throw new RpcError('not_found', 'Wiki 页面不存在')
    return row
  }
  function setPinned(pageId: string, version: number, pinned: boolean): void {
    db.transaction((tx) => {
      if (pinned)
        tx.update(wikiVersions).set({ pinned: false }).where(eq(wikiVersions.pageId, pageId)).run()
      tx.update(wikiVersions)
        .set({ pinned })
        .where(and(eq(wikiVersions.pageId, pageId), eq(wikiVersions.version, version)))
        .run()
    })
  }
  const pages: Record<string, (payload: any) => unknown> = {
    list(payload) {
      const pageId = text(payload?.page_id)
      if (!pageId) {
        return listPages(db, {
          workspaceId: text(payload?.workspace_id) || undefined,
          includeArchived: Boolean(payload?.include_archived),
        })
      }
      // manifest 把 list 指到 GET /pages/{page_id}/export：正文后附人工备注。
      const page = requirePage(pageId)
      const note = listNotes(db, pageId)[0]
      const suffix = note?.contentMd ? `\n\n## 人工备注\n\n${note.contentMd}` : ''
      return { pageId, contentMd: `${page.contentMd}${suffix}` }
    },
    update(payload) {
      const pageId = requireText(payload?.page_id, 'page_id ')
      requirePage(pageId)
      // manifest 指到 PUT /pages/{page_id}/note：更新人工备注。
      if (payload?.content_md !== undefined || payload?.note_md !== undefined) {
        return addNote(db, pageId, {
          content: String(payload?.content_md ?? payload?.note_md ?? ''),
          updatedBy: text(payload?.updated_by) || undefined,
        })
      }
      const row = updatePage(db, pageId, {
        ...(payload?.title !== undefined ? { title: String(payload.title) } : {}),
        ...(payload?.content !== undefined ? { content: String(payload.content) } : {}),
        ...(payload?.category !== undefined ? { category: String(payload.category) } : {}),
      })
      if (!row) throw new RpcError('not_found', 'Wiki 页面不存在')
      return row
    },
    create(payload) {
      const pageId = text(payload?.page_id)
      // manifest 指到 POST /pages/{page_id}/versions/{version}/pin。
      if (pageId && payload?.version !== undefined) {
        const version = parseVersion(payload.version)
        requirePage(pageId)
        if (!getVersion(db, pageId, version)) throw new RpcError('not_found', 'Wiki 版本不存在')
        setPinned(pageId, version, payload?.pinned === undefined ? true : Boolean(payload.pinned))
        return getVersion(db, pageId, version)
      }
      return createPage(db, {
        workspaceId: requireText(payload?.workspace_id, 'workspace_id '),
        title: requireText(payload?.title, '标题'),
        content: typeof payload?.content === 'string' ? payload.content : '',
        category: text(payload?.category) || undefined,
        scopeType: text(payload?.scope_type) || undefined,
        scopeId: text(payload?.scope_id) || undefined,
      })
    },
    rollback(payload) {
      const pageId = requireText(payload?.page_id, 'page_id ')
      const version = parseVersion(payload?.version)
      const page = requirePage(pageId)
      const target = getVersion(db, pageId, version)
      if (!target) throw new RpcError('not_found', 'Wiki 版本不存在')
      if (target.contentHash !== page.contentHash) {
        createVersion(db, pageId, {
          title: page.title,
          content: target.contentMd,
          ...(target.contentJson ? { contentJson: target.contentJson as Record<string, unknown> } : {}),
          ...(target.sourceJson ? { sourceJson: target.sourceJson as Record<string, unknown> } : {}),
          changeKind: 'rollback',
        })
      }
      return getPage(db, pageId) ?? page
    },
  }
  const findings: Record<string, (payload: any) => unknown> = {
    get(payload) {
      const findingId = requireText(payload?.finding_id, 'finding_id ')
      const row = db
        .select()
        .from(findingInstances)
        .where(eq(findingInstances.id, findingId))
        .get() as FindingRow | undefined
      if (!row) throw new RpcError('not_found', '隐患不存在')
      return {
        finding: row,
        results: listResults(db, { ruleId: row.ruleId, host: row.serverId, limit: 20 }),
      }
    },
  }

  return { 'ops.wiki.pages': pages, 'ops.findings': findings }
}
