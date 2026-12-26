import {
  getDocument,
  getWorkspace,
  listChunks,
  listDocuments,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { retrieve } from '@ops-agent/core-knowledge'

import { cosineSimilarity, embedTexts, resolveEmbeddingConfig } from './embedding-client'

export interface KnowledgeService {
  list(input: {
    workspaceId?: string | null
    includeArchived?: boolean
  }): ReturnType<typeof listDocuments>
  get(documentId: string): ReturnType<typeof getDocument>
  search(input: { query: string; topK?: number; workspaceId?: string | null }): Promise<
    Array<{
      documentId: string
      title: string
      chunkIndex: number
      text: string
      score: number
    }>
  >
}

export function createKnowledgeService(db: OpsDatabase): KnowledgeService {
  return {
    list(input) {
      return listDocuments(db, {
        workspaceId: input.workspaceId ?? null,
        includeGlobal: false,
        includeArchived: Boolean(input.includeArchived),
      })
    },
    get(documentId) {
      return getDocument(db, documentId)
    },
    async search(input) {
      const query = input.query.trim()
      if (!query) return []
      if (input.workspaceId && !getWorkspace(db, input.workspaceId)) {
        const error = new Error('工作区不存在')
        ;(error as any).statusCode = 400
        throw error
      }
      const rows = listDocuments(db, {
        workspaceId: input.workspaceId ?? null,
        includeGlobal: true,
        includeArchived: false,
      })
      const documents = rows.map((row) => ({
        id: row.id,
        title: row.title,
        content: row.content,
        projectAlias: row.projectAlias,
        archived: row.archivedAt !== null,
      }))
      const topK = input.topK ?? 5
      const titleById = new Map(rows.map((row) => [row.id, row.title]))
      // 始终执行关键词/BM25 召回，避免开启向量后历史未生成向量的文档完全隐身；
      // 若已配置向量模型，再通过 RRF 与向量余弦召回（过滤低相关度 <= 0.2）融合排序。
      const bm25Hits = await retrieve({
        documents,
        query,
        topK: Math.max(topK * 2, 10),
        maxDocuments: 50,
        maxChunks: 300,
      })
      const config = resolveEmbeddingConfig(db)
      if (config) {
        try {
          const [vector] = await embedTexts(config, [query])
          const vectorHits: Array<{
            documentId: string
            title: string
            chunkIndex: number
            text: string
            score: number
          }> = []
          for (const row of rows) {
            for (const chunk of listChunks(db, row.id)) {
              if (!chunk.embedding || chunk.embedding.length === 0) continue
              const sim = cosineSimilarity(vector as number[], chunk.embedding)
              if (sim <= 0.2) continue
              vectorHits.push({
                documentId: row.id,
                title: titleById.get(row.id) ?? '',
                chunkIndex: chunk.index,
                text: chunk.text,
                score: sim,
              })
            }
          }
          if (vectorHits.length > 0) {
            vectorHits.sort((left, right) => right.score - left.score)
            const rrfK = 60
            const fused = new Map<
              string,
              { documentId: string; title: string; chunkIndex: number; text: string; score: number }
            >()
            const addRank = (
              hit: { documentId: string; title: string; chunkIndex: number; text: string },
              rank: number,
            ) => {
              const key = `${hit.documentId}:${hit.chunkIndex}`
              const inc = 1 / (rrfK + rank + 1)
              const prev = fused.get(key)
              if (prev) prev.score += inc
              else fused.set(key, { ...hit, score: inc })
            }
            bm25Hits.forEach((hit, rank) =>
              addRank(
                {
                  documentId: hit.documentId,
                  title: titleById.get(hit.documentId) ?? '',
                  chunkIndex: hit.chunkIndex,
                  text: hit.text,
                },
                rank,
              ),
            )
            vectorHits.slice(0, Math.max(topK * 2, 10)).forEach((hit, rank) => addRank(hit, rank))
            return [...fused.values()].sort((a, b) => b.score - a.score).slice(0, topK)
          }
        } catch {
          // 向量检索失败时自动沿用 BM25 结果。
        }
      }
      return bm25Hits.slice(0, topK).map((hit) => ({
        documentId: hit.documentId,
        title: titleById.get(hit.documentId) ?? '',
        chunkIndex: hit.chunkIndex,
        text: hit.text,
        score: hit.score,
      }))
    },
  }
}
