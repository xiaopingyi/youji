/**
 * 知识库检索：分块、分词、关键词打分、向量打分与 RRF 融合。
 *
 * 对应 Python 的 `core/rag.py::chunk_text`、`core/tool_catalog.py::_tokens`
 * 与 `core/project_memory.py::recall_project_context` 的近邻融合逻辑。
 * 全部为纯函数，模型调用由调用方以 `embed` 注入；embed 失败时自动退回关键词。
 */

import type { EmbedFn, KnowledgeDocument, SearchHit } from './types'

export const DEFAULT_CHUNK_SIZE = 800
export const DEFAULT_CHUNK_OVERLAP = 100
export const DEFAULT_TOP_K = 5
export const RRF_K = 60
export const KEYWORD_FUSION_DEPTH = 20
export const VECTOR_FUSION_DEPTH = 20

const WORD_RE = /[a-z0-9_]+/g
const CJK_RE = /[\u4e00-\u9fff]+/g

export interface ChunkOptions {
  size?: number
  overlap?: number
}

export interface RetrieveInput {
  documents: readonly KnowledgeDocument[]
  query: string
  embed?: EmbedFn
  topK?: number
  projectAlias?: string | null
  /** 先按关键词粗排，最多进入切块阶段的文档数。 */
  maxDocuments?: number
  /** 切块阶段最多处理的 chunk 数，避免超大文档拖垮请求。 */
  maxChunks?: number
}

interface Scored {
  chunkIndex: number
  document: KnowledgeDocument
  text: string
  keywordScore: number
  vectorScore: number
}

function normalizeInt(value: number | undefined, fallback: number, min: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  const floored = Math.floor(value)
  return floored < min ? min : floored
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** 超长文本硬切：每块不超过 size，下一块回退 overlap 个字符，保证无空洞。 */
function hardCut(segment: string, size: number, overlap: number): string[] {
  const pieces: string[] = []
  let start = 0
  while (start < segment.length) {
    let end = Math.min(start + size, segment.length)
    if (
      end < segment.length &&
      end > start &&
      isHighSurrogate(segment.charCodeAt(end - 1)) &&
      isLowSurrogate(segment.charCodeAt(end))
    ) {
      end -= 1
    }
    if (end <= start) end = Math.min(start + size, segment.length)
    const piece = segment.slice(start, end).trim()
    if (piece) pieces.push(piece)
    if (end >= segment.length) break
    start = Math.max(end - overlap, start + 1)
  }
  return pieces
}

/**
 * 分块：按空行分段聚合，段落内优先按换行切，仍超长才硬切；
 * 硬切处回退 overlap，保证相邻块重叠且原文内容不丢。
 */
export function chunkText(text: string, options: ChunkOptions = {}): string[] {
  const size = normalizeInt(options.size, DEFAULT_CHUNK_SIZE, 1)
  const rawOverlap = normalizeInt(options.overlap, DEFAULT_CHUNK_OVERLAP, 0)
  // 重叠必须小于块长，否则切分会原地打转。
  const overlap = Math.min(rawOverlap, size - 1)
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (!normalized) return []

  const chunks: string[] = []
  let current = ''

  const flush = (): void => {
    if (current.trim()) chunks.push(current.trim())
    current = ''
  }

  const append = (piece: string): void => {
    const trimmed = piece.trim()
    if (!trimmed) return
    if (!current) {
      current = trimmed
      return
    }
    const candidate = `${current}\n${trimmed}`
    if (candidate.length <= size) current = candidate
    else {
      flush()
      current = trimmed
    }
  }

  const paragraphs = normalized
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0)

  for (const paragraph of paragraphs) {
    if (paragraph.length <= size) {
      append(paragraph)
      continue
    }
    for (const rawLine of paragraph.split('\n')) {
      const line = rawLine.trim()
      if (!line) {
        flush()
        continue
      }
      if (line.length > size) {
        flush()
        for (const piece of hardCut(line, size, overlap)) chunks.push(piece)
        continue
      }
      append(line)
    }
  }
  flush()
  return chunks
}

/**
 * 分词：英文/数字/下划线按词切分，中文整段 + 二元组。
 * 与 `packages/core-tools/src/tokenize.ts` 完全一致。
 */
export function tokenize(text: string): string[] {
  if (!text) return []
  const lowered = text.toLowerCase()
  const tokens: string[] = lowered.match(WORD_RE) ?? []
  const cjkSegments: string[] = lowered.match(CJK_RE) ?? []
  for (const segment of cjkSegments) {
    tokens.push(segment)
    for (let index = 0; index < segment.length - 1; index += 1) {
      tokens.push(segment.slice(index, index + 2))
    }
  }
  return tokens
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let from = 0
  for (;;) {
    const index = haystack.indexOf(needle, from)
    if (index < 0) return count
    count += 1
    from = index + needle.length
  }
}

/**
 * 关键词打分：token 命中次数 × 长度权重。
 *
 * 权重为 `1 + log2(len + 1)`：越长的中文整段越具体；重复命中继续累加，
 * 因此同一段文本出现两次相关词得分严格更高。未命中返回 0。
 */
export function keywordScore(query: string, text: string): number {
  const terms = [...new Set(tokenize(query))]
  if (terms.length === 0) return 0
  const lowered = text.toLowerCase()
  let score = 0
  for (const term of terms) {
    const hits = countOccurrences(lowered, term)
    if (hits === 0) continue
    score += hits * (1 + Math.log2(term.length + 1))
  }
  return score
}

