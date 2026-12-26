import { readContextRefContent, redactHistoryText, type AgentTool } from '@ops-agent/core-agent'
import {
  createKnowledgeService,
  embedTexts,
  getOwnedMemory,
  resolveEmbeddingConfig,
  searchProjectMemories,
} from '@ops-agent/core-app'
import {
  getContextRef,
  getDocument,
  getDocumentChunk,
  getPage,
  getRun,
  getSession,
  getSessionEvent,
  isPageArchived,
  listChunks,
  listPages,
  listSessions,
  searchSessionEvents,
} from '@ops-agent/core-db'

import type { ToolDeps, ToolHandler } from './types'

export const CONTEXT_TOOLS: AgentTool[] = [
  {
    name: 'read_context_ref',
    description:
      '按 ref 读取被折叠/存档的工具结果原文，可分页。当上下文中的工具结果只显示预览或折叠提示时使用。',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: '上下文引用编号，例如 ctx_...' },
        offset: { type: 'integer', minimum: 0, description: '起始字符位置，默认 0' },
        max_chars: {
          type: 'integer',
          minimum: 500,
          maximum: 8000,
          description: '本次最多返回字符数，默认 6000',
        },
      },
      required: ['ref'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'search_project_context',
    description:
      '检索当前项目的共享资料：项目记忆、知识库文档、服务器 Wiki 和同项目其他会话的历史。当当前上下文缺少项目配置、历史决定或旧会话细节时使用。只读操作。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索问题或关键词' },
        types: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['memory', 'knowledge', 'wiki', 'history'],
          },
          description: '限定检索类型，默认全部',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: '最多返回几条，默认 6',
        },
      },
      required: ['query'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'read_context_source',
    description:
      '按来源 ID 读取项目资料的完整内容：历史事件、项目记忆版本、知识库块或 Wiki 页面。当 search_project_context 只返回片段时使用。只读操作。',
    parameters: {
      type: 'object',
      properties: {
        source_type: {
          type: 'string',
          enum: ['history', 'memory', 'knowledge', 'wiki'],
        },
        source_id: { type: 'string', description: '事件/记忆/知识块 ID' },
        revision_id: { type: 'string', description: '记忆版本 ID；省略时读取当前版本' },
        offset: { type: 'integer', minimum: 0 },
        max_chars: { type: 'integer', minimum: 500, maximum: 8000 },
      },
      required: ['source_type', 'source_id'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'search_session_history',
    description:
      '按关键词检索本会话较早的用户问题、回答和工具结果。当压缩摘要信息不足、需要找回之前排查细节时使用。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: '返回条数，默认 5',
        },
      },
      required: ['query'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'search_tools',
    description:
      '按关键词检索工具目录（内置、MCP、自定义工具）。当现有工具不够用时先调用它；匹配到的工具会在下一轮加入可用列表。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '能力关键词，例如 磁盘、日志、echo' },
        top_k: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: '最多返回几个工具，默认 5',
        },
      },
      required: ['query'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'wiki_read',
    description:
      '读取 Wiki 页面完整原文；可传 page_id，或 server_id + category。search_project_context 只返回摘要，需要完整部署/重启/配置信息时调用本工具。',
    parameters: {
      type: 'object',
      properties: {
        page_id: { type: 'string' },
        workspace_id: { type: 'string' },
        server_id: { type: 'string' },
        category: { type: 'string' },
      },
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'wiki_note_add',
    description: '给 Wiki 页面添加人工备注；备注与采集事实分开。',
    parameters: {
      type: 'object',
      properties: {
        page_id: { type: 'string' },
        content_md: { type: 'string' },
      },
      required: ['page_id', 'content_md'],
    },
    read_only: false,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'propose_batch_change',
    description:
      '把多主机部署/更新整理成变更计划（草稿），本身不执行任何远端操作。每台服务器生成一个执行步骤，可选只读核验与回滚步骤。',
    parameters: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        title: { type: 'string' },
        tool_name: { type: 'string' },
        servers: { type: 'array', items: { type: 'string' }, minItems: 1 },
        arguments: { type: 'object', additionalProperties: true },
        summary: { type: 'string' },
        impact: { type: 'string' },
        verify_tool_name: { type: 'string' },
        verify_arguments: { type: 'object', additionalProperties: true },
        rollback_tool_name: { type: 'string' },
        rollback_arguments: { type: 'object', additionalProperties: true },
      },
      required: ['title', 'tool_name', 'servers', 'arguments'],
    },
    read_only: false,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'wiki_refresh',
    description: '提交只读采集/刷新任务；不改服务器。刷新后按最新事实生成服务器与项目手册。',
    parameters: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        server_id: { type: 'string' },
        mode: { type: 'string', enum: ['quick', 'full'] },
      },
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'upload_to_server',
    description:
      '把已授权本地上传目录中的文件通过 SFTP/agent 通道上传到服务器；远端路径必须为绝对路径。需要人工审批，上传后校验大小并返回 sha256。',
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string', description: '服务器别名' },
        local_path: { type: 'string', description: '本机绝对路径' },
        remote_path: { type: 'string', description: '远端绝对路径' },
        timeout_seconds: {
          type: 'integer',
          minimum: 5,
          maximum: 300,
          description: '超时秒数，默认 30',
        },
      },
      required: ['host', 'local_path', 'remote_path'],
    },
    read_only: false,
    destructive: true,
    requires_approval: true,
    executor: 'server',
  },
  {
    name: 'client__echo',
    description:
      '客户端回显工具：由桌面/网页客户端执行，把 text 原样返回。用于验证客户端工具协议，不访问服务器。',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: '要回显的文本' } },
      required: ['text'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'client',
  },
  {
    name: 'client__local_time',
    description: '客户端本地时间工具：由桌面/网页客户端返回其当前时间，用于验证客户端执行链路。',
    parameters: { type: 'object', properties: {} },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'client',
  },
]

