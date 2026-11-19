import type { ChatMessage } from '@ops-agent/core-agent'
import { createKnowledgeService, embedTexts, resolveEmbeddingConfig } from '@ops-agent/core-app'
import {
  getRun,
  getSession,
  listPages,
  listSessions,
  searchSessionEvents,
  type OpsDatabase,
} from '@ops-agent/core-db'
import type { RetrievalHit } from '@ops-agent/memory-core'
import type { OpsMemoryRuntime } from '@ops-agent/memory-ops-adapter'

const RECALL_MARKER = '【相关记忆（自动召回）】'
const RECALL_EVERY_TOOL_CALLS = 6

export interface RecallDeps {
  db: OpsDatabase
  memory?: OpsMemoryRuntime
}

export function createRecall(deps: RecallDeps): {
  enrichWithMemories: (runId: string) => (
    messages: ChatMessage[],
    meta: { step: number; toolCalls: number },
  ) => Promise<ChatMessage[] | undefined>
} {
  // 每个 runtime 一份：避免不同运行之间的召回去重相互影响。
  const recallCache = new Map<string, string>()

  const enrichWithMemories = (runId: string) => async (
    messages: ChatMessage[],
    meta: { step: number; toolCalls: number },
  ): Promise<ChatMessage[] | undefined> => {
    const shouldRecall =
      meta.toolCalls === 0 || meta.toolCalls % RECALL_EVERY_TOOL_CALLS === 0
    if (!shouldRecall) return undefined
    const run = getRun(deps.db, runId)
    const session = run ? getSession(deps.db, run.sessionId) : null
    if (!run || !session?.workspaceId || !session.shareMemory) return undefined
    const userText = messages.find((message) => message.role === 'user')?.content ?? ''
    const recent = messages
      .slice(-6)
      .map((message) => String(message.content ?? ''))
      .join('\n')
      .slice(-1800)
    const query = `${userText}\n${recent}`.trim().slice(0, 2400)
    if (!query) return undefined

    let embedding: number[] | null = null
    const embeddingConfig = resolveEmbeddingConfig(deps.db)
    if (embeddingConfig) {
      try {
        const [vector] = await embedTexts(embeddingConfig, [query.slice(0, 1200)])
        embedding = vector ?? null
      } catch {
        embedding = null
      }
    }
    let coreHits: RetrievalHit[] = []
    if (deps.memory) {
      try {
        coreHits = deps.memory.retrieveWithPreferences(session.workspaceId, {
          query,
          limit: 5,
          ...(embedding ? { embedding } : {}),
        }).hits
      } catch {
        coreHits = []
      }
    }
    const historyHits: Array<{ title: string; snippet: string; score: number }> = []
    try {
      for (const other of listSessions(deps.db, { workspaceId: session.workspaceId })) {
        if (other.id === session.id) continue
        for (const hit of searchSessionEvents(deps.db, other.id, query, { limit: 2 })) {
          historyHits.push({
            title: other.title || hit.toolName || hit.role || '历史会话',
            snippet: hit.snippet,
            score: hit.score,
          })
        }
      }
      historyHits.sort((a, b) => b.score - a.score)
    } catch {
      // 历史检索失败不影响记忆注入
    }
    let knowledgeHits: Array<{ title: string; text: string; score: number }> = []
    try {
      knowledgeHits = await createKnowledgeService(deps.db).search({
        query,
        topK: 2,
        workspaceId: session.workspaceId,
      })
    } catch {
      knowledgeHits = []
    }
    const terms = query
      .toLowerCase()
      .split(/[\s,，;；:：]+/)
      .filter((term) => term.length > 0)
    const wikiHits: Array<{ title: string; snippet: string; score: number; freshness: string | null }> =
      []
    try {
      for (const page of listPages(deps.db, { workspaceId: session.workspaceId })) {
        const haystack =
          `${page.title} ${page.contentMd} ${page.category} ${page.scopeId}`.toLowerCase()
        const matched = terms.filter((term) => haystack.includes(term)).length
        if (matched === 0) continue
        const index = terms
          .map((term) => page.contentMd.toLowerCase().indexOf(term))
          .filter((value) => value >= 0)
          .sort((left, right) => left - right)[0]
        const snippet =
          index === undefined
            ? page.contentMd.slice(0, 320)
            : page.contentMd.slice(Math.max(0, index - 60), index + 260)
        wikiHits.push({
          title: page.title,
          snippet: snippet.replace(/\s+/g, ' ').trim(),
          score: matched,
          freshness: page.freshnessAt,
        })
      }
      wikiHits.sort((left, right) => right.score - left.score)
    } catch {
      wikiHits.length = 0
    }

    if (
      coreHits.length === 0 &&
      historyHits.length === 0 &&
      knowledgeHits.length === 0 &&
      wikiHits.length === 0
    ) {
      return undefined
    }
    const lines: string[] = [
      RECALL_MARKER,
      '以下是自动召回的历史资料，可能过时；与当前工具结果冲突时以当前结果为准。',
    ]
    let used = 0
    const pushLine = (line: string) => {
      if (used + line.length > 3600) return false
      lines.push(line)
      used += line.length
      return true
    }
    for (const hit of coreHits.slice(0, 5)) {
      const label = hit.kind === 'short_term' ? '任务总结' : `长期｜${hit.category}`
      const snippet = hit.snippet.replace(/\s+/g, ' ').slice(0, 420)
      const flags = [
        hit.needsVerification ? '需核实' : '',
        hit.sourceLevel ? `来源=${hit.sourceLevel}` : '',
        hit.updatedAt.slice(0, 10),
      ]
        .filter(Boolean)
        .join('，')
      if (
        !pushLine(
          `- [${label}｜${hit.title}] ${snippet}${snippet.length >= 420 ? '…' : ''}（${flags}，${hit.citation}）`,
        )
      ) {
        break
      }
    }
    for (const hit of historyHits.slice(0, 3)) {
      const snippet = hit.snippet.replace(/\s+/g, ' ').slice(0, 320)
      if (!pushLine(`- [历史｜${hit.title}] ${snippet}…（相关度 ${hit.score.toFixed(2)}）`)) break
    }
    for (const hit of knowledgeHits.slice(0, 2)) {
      const snippet = String(hit.text ?? '').replace(/\s+/g, ' ').slice(0, 320)
      if (!pushLine(`- [文档｜${hit.title}] ${snippet}…`)) break
    }
    for (const hit of wikiHits.slice(0, 2)) {
      const snippet = hit.snippet.slice(0, 320)
      const observed = hit.freshness ? `观测 ${hit.freshness.slice(0, 16)}` : '观测时间未知'
      if (!pushLine(`- [Wiki｜${hit.title}] ${snippet}…（${observed}）`)) break
    }
    const content = lines.join('\n')
    if (content.length <= RECALL_MARKER.length + 40) return undefined
    if (recallCache.get(runId) === content) return undefined
    recallCache.set(runId, content)
    if (coreHits.length > 0 && deps.memory) {
      try {
        deps.memory.core.markUsed(
          deps.memory.ctx,
          coreHits.filter((hit) => hit.kind === 'long_term').map((hit) => hit.id),
        )
      } catch {
        // 使用时间只用于排序参考，失败不影响注入。
      }
    }
    // 合并进首个 system 消息：部分 OpenAI 兼容网关只接受一条 system。
    const filtered = messages.map((message) => ({ ...message }))
    const first = filtered[0]
    if (first?.role === 'system') {
      const base = (String(first.content ?? '').split(RECALL_MARKER)[0] ?? '').trimEnd()
      filtered.splice(0, 1, {
        role: 'system',
        content: base ? `${base}\n\n${content}` : content,
      })
      return filtered
    }
    return [{ role: 'system' as const, content }, ...filtered]
  }

  return { enrichWithMemories }
}
