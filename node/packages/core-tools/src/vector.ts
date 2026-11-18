/**
 * 可选的向量召回：由调用方注入 embed 函数，目录本身不依赖任何模型 SDK。
 *
 * 失败（同步抛错、Promise reject、向量数量不匹配）时返回空排名，
 * 上层自动退回 BM25，不向调用方抛错。
 */

import { createHash } from 'node:crypto'

import { compareNames } from './tokenize'
import type { Tool } from './tool'

export type ToolEmbedder = (texts: string[]) => Promise<number[][]> | number[][]

export interface VectorRankedTool {
  tool: Tool
  score: number
}

let embeddingCache = new WeakMap<ToolEmbedder, Map<string, number[]>>()

export function clearEmbeddingCache(embedder?: ToolEmbedder): void {
  if (embedder) {
    embeddingCache.delete(embedder)
    return
  }
  embeddingCache = new WeakMap<ToolEmbedder, Map<string, number[]>>()
}

/** 对应 Python 的 _tool_embedding_text。 */
export function toolEmbeddingText(tool: Tool): string {
  return [tool.name, tool.description, tool.domain ?? '', tool.tags.join(' ')].join('\n').trim()
}

export function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length) return 0
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (let index = 0; index < left.length; index += 1) {
    const leftValue = left[index] ?? 0
    const rightValue = right[index] ?? 0
    dot += leftValue * rightValue
    leftNorm += leftValue * leftValue
    rightNorm += rightValue * rightValue
  }
  if (leftNorm === 0 || rightNorm === 0) return 0
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm))
}

function textHash(text: string): string {
  return createHash('sha1').update(text, 'utf8').digest('hex')
}

function cacheFor(embedder: ToolEmbedder): Map<string, number[]> {
  let cache = embeddingCache.get(embedder)
  if (cache === undefined) {
    cache = new Map<string, number[]>()
    embeddingCache.set(embedder, cache)
  }
  return cache
}

export async function embedRankTools(
  tools: readonly Tool[],
  query: string,
  embedder: ToolEmbedder,
  limit: number,
): Promise<VectorRankedTool[]> {
  const texts = tools.map(toolEmbeddingText)
  const hashes = texts.map(textHash)
  const cache = cacheFor(embedder)
  const missing: Array<{ hash: string; text: string }> = []
  for (let index = 0; index < texts.length; index += 1) {
    const text = texts[index]
    const hash = hashes[index]
    if (text === undefined || hash === undefined) continue
    if (!cache.has(hash)) missing.push({ hash, text })
  }

  const inputs = [query, ...missing.map((item) => item.text)]
  let vectors: number[][]
  try {
    vectors = await embedder(inputs)
  } catch {
    return []
  }
  if (!Array.isArray(vectors) || vectors.length !== inputs.length) return []

  const queryVector = vectors[0]
  if (!Array.isArray(queryVector)) return []
  for (let index = 0; index < missing.length; index += 1) {
    const item = missing[index]
    const vector = vectors[index + 1]
    if (!item || !Array.isArray(vector)) return []
    cache.set(item.hash, vector)
  }

  const scored: Array<VectorRankedTool & { name: string }> = []
  for (let index = 0; index < tools.length; index += 1) {
    const tool = tools[index]
    const hash = hashes[index]
    if (tool === undefined || hash === undefined) continue
    const vector = cache.get(hash)
    if (vector === undefined) continue
    scored.push({
      tool,
      score: cosineSimilarity(queryVector, vector),
      name: tool.name,
    })
  }
  scored.sort((left, right) => right.score - left.score || compareNames(left.name, right.name))
  return scored.slice(0, Math.max(0, limit)).map(({ tool, score }) => ({ tool, score }))
}