export function contextHandlers(deps: ToolDeps): Record<string, ToolHandler> {
  return {
    read_context_ref: async (_tool, arguments_, { runId }) => {
      const run = runId ? getRun(deps.db, runId) : null
      const session = run ? getSession(deps.db, run.sessionId) : null
      const ref = String(arguments_.ref ?? '').trim()
      if (!ref) return { content: 'ref 不能为空', isError: true }
      try {
        const original = readContextRefContent(deps.db, ref, session?.id ?? null)
        const historical = getContextRef(deps.db, ref)?.runId !== runId
        const content = historical ? redactHistoryText(original) : original
        const offset = Math.max(0, Math.trunc(Number(arguments_.offset ?? 0)) || 0)
        const maxChars = Math.max(
          500,
          Math.min(Math.trunc(Number(arguments_.max_chars ?? 6000)) || 6000, 8000),
        )
        const chunk = content.slice(offset, offset + maxChars)
        const end = offset + chunk.length
        return {
          content:
            `[ref=${ref}，${historical ? '历史结果已脱敏，' : ''}原文 ${content.length} 字符，本次返回 ${offset}-${end}]\n` +
            chunk +
            (end < content.length ? '\n…（还有更多内容，可用 offset 继续读取）' : ''),
        }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
        }
      }
    },
    search_session_history: async (_tool, arguments_, { runId }) => {
      const run = runId ? getRun(deps.db, runId) : null
      const session = run ? getSession(deps.db, run.sessionId) : null
      if (!session) return { content: '当前运行没有关联会话', isError: true }
      const query = String(arguments_.query ?? '').trim()
      const limit = Math.max(1, Math.min(Math.trunc(Number(arguments_.limit ?? 5)) || 5, 10))
      const hits = searchSessionEvents(deps.db, session.id, query, {
        limit,
        excludeRunId: runId,
      })
      if (hits.length === 0) return { content: '没有在本会话历史中找到匹配内容。' }
      const lines = ['本会话历史检索结果：']
      for (const hit of hits) {
        const name = hit.toolName || hit.role || ''
        const ref = hit.ref ? ` · ref=${hit.ref}` : ''
        lines.push(`- [event ${hit.eventId} · ${hit.kind} · ${name}${ref}] ${hit.snippet}`)
      }
      lines.push('提示：需要完整工具结果时调用 read_context_ref。')
      return { content: lines.join('\n') }
    },
    search_project_context: async (_tool, arguments_, { runId }) => {
      const run = runId ? getRun(deps.db, runId) : null
      const session = run ? getSession(deps.db, run.sessionId) : null
      if (!session?.workspaceId) return { content: '当前会话未绑定工作区', isError: true }
      const workspaceId = session.workspaceId
      const query = String(arguments_.query ?? '').trim()
      if (!query) return { content: 'query 不能为空', isError: true }
      const limit = Math.max(1, Math.min(Math.trunc(Number(arguments_.limit ?? 6)) || 6, 10))
      const requested = Array.isArray(arguments_.types)
        ? (arguments_.types as unknown[]).map(String)
        : ['memory', 'knowledge', 'wiki', 'history']
      const rawTerms = query
        .toLowerCase()
        .split(/[\s,，;；:：?!？！。、()（）]+/)
        .filter((term) => term.length > 0)
      const termSet = new Set<string>()
      for (const raw of rawTerms) {
        if (raw.length <= 24) termSet.add(raw)
        for (const cjkRun of raw.match(/[\u3400-\u9fff]{2,}/g) ?? []) {
          for (let i = 0; i + 2 <= cjkRun.length && termSet.size < 32; i += 1) {
            termSet.add(cjkRun.slice(i, i + 2))
          }
        }
      }
      const terms = [...termSet]
      const items: Array<Record<string, unknown>> = []
      if (requested.includes('memory')) {
        const config = resolveEmbeddingConfig(deps.db)
        let queryVector: number[] | null = null
        if (config) {
          try {
            const [vector] = await embedTexts(config, [query])
            queryVector = vector ?? null
          } catch {
            queryVector = null
          }
        }
        if (deps.memory) {
          const hits = searchProjectMemories(deps.memory, workspaceId, {
            query,
            limit: 6,
            ...(queryVector ? { embedding: queryVector } : {}),
          })
          hits.forEach((hit, rank) => {
            items.push({
              type: 'memory',
              id: hit.id,
              revision_id: hit.revision_id,
              title: `${hit.entity ?? ''}/${hit.predicate ?? ''}`,
              snippet: (hit.value ?? '').slice(0, 400),
              score: Math.max(1, 10 - rank),
              ...(hit.needs_verification ? { needs_verification: true } : {}),
            })
          })
        }
      }
      if (requested.includes('knowledge')) {
        const hits = await createKnowledgeService(deps.db).search({
          query,
          topK: 3,
          workspaceId,
        })
        for (const hit of hits) {
          const chunk = listChunks(deps.db, hit.documentId).find(
            (item) => item.index === hit.chunkIndex,
          )
          items.push({
            type: 'knowledge',
            id: chunk?.id ?? hit.documentId,
            document_id: hit.documentId,
            title: hit.title,
            snippet: hit.text.slice(0, 400),
            score: hit.score,
          })
        }
      }
      if (requested.includes('wiki')) {
        for (const page of listPages(deps.db, { workspaceId })) {
          const haystack =
            `${page.title} ${page.contentMd} ${page.category} ${page.scopeId}`.toLowerCase()
          const matched = terms.filter((term) => haystack.includes(term)).length
          if (matched === 0) continue
          const occurrences = terms.reduce((sum, term) => sum + haystack.split(term).length - 1, 0)
          const index = terms
            .map((term) => page.contentMd.toLowerCase().indexOf(term))
            .filter((value) => value >= 0)
            .sort((left, right) => left - right)[0]
          const snippet =
            index === undefined
              ? page.contentMd.slice(0, 400)
              : page.contentMd.slice(Math.max(0, index - 80), index + 320)
          items.push({
            type: 'wiki',
            id: page.id,
            title: page.title,
            snippet: snippet.replace(/\s+/g, ' ').trim(),
            score: matched * 2 + Math.min(occurrences, 8),
            category: page.category,
            scope_type: page.scopeType,
            scope_id: page.scopeId,
            freshness_at: page.freshnessAt,
          })
        }
      }
      if (requested.includes('history')) {
        for (const other of listSessions(deps.db, { workspaceId })) {
          if (other.id === session.id) continue
          for (const hit of searchSessionEvents(deps.db, other.id, query, { limit: 3 })) {
            items.push({
              type: 'history',
              id: hit.eventId,
              session_id: other.id,
              title: hit.toolName || hit.role || hit.kind,
              snippet: hit.snippet,
              score: hit.score,
            })
          }
        }
      }
      items.sort((left, right) => Number(right.score) - Number(left.score))
      return {
        content: JSON.stringify({ query, results: items.slice(0, limit), degraded: false }),
      }
    },
    read_context_source: async (_tool, arguments_, { runId }) => {
      const run = runId ? getRun(deps.db, runId) : null
      const session = run ? getSession(deps.db, run.sessionId) : null
      if (!session?.workspaceId) return { content: '当前会话未绑定工作区', isError: true }
      const workspaceId = session.workspaceId
      const sourceType = String(arguments_.source_type ?? '').trim()
      const sourceId = String(arguments_.source_id ?? '').trim()
      if (!sourceType || !sourceId) {
        return { content: 'source_type/source_id 不能为空', isError: true }
      }
      let content: string
      if (sourceType === 'history') {
        const event = getSessionEvent(deps.db, Number(sourceId))
        if (!event) return { content: '历史事件不存在', isError: true }
        if (event.sessionId !== session.id) {
          const owner = getSession(deps.db, event.sessionId)
          if (owner?.workspaceId !== workspaceId) {
            return { content: '历史事件不属于当前项目', isError: true }
          }
        }
        content = event.content ?? ''
      } else if (sourceType === 'memory') {
        if (!deps.memory) return { content: '记忆内核未初始化', isError: true }
        let view
        try {
          view = getOwnedMemory(
            deps.memory,
            workspaceId,
            sourceId.replace(/^memory:\/\/long_term\//, ''),
            {
              allowGlobal: true,
            },
          )
        } catch {
          return { content: '项目记忆不存在', isError: true }
        }
        const revisionId = String(arguments_.revision_id ?? '').trim()
        if (revisionId) {
          const revision = view.revisions.find((item) => item.id === revisionId)
          if (!revision) return { content: '记忆版本不存在', isError: true }
          content = revision.content ?? ''
        } else {
          content = view.content ?? ''
        }
      } else if (sourceType === 'knowledge') {
        const chunk = getDocumentChunk(deps.db, Number(sourceId))
        if (!chunk) return { content: '知识块不存在', isError: true }
        const document = getDocument(deps.db, chunk.documentId)
        if (document?.workspaceId && document.workspaceId !== workspaceId) {
          return { content: '知识块不属于当前项目', isError: true }
        }
        content = chunk.text
      } else if (sourceType === 'wiki') {
        const page = getPage(deps.db, sourceId)
        if (!page || isPageArchived(page)) return { content: 'Wiki 页面不存在', isError: true }
        if (page.workspaceId !== workspaceId) {
          return { content: 'Wiki 页面不属于当前项目', isError: true }
        }
        content = page.contentMd
      } else {
        return { content: '不支持的项目资料来源类型', isError: true }
      }
      const offset = Math.max(0, Math.trunc(Number(arguments_.offset ?? 0)) || 0)
      const maxChars = Math.max(
        500,
        Math.min(Math.trunc(Number(arguments_.max_chars ?? 6000)) || 6000, 8000),
      )
      const chunkText = content.slice(offset, offset + maxChars)
      const end = offset + chunkText.length
      return {
        content:
          `[${sourceType}:${sourceId}，原文 ${content.length} 字符，本次返回 ${offset}-${end}]\n` +
          chunkText +
          (end < content.length ? '\n…（还有更多内容，可用 offset 继续读取）' : ''),
      }
    },
  }
}
