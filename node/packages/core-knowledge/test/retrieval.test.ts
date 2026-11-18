import { describe, expect, it } from 'vitest'

import {
  chunkText,
  cosine,
  DEFAULT_CHUNK_OVERLAP,
  DEFAULT_CHUNK_SIZE,
  keywordScore,
  retrieve,
  RRF_K,
  tokenize,
} from '../src/retrieval'
import type { EmbedFn, KnowledgeDocument } from '../src/types'

function makeDocument(
  id: string,
  content: string,
  extra: Partial<KnowledgeDocument> = {},
): KnowledgeDocument {
  return { id, content, ...extra }
}

describe('chunkText', () => {
  it('keeps every chunk within the size budget and splits long text', () => {
    const text = Array.from(
      { length: 30 },
      (_, index) => `段落 ${index} ${'内容'.repeat(40)}`,
    ).join('\n\n')
    const chunks = chunkText(text, { size: 300, overlap: 50 })
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(300)
    }
  })

  it('uses default size and overlap budgets', () => {
    const text = 'x'.repeat(DEFAULT_CHUNK_SIZE * 2 + 50)
    const chunks = chunkText(text)
    expect(chunks).toHaveLength(3)
    expect(chunks[0]?.length).toBe(DEFAULT_CHUNK_SIZE)
    expect(chunks[1]?.startsWith(chunks[0]?.slice(-DEFAULT_CHUNK_OVERLAP) ?? '')).toBe(true)
  })

  it('overlaps hard-cut pieces without losing content', () => {
    const text = 'a'.repeat(1000)
    const chunks = chunkText(text, { size: 400, overlap: 100 })
    expect(chunks.map((chunk) => chunk.length)).toEqual([400, 400, 400])
    expect(chunks[1]?.slice(0, 100)).toBe(chunks[0]?.slice(-100))
    expect(chunks[2]?.slice(0, 100)).toBe(chunks[1]?.slice(-100))
    // 1000 个字符全部被覆盖，没有跳字
    expect(chunks[chunks.length - 1]?.endsWith('a'.repeat(100))).toBe(true)
  })

  it('returns [] for empty or whitespace-only text', () => {
    expect(chunkText('')).toEqual([])
    expect(chunkText('   \n\n \r\n ')).toEqual([])
  })

  it('prefers paragraph and newline boundaries over hard cutting', () => {
    const lines = ['一'.repeat(300), '二'.repeat(300), '三'.repeat(300)]
    const chunks = chunkText(lines.join('\n'), { size: 500, overlap: 50 })
    expect(chunks).toEqual(lines)

    const paragraphs = ['p'.repeat(300), 'q'.repeat(300)]
    const grouped = chunkText(paragraphs.join('\n\n'), { size: 800, overlap: 100 })
    expect(grouped).toHaveLength(1)
    expect(grouped[0]).toContain('q'.repeat(300))
  })

  it('clamps overlap below the chunk size', () => {
    const chunks = chunkText('b'.repeat(100), { size: 10, overlap: 100 })
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(10)
  })
})

describe('tokenize', () => {
  it('matches the tool catalog tokenization (whole segment + bigrams)', () => {
    expect(tokenize('检查磁盘使用率')).toEqual([
      '检查磁盘使用率',
      '检查',
      '查磁',
      '磁盘',
      '盘使',
      '使用',
      '用率',
    ])
    expect(tokenize('Docker 容器 Logs_2024')).toEqual(['docker', 'logs_2024', '容器', '容器'])
    expect(tokenize('')).toEqual([])
  })
})

describe('keywordScore', () => {
  it('weights repeated hits higher than a single hit', () => {
    const once = keywordScore('磁盘', '磁盘')
    const thrice = keywordScore('磁盘', '磁盘 磁盘 磁盘')
    expect(once).toBeGreaterThan(0)
    expect(thrice).toBeGreaterThan(once)
  })

  it('returns 0 when nothing matches or the query is blank', () => {
    expect(keywordScore('磁盘', '内存不足')).toBe(0)
    expect(keywordScore('   ', '磁盘')).toBe(0)
    expect(keywordScore('nginx', '')).toBe(0)
  })
})

describe('cosine', () => {
  it('handles identical, orthogonal, zero and mismatched vectors', () => {
    expect(cosine([1, 2, 3], [1, 2, 3])).toBeCloseTo(1, 10)
    expect(cosine([1, 0], [0, 1])).toBe(0)
    expect(cosine([0, 0], [1, 1])).toBe(0)
    expect(cosine([1, 2], [1, 2, 3])).toBe(0)
    expect(cosine([], [])).toBe(0)
    expect(cosine([1, 2], [-1, -2])).toBeCloseTo(-1, 10)
  })
})

