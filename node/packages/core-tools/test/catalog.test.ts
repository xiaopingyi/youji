import { describe, expect, it } from 'vitest'

import {
  DEFERRED_LOADING_THRESHOLD,
  PRELOAD_TOP_K,
  TOOL_SEARCH_NAME,
  ToolCatalog,
  clearEmbeddingCache,
  fuseRankings,
  type ToolEmbedder,
} from '../src/index'
import { CORPUS_TOOL_NAMES, buildCorpus, contractTool, makeTool } from './fixtures'

interface SearchPayloadShape {
  query: string
  matched: Array<{ name: string; parameters?: Record<string, unknown> }>
  note: string
}

describe('ToolCatalog corpus and registration', () => {
  it('builds a fixed corpus of at least 15 tools from contracts/tools.json', () => {
    const tools = buildCorpus()
    expect(CORPUS_TOOL_NAMES.length).toBeGreaterThanOrEqual(15)
    expect(tools).toHaveLength(CORPUS_TOOL_NAMES.length)
    expect(tools.map((tool) => tool.name)).toEqual([...CORPUS_TOOL_NAMES])

    const catalog = new ToolCatalog(tools)
    expect(catalog.list()).toHaveLength(CORPUS_TOOL_NAMES.length)
    expect(catalog.size).toBe(CORPUS_TOOL_NAMES.length)
  })

  it('exposes contract metadata including executor and required_mode', () => {
    const catalog = new ToolCatalog([
      contractTool('check_disk_usage'),
      contractTool('client__echo'),
    ])
    const descriptors = catalog.descriptors()

    expect(descriptors.find((item) => item.name === 'check_disk_usage')).toMatchObject({
      source: 'builtin',
      domain: 'server',
      tags: ['disk', 'readonly'],
      read_only: true,
      destructive: false,
      version: '1.0',
      defer_loading: false,
      required_mode: null,
      executor: 'server',
    })
    expect(descriptors.find((item) => item.name === 'client__echo')).toMatchObject({
      source: 'client',
      domain: 'client',
      executor: 'client',
    })
    expect(catalog.get('client__echo')?.executor).toBe('client')
    expect(catalog.has('missing_tool')).toBe(false)
  })

  it('allows re-registering the same instance but rejects a name conflict', () => {
    const catalog = new ToolCatalog()
    const tool = makeTool('dup_tool', '查询状态')

    expect(catalog.register(tool)).toBe(tool)
    expect(catalog.register(tool)).toBe(tool)
    expect(() => catalog.register(makeTool('dup_tool', '另一个工具'))).toThrow(
      '工具名冲突：dup_tool',
    )
  })

  it('rejects duplicate names across constructor groups', () => {
    expect(
      () => new ToolCatalog([makeTool('same_name', '第一个'), makeTool('same_name', '第二个')]),
    ).toThrow('工具名冲突：same_name')
  })
})

describe('ToolCatalog visibility policy', () => {
  it('exposes every tool when the catalog has at most 10 tools', () => {
    const catalog = new ToolCatalog(
      buildCorpus({
        names: CORPUS_TOOL_NAMES.slice(0, DEFERRED_LOADING_THRESHOLD),
        deferred: ['check_disk_usage'],
      }),
    )

    const visible = catalog.visibleTools('磁盘')

    expect(Object.keys(visible.tools)).toHaveLength(DEFERRED_LOADING_THRESHOLD)
    // 小目录连 defer_loading 工具也直接暴露，且不带 search_tools。
    expect(visible.tools['check_disk_usage']).toBeDefined()
    expect(visible.tools[TOOL_SEARCH_NAME]).toBeUndefined()
    expect(visible.preloaded).toEqual([])
  })

  it('defers tools and adds search_tools once the catalog exceeds 10', () => {
    const names = CORPUS_TOOL_NAMES.slice(0, DEFERRED_LOADING_THRESHOLD + 1)
    const catalog = new ToolCatalog(buildCorpus({ names, deferred: ['docker_logs'] }))

    const visible = catalog.visibleTools()

    expect(Object.keys(visible.tools)).toHaveLength(names.length)
    expect(visible.tools['docker_logs']).toBeUndefined()
    expect(visible.tools[TOOL_SEARCH_NAME]).toBeDefined()
    expect(catalog.visibleTools('').tools['docker_logs']).toBeUndefined()
  })

  it('prefetches deferred matches by question, capped by prefetchLimit', () => {
    const catalog = new ToolCatalog(buildCorpus())

    const visible = catalog.visibleTools('k8s pod 日志')
    expect(visible.preloaded[0]).toBe('k8s_logs')
    expect(visible.preloaded).toHaveLength(PRELOAD_TOP_K)
    expect(visible.tools['k8s_logs']).toBeDefined()
    expect(visible.tools[TOOL_SEARCH_NAME]).toBeDefined()

    const single = catalog.visibleTools('k8s pod 日志', 1)
    expect(single.preloaded).toEqual(['k8s_logs'])
  })

  it('does not list non-deferred matches as prefetched', () => {
    const catalog = new ToolCatalog(buildCorpus())

    const visible = catalog.visibleTools('磁盘')

    expect(visible.tools['check_disk_usage']).toBeDefined()
    expect(visible.preloaded).toEqual([])
  })

  it('never calls the embedder for prefetch', () => {
    let embeddedTexts = 0
    const embedder: ToolEmbedder = async (texts) => {
      embeddedTexts += texts.length
      return texts.map(() => [1, 0, 0])
    }
    const catalog = new ToolCatalog(buildCorpus(), { embedder })

    catalog.visibleTools('k8s pod 日志')

    expect(embeddedTexts).toBe(0)
  })
})

