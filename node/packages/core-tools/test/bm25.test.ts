import { describe, expect, it } from 'vitest'

import { bm25Rank, queryTerms, tokenize } from '../src/index'
import { buildCorpus, makeTool } from './fixtures'

describe('tokenize', () => {
  it('splits Chinese into the whole segment plus bigrams', () => {
    expect(tokenize('检查磁盘使用率')).toEqual([
      '检查磁盘使用率',
      '检查',
      '查磁',
      '磁盘',
      '盘使',
      '使用',
      '用率',
    ])
  })

  it('keeps English words and underscores intact and handles mixed text', () => {
    expect(tokenize('Docker 容器 Logs_2024')).toEqual(['docker', 'logs_2024', '容器', '容器'])
    const terms = queryTerms('磁盘 磁盘')
    expect(terms.size).toBe(1)
    expect(terms.has('磁盘')).toBe(true)
  })
})

describe('BM25 ranking', () => {
  it('returns no matches for blank or unknown queries', () => {
    const corpus = buildCorpus()
    expect(bm25Rank(corpus, '   ')).toEqual([])
    expect(bm25Rank(corpus, '完全不存在的关键词xyz')).toEqual([])
  })

  it('ranks Chinese queries by description and tags', () => {
    const corpus = buildCorpus()
    expect(bm25Rank(corpus, '磁盘')[0]?.tool.name).toBe('check_disk_usage')
    expect(bm25Rank(corpus, '服务状态')[0]?.tool.name).toBe('check_service_status')
    expect(bm25Rank(corpus, '容器日志')[0]?.tool.name).toBe('docker_logs')
    expect(bm25Rank(corpus, '诊断 内存')[0]?.tool.name).toBe('run_diagnostic')
  })

  it('ranks English queries by name tokens and tags', () => {
    const corpus = buildCorpus()
    expect(bm25Rank(corpus, 'docker logs')[0]?.tool.name).toBe('docker_logs')
    expect(bm25Rank(corpus, 'k8s pod')[0]?.tool.name).toBe('k8s_delete_pod')
  })

  it('ranks mixed Chinese and English queries', () => {
    const corpus = buildCorpus()
    expect(bm25Rank(corpus, 'k8s pod 日志')[0]?.tool.name).toBe('k8s_logs')
    expect(bm25Rank(corpus, 'nginx 服务重启')[0]?.tool.name).toBe('restart_service')
  })

  it('prefers a name hit over repeated description hits', () => {
    const tools = [
      makeTool('weather', '查询状态'),
      makeTool('helper_tool', 'weather weather weather 查询'),
    ]
    const ranked = bm25Rank(tools, 'weather')
    expect(ranked.map((item) => item.tool.name)).toEqual(['weather', 'helper_tool'])
  })

  it('gives name-field tokens three times the weight of description tokens', () => {
    const tools = [makeTool('磁盘管理', '查看状态'), makeTool('helper_tool', '磁盘管理 查看状态')]
    const ranked = bm25Rank(tools, '磁盘 管理')
    expect(ranked[0]?.tool.name).toBe('磁盘管理')
  })

  it('indexes domain and tags with metadata weight', () => {
    const tools = [
      makeTool('plain_tool', '查询状态'),
      makeTool('tagged_tool', '查询状态', { tags: ['磁盘'] }),
      makeTool('domain_tool', '查询状态', { domain: '磁盘' }),
    ]
    const tagged = bm25Rank(tools, '磁盘 状态')
    expect(
      tagged
        .slice(0, 2)
        .map((item) => item.tool.name)
        .sort(),
    ).toEqual(['domain_tool', 'tagged_tool'])
    expect(tagged.at(-1)?.tool.name).toBe('plain_tool')
  })

  it('boosts the full query phrase when it appears verbatim', () => {
    const tools = [
      makeTool('disk_check', '检查磁盘使用率（只读）'),
      makeTool('disk_probe', '磁盘 使用率 拆分 检查'),
    ]

    expect(bm25Rank(tools, '磁盘使用率')[0]?.tool.name).toBe('disk_check')
    // 换成空格分隔后不再有整句加分，切分更全的工具反而靠前。
    expect(bm25Rank(tools, '磁盘 使用率 拆分')[0]?.tool.name).toBe('disk_probe')
  })
})
