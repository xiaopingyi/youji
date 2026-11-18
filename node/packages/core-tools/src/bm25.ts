/**
 * BM25 检索：k1=1.5、b=0.75。
 *
 * 字段权重：name×3、domain+tags×2、description×1。
 * 完整查询串命中 name 额外 +8，命中 description 额外 +4（Python 为 elif）。
 */

import { compareNames, queryTerms, tokenize } from './tokenize'
import type { Tool } from './tool'

export const BM25_K1 = 1.5
export const BM25_B = 0.75
export const NAME_WEIGHT = 3
export const METADATA_WEIGHT = 2
export const DESCRIPTION_WEIGHT = 1
export const NAME_PHRASE_BONUS = 8
export const DESCRIPTION_PHRASE_BONUS = 4

export interface RankedTool {
  tool: Tool
  score: number
}

interface Document {
  tool: Tool
  counts: Map<string, number>
  length: number
}

function addCounts(counts: Map<string, number>, text: string, weight: number): void {
  for (const token of tokenize(text)) {
    counts.set(token, (counts.get(token) ?? 0) + weight)
  }
}

export function bm25Rank(tools: readonly Tool[], query: string): RankedTool[] {
  const lowered = query.trim().toLowerCase()
  if (!lowered) return []
  const terms = queryTerms(lowered)
  if (terms.size === 0) return []

  const documents: Document[] = []
  const documentFrequency = new Map<string, number>()
  for (const tool of tools) {
    const counts = new Map<string, number>()
    addCounts(counts, tool.name, NAME_WEIGHT)
    addCounts(counts, [tool.domain ?? '', ...tool.tags].join(' '), METADATA_WEIGHT)
    addCounts(counts, tool.description, DESCRIPTION_WEIGHT)
    documents.push({ tool, counts, length: sumCounts(counts) })
    for (const term of terms) {
      if (counts.has(term)) {
        documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1)
      }
    }
  }

  const total = documents.length
  if (total === 0) return []
  const averageLength = documents.reduce((sum, document) => sum + document.length, 0) / total

  const scored: Array<RankedTool & { name: string }> = []
  for (const document of documents) {
    const { tool, counts, length } = document
    const name = tool.name.toLowerCase()
    const description = tool.description.toLowerCase()
    let score = 0
    if (name.includes(lowered)) {
      score += NAME_PHRASE_BONUS
    } else if (description.includes(lowered)) {
      score += DESCRIPTION_PHRASE_BONUS
    }
    for (const term of terms) {
      const frequency = counts.get(term) ?? 0
      if (frequency === 0) continue
      const termDf = documentFrequency.get(term) ?? 0
      const idf = Math.log(1 + (total - termDf + 0.5) / (termDf + 0.5))
      const normalization =
        BM25_K1 * (1 - BM25_B + BM25_B * (averageLength ? length / averageLength : 0))
      score += (idf * (frequency * (BM25_K1 + 1))) / (frequency + normalization)
    }
    if (score > 0) scored.push({ tool, score, name })
  }

  scored.sort((left, right) => right.score - left.score || compareNames(left.name, right.name))
  return scored.map(({ tool, score }) => ({ tool, score }))
}

function sumCounts(counts: Map<string, number>): number {
  let total = 0
  for (const value of counts.values()) total += value
  return total
}
