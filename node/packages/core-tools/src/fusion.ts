/** Reciprocal Rank Fusion：融合 BM25 与向量召回的排名。 */

import { compareNames } from './tokenize'

export const RRF_K = 60
export const BM25_FUSION_DEPTH = 20
export const VECTOR_TOP_K = 10

export function reciprocalRankFusion(
  rankings: ReadonlyArray<readonly string[]>,
  k: number = RRF_K,
): string[] {
  const scores = new Map<string, number>()
  for (const ranking of rankings) {
    for (let index = 0; index < ranking.length; index += 1) {
      const name = ranking[index]
      if (name === undefined) continue
      scores.set(name, (scores.get(name) ?? 0) + 1 / (k + index + 1))
    }
  }
  return [...scores.keys()].sort((left, right) => {
    const delta = (scores.get(right) ?? 0) - (scores.get(left) ?? 0)
    return delta || compareNames(left, right)
  })
}

export function fuseRankings(
  bm25Names: readonly string[],
  vectorNames: readonly string[],
  k: number = RRF_K,
  bm25Depth: number = BM25_FUSION_DEPTH,
): string[] {
  return reciprocalRankFusion([bm25Names.slice(0, bm25Depth), vectorNames], k)
}
