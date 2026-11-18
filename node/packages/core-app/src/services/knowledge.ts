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
      const config = resolveEmbeddingConfig(db)
      if (config) {
        try {
          const [vector] = await embedTexts(config, [query])
          const titleById = new Map(rows.map((row) => [row.id, row.title]))
          const hits: Array<{
            documentId: string
            title: string
            chunkIndex: number
            text: string
            score: number
          }> = []
          for (const row of rows) {
            for (const chunk of listChunks(db, row.id)) {
              if (!chunk.embedding || chunk.embedding.length === 0) continue
              hits.push({
                documentId: row.id,
                title: titleById.get(row.id) ?? '',
                chunkIndex: chunk.index,
                text: chunk.text,
                score: cosineSimilarity(vector as number[], chunk.embedding),
              })
            }
          }
          if (hits.length > 0) {
            return hits.sort((left, right) => right.score - left.score).slice(0, input.topK ?? 5)
          }
        } catch {
          // 向量检索失败时回退 BM25（与 Python 降级口径一致）。
        }
      }
      const hits = await retrieve({
        documents,
        query,
        topK: input.topK ?? 5,
        maxDocuments: 50,
        maxChunks: 300,
      })
      const titleById = new Map(rows.map((row) => [row.id, row.title]))
      return hits.map((hit) => ({
        documentId: hit.documentId,
        title: titleById.get(hit.documentId) ?? '',
        chunkIndex: hit.chunkIndex,
        text: hit.text,
        score: hit.score,
      }))
    },
  }
}