/** 余弦相似度；维度不一致、空数组或零向量返回 0。 */
export function cosine(a: readonly number[], b: readonly number[]): number {
  if (!Array.isArray(a) || !Array.isArray(b)) return 0
  if (a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index] ?? 0
    const right = b[index] ?? 0
    dot += left * right
    normA += left * left
    normB += right * right
  }
  if (normA === 0 || normB === 0) return 0
  const score = dot / (Math.sqrt(normA) * Math.sqrt(normB))
  return Number.isFinite(score) ? score : 0
}

function isVector(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === 'number' && Number.isFinite(item))
  )
}

function hitKey(documentId: string, chunkIndex: number): string {
  return `${documentId}\u0000${chunkIndex}`
}

function compareChunks(left: Scored, right: Scored): number {
  if (left.document.id !== right.document.id) {
    return left.document.id < right.document.id ? -1 : 1
  }
  return left.chunkIndex - right.chunkIndex
}

/**
 * 关键词 + 向量召回并用 RRF(k=60) 融合。
 *
 * - 先过滤 archived；给定 projectAlias 时只保留「同项目」与「全局（无项目）」文档。
 * - 未提供 embed、embed 抛错或返回不合法时只用关键词结果（source=keyword）。
 * - score 为 RRF 融合分；keywordScore / vectorScore 保留各自原始分。
 */
export async function retrieve(input: RetrieveInput): Promise<SearchHit[]> {
  const query = (input.query ?? '').trim()
  if (!query) return []
  const topK = normalizeInt(input.topK, DEFAULT_TOP_K, 1)
  const projectAlias = input.projectAlias ?? null

  const documents = input.documents.filter((document) => {
    if (document.archived === true) return false
    if (projectAlias === null) return true
    const alias = document.projectAlias ?? null
    return alias === null || alias === projectAlias
  })
  if (documents.length === 0) return []

  const maxDocuments = normalizeInt(input.maxDocuments, 50, 1)
  const maxChunks = normalizeInt(input.maxChunks, 300, 1)
  const candidates =
    documents.length <= maxDocuments
      ? documents
      : [...documents]
          .map((document) => ({
            document,
            score: keywordScore(query, `${document.title ?? ''}\n${document.content ?? ''}`),
          }))
          .sort((left, right) => right.score - left.score)
          .slice(0, maxDocuments)
          .map((item) => item.document)

  const scored: Scored[] = []
  let chunkBudget = maxChunks
  for (const document of candidates) {
    if (chunkBudget <= 0) break
    const chunks = chunkText(document.content ?? '')
    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
      if (chunkBudget <= 0) break
      const text = chunks[chunkIndex]
      if (text === undefined) continue
      chunkBudget -= 1
      scored.push({
        chunkIndex,
        document,
        text,
        keywordScore: keywordScore(query, text),
        vectorScore: 0,
      })
    }
  }
  if (scored.length === 0) return []

  const keywordRanked = scored
    .filter((item) => item.keywordScore > 0)
    .sort((left, right) => right.keywordScore - left.keywordScore || compareChunks(left, right))

  let vectorRanked: Scored[] = []
  if (input.embed) {
    let queryVector: number[] | undefined
    let vectors: number[][] | undefined
    try {
      const result = await input.embed([query, ...scored.map((item) => item.text)])
      if (Array.isArray(result) && result.length === scored.length + 1) {
        const head = result[0]
        if (isVector(head)) {
          queryVector = head
          vectors = result.slice(1)
        }
      }
    } catch {
      queryVector = undefined
      vectors = undefined
    }
    if (queryVector && vectors) {
      for (let index = 0; index < scored.length; index += 1) {
        const item = scored[index]
        const vector = vectors[index]
        if (!item || !isVector(vector)) continue
        item.vectorScore = cosine(queryVector, vector)
      }
      vectorRanked = scored
        .filter((item) => item.vectorScore > 0)
        .sort((left, right) => right.vectorScore - left.vectorScore || compareChunks(left, right))
    }
  }

  const fused = new Map<string, number>()
  const contribute = (list: Scored[], depth: number): void => {
    const limit = Math.min(list.length, depth)
    for (let rank = 0; rank < limit; rank += 1) {
      const item = list[rank]
      if (!item) continue
      const key = hitKey(item.document.id, item.chunkIndex)
      fused.set(key, (fused.get(key) ?? 0) + 1 / (RRF_K + rank + 1))
    }
  }
  contribute(keywordRanked, KEYWORD_FUSION_DEPTH)
  contribute(vectorRanked, VECTOR_FUSION_DEPTH)

  const vectorKeys = new Set(vectorRanked.map((item) => hitKey(item.document.id, item.chunkIndex)))
  const byKey = new Map<string, Scored>()
  for (const item of scored) byKey.set(hitKey(item.document.id, item.chunkIndex), item)

  const hits: SearchHit[] = []
  for (const [key, score] of fused) {
    const item = byKey.get(key)
    if (!item) continue
    const hasKeyword = item.keywordScore > 0
    const hasVector = vectorKeys.has(key)
    const source: SearchHit['source'] =
      hasKeyword && hasVector ? 'hybrid' : hasVector ? 'vector' : 'keyword'
    hits.push({
      documentId: item.document.id,
      chunkIndex: item.chunkIndex,
      text: item.text,
      score,
      keywordScore: item.keywordScore,
      vectorScore: item.vectorScore,
      source,
    })
  }

  hits.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score
    if (left.documentId !== right.documentId) {
      return left.documentId < right.documentId ? -1 : 1
    }
    return left.chunkIndex - right.chunkIndex
  })
  return hits.slice(0, topK)
}
