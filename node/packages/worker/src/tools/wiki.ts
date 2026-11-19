import { refreshWikiForWorkspace } from '@ops-agent/core-app'
import { addNote, getPage, getRun, getSession, isPageArchived, listPages } from '@ops-agent/core-db'

import type { ToolDeps, ToolHandler } from './types'

export function wikiHandlers(deps: ToolDeps): Record<string, ToolHandler> {
  return {
    wiki_read: async (_tool, arguments_, { runId }) => {
      const run = runId ? getRun(deps.db, runId) : null
      const session = run ? getSession(deps.db, run.sessionId) : null
      const pageId = String(arguments_.page_id ?? '').trim()
      let page = pageId ? getPage(deps.db, pageId) : null
      if (page && isPageArchived(page)) page = null
      if (!page) {
        const workspaceId =
          String(arguments_.workspace_id ?? '').trim() || session?.workspaceId || ''
        if (!workspaceId) return { content: '缺少 workspace_id 或会话未绑定工作区', isError: true }
        const serverId = String(arguments_.server_id ?? '').trim()
        const category = String(arguments_.category ?? '').trim()
        page =
          listPages(deps.db, { workspaceId }).find(
            (item) =>
              (!serverId || (item.scopeType === 'server' && item.scopeId === serverId)) &&
              (!category || item.category === category),
          ) ?? null
      }
      if (!page) return { content: 'Wiki 页面不存在', isError: true }
      return {
        content: `[Wiki ${page.id} · ${page.title} · ${page.category}]\n${page.contentMd}`,
      }
    },
    wiki_note_add: async (_tool, arguments_) => {
      const pageId = String(arguments_.page_id ?? '').trim()
      const content = String(arguments_.content_md ?? '').trim()
      if (!pageId || !content) return { content: 'page_id/content_md 不能为空', isError: true }
      const note = addNote(deps.db, pageId, { content, updatedBy: 'agent' })
      if (!note) return { content: 'Wiki 页面不存在', isError: true }
      return {
        content: JSON.stringify({ page_id: pageId, note_id: note.id, updated_at: note.updatedAt }),
      }
    },
    wiki_refresh: async (_tool, arguments_, { runId }) => {
      const run = runId ? getRun(deps.db, runId) : null
      const session = run ? getSession(deps.db, run.sessionId) : null
      const workspaceId =
        String(arguments_.workspace_id ?? '').trim() || session?.workspaceId || ''
      if (!workspaceId) return { content: '缺少 workspace_id 或会话未绑定工作区', isError: true }
      const serverId = String(arguments_.server_id ?? '').trim()
      try {
        if (serverId && deps.scanWorkspace) {
          const result = await deps.scanWorkspace({
            workspaceId,
            servers: [serverId],
          })
          return {
            content: JSON.stringify({
              job_id: result.id ?? null,
              status: result.status ?? 'succeeded',
            }),
          }
        }
        const result = refreshWikiForWorkspace(deps.db, {
          workspaceId,
          serverIds: serverId ? [serverId] : [],
        })
        return { content: JSON.stringify({ status: 'succeeded', ...result }) }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
        }
      }
    },
  }
}
