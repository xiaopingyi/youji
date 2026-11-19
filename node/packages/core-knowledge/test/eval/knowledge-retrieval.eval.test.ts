import { readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { retrieve } from '../../src/retrieval'
import type { KnowledgeDocument } from '../../src/types'

const ROOT = fileURLToPath(new URL('./', import.meta.url))
const TOP_K = 3

function readJsonl<T>(name: string): T[] {
  return readFileSync(join(ROOT, 'cases', name), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('//'))
    .map((line) => JSON.parse(line) as T)
}

function loadDocuments(): KnowledgeDocument[] {
  return readdirSync(join(ROOT, 'docs'))
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => ({
      id: basename(name, '.md'),
      title: basename(name, '.md'),
      content: readFileSync(join(ROOT, 'docs', name), 'utf8'),
    }))
}

const documents = loadDocuments()
const titleCases = readJsonl<{ question: string; expected_title: string }>('knowledge-titles.jsonl')
const keywordCases = readJsonl<{ name: string; question: string; expected_keywords: string[] }>(
  'answer-keywords.jsonl',
)

const round = (value: number) => Math.round(value * 10000) / 10000

async function titleMetrics() {
  let hit1 = 0
  let hitK = 0
  let reciprocal = 0
  const misses: string[] = []
  for (const item of titleCases) {
    const hits = await retrieve({ documents, query: item.question, topK: TOP_K })
    const titles = hits.map((hit) => documents.find((doc) => doc.id === hit.documentId)?.title)
    const rank = titles.indexOf(item.expected_title) + 1
    if (rank === 1) hit1 += 1
    if (rank > 0) {
      hitK += 1
      reciprocal += 1 / rank
    } else {
      misses.push(`${item.question} → ${JSON.stringify(titles)}`)
    }
  }
  const total = titleCases.length
  return {
    cases: total,
    recallAt1: round(hit1 / total),
    recallAtK: round(hitK / total),
    mrr: round(reciprocal / total),
    misses,
  }
}

async function keywordMetrics() {
  let found = 0
  let expected = 0
  const misses: string[] = []
  for (const item of keywordCases) {
    const hits = await retrieve({ documents, query: item.question, topK: TOP_K })
    const context = hits.map((hit) => hit.text).join('\n')
    for (const keyword of item.expected_keywords) {
      expected += 1
      if (context.includes(keyword)) found += 1
      else misses.push(`${item.name}: ${keyword}`)
    }
  }
  return { cases: keywordCases.length, keywordRecall: round(found / expected), misses }
}

/** 基线取当前实现的实测值并略微下调，防止检索改动造成回归。 */
const BASELINE = {
  recallAt1: 0.66,
  recallAtK: 1,
  mrr: 0.8,
  keywordRecall: 1,
}

describe('知识库检索评测（core-knowledge retrieve，关键词通道）', () => {
  it('评测数据完整：3 篇样例文档、6 条标题标注、3 条关键词标注', () => {
    expect(documents.map((doc) => doc.title)).toEqual([
      'Nginx 故障排查手册',
      '服务发布与回滚手册',
      '磁盘空间告警处理手册',
    ])
    expect(titleCases).toHaveLength(6)
    expect(keywordCases).toHaveLength(3)
    for (const item of titleCases) {
      expect(documents.some((doc) => doc.title === item.expected_title)).toBe(true)
    }
  })

  it(`标题命中 recall@1 ≥ ${BASELINE.recallAt1}、recall@${TOP_K} ≥ ${BASELINE.recallAtK}、MRR ≥ ${BASELINE.mrr}`, async () => {
    const metrics = await titleMetrics()
    console.info(`[knowledge-eval] ${JSON.stringify(metrics)}`)
    expect(metrics.recallAt1).toBeGreaterThanOrEqual(BASELINE.recallAt1)
    expect(metrics.recallAtK, metrics.misses.join('\n')).toBeGreaterThanOrEqual(BASELINE.recallAtK)
    expect(metrics.mrr).toBeGreaterThanOrEqual(BASELINE.mrr)
  })

  it(`回答关键词被检索上下文覆盖 ≥ ${BASELINE.keywordRecall}`, async () => {
    const metrics = await keywordMetrics()
    console.info(`[knowledge-eval] ${JSON.stringify(metrics)}`)
    expect(metrics.keywordRecall, metrics.misses.join('\n')).toBeGreaterThanOrEqual(
      BASELINE.keywordRecall,
    )
  })

  it('检索结果确定：同一查询两次排序一致', async () => {
    const query = titleCases[0]?.question ?? ''
    const first = await retrieve({ documents, query, topK: TOP_K })
    const second = await retrieve({ documents, query, topK: TOP_K })
    expect(second).toEqual(first)
  })
})