describe('retrieve', () => {
  it('ranks Chinese documents by keyword overlap', async () => {
    const documents = [
      makeDocument('disk', '磁盘使用率过高时请清理临时文件'),
      makeDocument('memory', '内存占用过高时请重启服务'),
    ]
    const hits = await retrieve({ documents, query: '磁盘空间不足' })
    expect(hits[0]?.documentId).toBe('disk')
    expect(hits[0]?.source).toBe('keyword')
    expect(hits[0]?.keywordScore).toBeGreaterThan(0)
    expect(hits[0]?.vectorScore).toBe(0)
  })

  it('ranks English documents by keyword overlap', async () => {
    const documents = [
      makeDocument('pg', 'postgres backup and restore guide'),
      makeDocument('nginx', 'nginx restart and reload guide'),
    ]
    const hits = await retrieve({ documents, query: 'nginx restart' })
    expect(hits[0]?.documentId).toBe('nginx')
  })

  it('handles mixed Chinese and English queries', async () => {
    const documents = [
      makeDocument('docker', 'docker 容器日志排查手册'),
      makeDocument('redis', 'redis 缓存淘汰策略'),
    ]
    const hits = await retrieve({ documents, query: 'docker 容器 日志' })
    expect(hits[0]?.documentId).toBe('docker')
  })

  it('returns [] for blank queries or empty documents', async () => {
    const documents = [makeDocument('a', '磁盘')]
    expect(await retrieve({ documents, query: '   ' })).toEqual([])
    expect(await retrieve({ documents: [], query: '磁盘' })).toEqual([])
    expect(await retrieve({ documents: [makeDocument('empty', '   ')], query: '磁盘' })).toEqual([])
  })

  it('filters archived documents', async () => {
    const documents = [
      makeDocument('live', '磁盘 检查', { archived: false }),
      makeDocument('gone', '磁盘 磁盘 磁盘 检查', { archived: true }),
    ]
    const hits = await retrieve({ documents, query: '磁盘' })
    expect(hits.map((hit) => hit.documentId)).toEqual(['live'])
  })

  it('keeps same-project and global documents when filtering by projectAlias', async () => {
    const documents = [
      makeDocument('a', '磁盘 检查', { projectAlias: 'alpha' }),
      makeDocument('b', '磁盘 检查', { projectAlias: 'beta' }),
      makeDocument('global', '磁盘 检查'),
    ]
    const scoped = await retrieve({ documents, query: '磁盘', projectAlias: 'alpha' })
    expect(scoped.map((hit) => hit.documentId).sort()).toEqual(['a', 'global'])

    const all = await retrieve({ documents, query: '磁盘' })
    expect(all.map((hit) => hit.documentId).sort()).toEqual(['a', 'b', 'global'])
  })

  it('limits results to topK', async () => {
    const documents = ['a', 'b', 'c', 'd', 'e'].map((id) => makeDocument(id, `needle ${id}`))
    const hits = await retrieve({ documents, query: 'needle', topK: 2 })
    expect(hits).toHaveLength(2)
    const defaults = await retrieve({ documents, query: 'needle' })
    expect(defaults).toHaveLength(5)
  })

  it('fuses keyword and vector rankings with RRF and labels sources', async () => {
    const table: Record<string, number[]> = {
      alpha: [1, 0],
      'alpha only keyword': [0, 1],
      'vector magnet': [1, 0],
      'both alpha and vector': [0.7, 0.714],
    }
    const embed: EmbedFn = async (texts) => texts.map((text) => table[text] ?? [0, 1])
    const documents = [
      makeDocument('keyword-only', 'alpha only keyword'),
      makeDocument('vector-only', 'vector magnet'),
      makeDocument('hybrid', 'both alpha and vector'),
    ]
    const hits = await retrieve({ documents, query: 'alpha', embed })
    const byId = new Map(hits.map((hit) => [hit.documentId, hit]))

    const hybrid = byId.get('hybrid')
    expect(hybrid?.source).toBe('hybrid')
    expect(hybrid?.score).toBeCloseTo(1 / (RRF_K + 1) + 1 / (RRF_K + 2), 10)
    expect(hybrid?.keywordScore).toBeGreaterThan(0)
    expect(hybrid?.vectorScore).toBeGreaterThan(0)
    expect(hits[0]?.documentId).toBe('hybrid')

    expect(byId.get('keyword-only')?.source).toBe('keyword')
    expect(byId.get('keyword-only')?.score).toBeCloseTo(1 / (RRF_K + 2), 10)
    expect(byId.get('vector-only')?.source).toBe('vector')
    expect(byId.get('vector-only')?.keywordScore).toBe(0)
  })

  it('falls back to keyword ranking when embed throws', async () => {
    const documents = [makeDocument('a', '磁盘检查手册'), makeDocument('b', '内存检查手册')]
    const failing: EmbedFn = async () => {
      throw new Error('embedding service unavailable')
    }
    const baseline = await retrieve({ documents, query: '磁盘检查' })
    const fallback = await retrieve({ documents, query: '磁盘检查', embed: failing })
    expect(fallback).toEqual(baseline)
    expect(fallback[0]?.source).toBe('keyword')
  })

  it('falls back to keyword ranking when embed returns malformed vectors', async () => {
    const documents = [makeDocument('a', '磁盘检查手册')]
    const short = await retrieve({
      documents,
      query: '磁盘',
      embed: async () => [[1, 0]],
    })
    expect(short[0]?.source).toBe('keyword')

    const notVectors = await retrieve({
      documents,
      query: '磁盘',
      embed: async (texts) => texts.map(() => [Number.NaN]),
    })
    expect(notVectors[0]?.source).toBe('keyword')
  })

  it('does not lose chunks from long documents', async () => {
    const content = `${'开头'.repeat(300)}\n\n${'结尾'.repeat(300)}`
    const documents = [makeDocument('long', content)]
    const hits = await retrieve({ documents, query: '结尾', topK: 10 })
    expect(hits.some((hit) => hit.text.includes('结尾'))).toBe(true)
    expect(hits[0]?.documentId).toBe('long')
  })
})