describe('ToolCatalog search and deferred loading', () => {
  it('enforces the search limit and handles blank queries', async () => {
    const catalog = new ToolCatalog(buildCorpus())

    expect(await catalog.search('k8s', 2)).toHaveLength(2)
    expect(await catalog.search('   ', 5)).toEqual([])
    expect(await catalog.search('完全不存在的关键词xyz', 5)).toEqual([])
  })

  it('adds search_tools matches to loadedTools for the next turn', async () => {
    const catalog = new ToolCatalog(buildCorpus())
    const searchTool = catalog.searchToolsTool()

    expect(searchTool.name).toBe(TOOL_SEARCH_NAME)
    expect(searchTool.parameters).toMatchObject({ type: 'object' })
    expect(catalog.loadedTools()).toEqual([])

    const content = await searchTool.run?.({ query: 'k8s pod 日志', top_k: 2 })
    expect(typeof content).toBe('string')

    const payload = JSON.parse(content as string) as SearchPayloadShape
    expect(payload.matched.map((item) => item.name)).toEqual(['k8s_logs', 'k8s_delete_pod'])
    expect(payload.matched[0]?.parameters).toBeDefined()
    expect(payload.note).toContain('下一轮')

    // 命中结果进入下一轮；未加载的延迟工具仍在可见列表之外。
    expect(catalog.loadedTools()).toEqual(['k8s_logs', 'k8s_delete_pod'])
    const next = catalog.visibleTools()
    expect(next.tools['k8s_logs']).toBeDefined()
    expect(next.tools['k8s_delete_pod']).toBeDefined()
    expect(next.preloaded).toEqual([])
    expect(catalog.loadTools(['missing', 'k8s_logs'])).toEqual([])
  })
})

describe('ToolCatalog hybrid retrieval', () => {
  it('recalls a semantic match through RRF when BM25 has no overlap', async () => {
    const names = CORPUS_TOOL_NAMES.filter((name) => name !== 'search_wiki')
    const tools = [
      ...buildCorpus({ names }),
      makeTool('custom__weather', '查询指定城市天气', {
        domain: 'weather',
        tags: ['weather'],
        defer_loading: true,
        source: 'custom_http',
      }),
    ]
    const embedder: ToolEmbedder = (texts) =>
      texts.map((text) => {
        if (text.includes('磁盘') || text.includes('存储')) return [1, 0, 0]
        if (text.includes('天气')) return [0, 1, 0]
        return [0, 0, 1]
      })
    clearEmbeddingCache(embedder)
    const catalog = new ToolCatalog(tools, { embedder })

    expect(catalog.searchLexical('存储空间不足', 3)).toEqual([])
    const results = await catalog.search('存储空间不足', 3)
    expect(results[0]?.name).toBe('check_disk_usage')

    // hybrid=false 时严格走 BM25。
    expect(await catalog.search('存储空间不足', 3, { hybrid: false })).toEqual([])
  })

  it('falls back to BM25 when embedding throws or rejects', async () => {
    const failing: ToolEmbedder = async () => {
      throw new Error('embedding down')
    }
    const syncFailing: ToolEmbedder = () => {
      throw new Error('embedding down synchronously')
    }

    for (const embedder of [failing, syncFailing]) {
      clearEmbeddingCache(embedder)
      const catalog = new ToolCatalog(buildCorpus(), { embedder })
      const results = await catalog.search('磁盘', 3)
      expect(results).toHaveLength(1)
      expect(results[0]?.name).toBe('check_disk_usage')
    }
  })

  it('caches tool embeddings and only re-embeds the query', async () => {
    const calls: number[] = []
    const embedder: ToolEmbedder = async (texts) => {
      calls.push(texts.length)
      return texts.map(() => [1, 0, 0])
    }
    clearEmbeddingCache(embedder)
    const catalog = new ToolCatalog(buildCorpus(), { embedder })

    await catalog.search('磁盘')
    await catalog.search('服务')

    expect(calls).toEqual([CORPUS_TOOL_NAMES.length + 1, 1])
  })

  it('fuses rankings with reciprocal rank fusion k=60', () => {
    expect(fuseRankings(['alpha', 'beta', 'gamma'], ['beta', 'gamma'])).toEqual([
      'beta',
      'gamma',
      'alpha',
    ])
    // 两条排名互换时分数相同，按名称升序稳定输出。
    expect(fuseRankings(['b', 'a'], ['a', 'b'])).toEqual(['a', 'b'])
  })
})
