import {
  addNote,
  createPage,
  createVersion,
  getPage,
  getVersion,
  getWorkspace,
  updatePage,
  wikiChunks,
  wikiNotes,
  wikiPages,
  wikiVersions,
  type AddWikiNoteInput,
  type CreateWikiPageInput,
  type CreateWikiVersionInput,
  type OpsDatabase,
  type UpdateWikiPagePatch,
  type WikiNoteRow,
  type WikiPageRow,
  type WikiVersionRow,
} from '@ops-agent/core-db'
import { and, eq } from 'drizzle-orm'

/**
 * 运维 Wiki 写 Service（RPC Goal R1）。
 *
 * 只编排写路径：pages / notes / versions。读写分层与只读 Service（ops-wiki.ts）
 * 保持一致，检索（search）已由只读 Service 提供，这里刻意不重复实现。
 * 校验与事务语义沿用 core-db 仓储，本层只补：行缺失统一为带 statusCode 的 404。
 */
export interface OpsWikiWriteService {
  pages: {
    create(input: CreateWikiPageInput): WikiPageRow
    update(pageId: string, patch: UpdateWikiPagePatch): WikiPageRow
    remove(pageId: string): { id: string; deleted: true }
  }
  notes: {
    add(pageId: string, input: AddWikiNoteInput): WikiNoteRow
  }
  versions: {
    create(pageId: string, input: CreateWikiVersionInput): WikiVersionRow
    pin(pageId: string, version: number): WikiVersionRow
  }
}

function notFound(message: string): Error {
  const error = new Error(message)
  ;(error as { statusCode?: number }).statusCode = 404
  return error
}

export function createOpsWikiWriteService(db: OpsDatabase): OpsWikiWriteService {
  function requireWorkspace(workspaceId: string): void {
    if (!getWorkspace(db, workspaceId)) throw notFound('工作区不存在')
  }

  function requirePage(pageId: string): WikiPageRow {
    const row = getPage(db, pageId)
    if (!row) throw notFound('Wiki 页面不存在')
    return row
  }

  return {
    pages: {
      create(input) {
        requireWorkspace(input.workspaceId)
        return createPage(db, input)
      },
      update(pageId, patch) {
        requirePage(pageId)
        const row = updatePage(db, pageId, patch)
        if (!row) throw notFound('Wiki 页面不存在')
        return row
      },
      remove(pageId) {
        requirePage(pageId)
        // wiki_notes / wiki_versions 未声明外键级联，显式清理避免遗留孤儿行。
        db.transaction((tx) => {
          tx.delete(wikiChunks).where(eq(wikiChunks.pageId, pageId)).run()
          tx.delete(wikiNotes).where(eq(wikiNotes.pageId, pageId)).run()
          tx.delete(wikiVersions).where(eq(wikiVersions.pageId, pageId)).run()
          tx.delete(wikiPages).where(eq(wikiPages.id, pageId)).run()
        })
        return { id: pageId, deleted: true }
      },
    },
    notes: {
      add(pageId, input) {
        requirePage(pageId)
        const row = addNote(db, pageId, input)
        if (!row) throw notFound('Wiki 页面不存在')
        return row
      },
    },
    versions: {
      create(pageId, input) {
        requirePage(pageId)
        const row = createVersion(db, pageId, input)
        if (!row) throw notFound('Wiki 页面不存在')
        return row
      },
      /**
       * 仓储层无 pin 函数，这里用 wiki_versions.pinned 直接落库：
       * 先把该页面其余版本置为未固定，再把目标 version 置为固定（每页单一 pin）。
       */
      pin(pageId, version) {
        requirePage(pageId)
        if (!getVersion(db, pageId, version)) throw notFound('Wiki 版本不存在')
        db.transaction((tx) => {
          tx.update(wikiVersions)
            .set({ pinned: false })
            .where(eq(wikiVersions.pageId, pageId))
            .run()
          tx.update(wikiVersions)
            .set({ pinned: true })
            .where(and(eq(wikiVersions.pageId, pageId), eq(wikiVersions.version, version)))
            .run()
        })
        const pinned = getVersion(db, pageId, version)
        if (!pinned) throw notFound('Wiki 版本不存在')
        return pinned
      },
    },
  }
}
