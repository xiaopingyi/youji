/**
 * 工具目录：聚合内置、MCP、自定义工具，并按需检索、延迟加载。
 *
 * 对齐 Python backend/src/core/tool_catalog.py：BM25 + 向量 RRF 混合检索，
 * 小目录全量暴露，大目录只暴露常驻工具、按问题预取和 search_tools 元工具。
 */

import { bm25Rank } from './bm25'
import { BM25_FUSION_DEPTH, fuseRankings, VECTOR_TOP_K } from './fusion'
import { createTool, toolDescriptor, type Tool, type ToolDescriptor, type ToolInput } from './tool'
import { embedRankTools, type ToolEmbedder } from './vector'

export const TOOL_SEARCH_NAME = 'search_tools'
export const DEFERRED_LOADING_THRESHOLD = 10
export const PRELOAD_TOP_K = 3
export const STATIC_MAX_TOOLS = 30
export const STATIC_PRELOAD_CANDIDATES = 24
export const STATIC_PRELOAD_TOP_K = 8

export const TOOL_SEARCH_PROMPT = `
工具发现：
- 当前只加载了常用工具。如果缺少合适的工具，先调用 search_tools 检索工具目录（内置、MCP、自定义工具）。
- search_tools 返回的工具会在下一轮加入可用列表；不要调用列表之外的工具名。`

export interface ToolCatalogOptions {
  embedder?: ToolEmbedder | null
}

export interface SearchOptions {
  hybrid?: boolean
}

export interface VisibleToolsResult {
  tools: Record<string, Tool>
  preloaded: string[]
}

export interface SearchPayload {
  content: string
  names: string[]
}

type ToolGroup = Iterable<ToolInput> | Record<string, ToolInput>

function isToolIterable(group: ToolGroup): group is Iterable<ToolInput> {
  return typeof (group as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function'
}

function looksLikeToolArray(value: readonly unknown[]): boolean {
  return value.every(
    (item) =>
      typeof item === 'object' &&
      item !== null &&
      typeof (item as { name?: unknown }).name === 'string',
  )
}

function toolGroups(groups: ToolGroup | readonly ToolGroup[]): readonly ToolGroup[] {
  if (Array.isArray(groups) && !looksLikeToolArray(groups)) {
    return groups as readonly ToolGroup[]
  }
  return [groups as ToolGroup]
}

function normalizeLimit(value: number | undefined, fallback = 6): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.trunc(value))
}

function parseTopK(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric) || numeric === 0) return 6
  return Math.trunc(numeric)
}

export class ToolCatalog {
  private readonly tools = new Map<string, Tool>()
  private readonly normalized = new WeakMap<object, Tool>()
  private readonly loaded = new Set<string>()
  private readonly embedder: ToolEmbedder | null
  private cachedSearchTool: Tool | null = null

  constructor(groups: ToolGroup | readonly ToolGroup[] = [], options: ToolCatalogOptions = {}) {
    this.embedder = options.embedder ?? null
    for (const group of toolGroups(groups)) {
      if (isToolIterable(group)) {
        for (const tool of group) this.register(tool)
      } else {
        for (const tool of Object.values(group)) this.register(tool)
      }
    }
  }

  get size(): number {
    return this.tools.size
  }

  /** 同名不同实例视为冲突；同一实例重复注册是幂等的（对齐 Python）。 */
  register(input: ToolInput): Tool {
    const tool = this.normalize(input)
    const existing = this.tools.get(tool.name)
    if (existing !== undefined && existing !== tool) {
      throw new Error(`工具名冲突：${tool.name}`)
    }
    this.tools.set(tool.name, tool)
    return tool
  }

  private normalize(input: ToolInput): Tool {
    const cached = this.normalized.get(input)
    if (cached !== undefined) return cached
    const tool = createTool(input)
    this.normalized.set(input, tool)
    return tool
  }

  list(): Tool[] {
    return [...this.tools.values()]
  }

  all(): Record<string, Tool> {
    const result: Record<string, Tool> = {}
    for (const [name, tool] of this.tools) result[name] = tool
    return result
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name)
  }

  has(name: string): boolean {
    return this.tools.has(name)
  }

  descriptors(): ToolDescriptor[] {
    return this.list().map(toolDescriptor)
  }

  hasDeferredTools(): boolean {
    return this.list().some((tool) => tool.defer_loading)
  }

  /** 纯 BM25 检索（同步），用于预取和不需要向量的场景。 */
  searchLexical(query: string, limit = 6): Tool[] {
    const lowered = query.trim().toLowerCase()
    if (!lowered) return []
    const normalized = normalizeLimit(limit)
    if (normalized === 0) return []
    return bm25Rank(this.list(), lowered)
      .slice(0, normalized)
      .map((item) => item.tool)
  }

  /** BM25 + 向量 RRF 混合检索；向量不可用时自动退回 BM25。 */
  async search(query: string, limit = 6, options: SearchOptions = {}): Promise<Tool[]> {
    const lowered = query.trim().toLowerCase()
    if (!lowered) return []
    const normalized = normalizeLimit(limit)
    if (normalized === 0) return []

    const ranked = bm25Rank(this.list(), lowered)
    const hybrid = options.hybrid ?? true
    const vectorRanked =
      hybrid && this.embedder !== null
        ? await embedRankTools(
            this.list(),
            lowered,
            this.embedder,
            Math.max(VECTOR_TOP_K, normalized),
          )
        : []
    if (vectorRanked.length === 0) {
      return ranked.slice(0, normalized).map((item) => item.tool)
    }

    const fused = fuseRankings(
      ranked.slice(0, BM25_FUSION_DEPTH).map((item) => item.tool.name),
      vectorRanked.map((item) => item.tool.name),
    )
    const matches: Tool[] = []
    for (const name of fused) {
      const tool = this.tools.get(name)
      if (tool !== undefined) matches.push(tool)
      if (matches.length >= normalized) break
    }
    return matches
  }

  async searchPayload(query: string, limit = 6): Promise<SearchPayload> {
    const matches = await this.search(query, limit)
    const payload = {
      query,
      matched: matches.map((tool) => ({
        ...toolDescriptor(tool),
        parameters: tool.parameters,
      })),
      note:
        matches.length > 0
          ? '匹配工具已加入下一轮可用工具列表。'
          : '没有匹配工具，可以换关键词重试。',
    }
    return {
      content: JSON.stringify(payload),
      names: matches.map((tool) => tool.name),
    }
  }

  searchToolsTool(): Tool {
    if (this.cachedSearchTool === null) {
      this.cachedSearchTool = createTool({
        name: TOOL_SEARCH_NAME,
        description:
          '按关键词检索工具目录（内置、MCP、自定义工具）。当现有工具不够用时先调用它；' +
          '匹配到的工具会在下一轮加入可用列表。',
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: '能力关键词，例如 磁盘、日志、echo',
            },
            top_k: {
              type: 'integer',
              description: '最多返回几个工具（1-10）',
              minimum: 1,
              maximum: 10,
            },
          },
          required: ['query'],
        },
        source: 'builtin',
        domain: 'meta',
        tags: ['meta', 'search'],
        run: async (arguments_) => {
          const query = String(arguments_['query'] ?? '')
          const { content, names } = await this.searchPayload(query, parseTopK(arguments_['top_k']))
          // 命中工具进入下一轮可用列表；等价于 Python 运行时对 matched 的回填。
          this.loadTools(names)
          return content
        },
      })
    }
    return this.cachedSearchTool
  }

  /** Python 命名兼容。 */
  searchTool(): Tool {
    return this.searchToolsTool()
  }

  loadTools(names: readonly string[]): string[] {
    const added: string[] = []
    for (const name of names) {
      if (!this.tools.has(name) || this.loaded.has(name)) continue
      this.loaded.add(name)
      added.push(name)
    }
    return added
  }

  loadedTools(): string[] {
    return [...this.loaded]
  }

  loadedToolNames(): string[] {
    return this.loadedTools()
  }

  clearLoadedTools(): void {
    this.loaded.clear()
  }

  /**
   * 首轮可见工具：目录 ≤10 个时全量暴露；更大时只暴露常驻工具、
   * 按问题预取 Top-N 延迟工具，并补上 search_tools 元工具。
   */
  visibleTools(
    query: string | null = null,
    prefetchLimit: number = PRELOAD_TOP_K,
  ): VisibleToolsResult {
    const tools = this.list()
    if (tools.length <= DEFERRED_LOADING_THRESHOLD) {
      return { tools: this.all(), preloaded: [] }
    }

    const visible: Record<string, Tool> = {}
    for (const tool of tools) {
      if (!tool.defer_loading) visible[tool.name] = tool
    }

    const preloaded: string[] = []
    if (query !== null && query.trim()) {
      const limit = normalizeLimit(prefetchLimit)
      if (limit > 0) {
        for (const tool of this.searchLexical(query, limit)) {
          if (!tool.defer_loading) continue
          visible[tool.name] = tool
          preloaded.push(tool.name)
        }
      }
    }

    for (const name of this.loaded) {
      const tool = this.tools.get(name)
      if (tool !== undefined) visible[name] = tool
    }

    if (this.hasDeferredTools()) {
      visible[TOOL_SEARCH_NAME] = this.searchToolsTool()
    }
    return { tools: visible, preloaded }
  }

  /**
   * 固定工具集：常驻工具 + 按问题预取的延迟工具，永不含 search_tools。
   * 用于不支持运行中变更工具列表的模型网关。
   */
  staticTools(question: string | null = null): Record<string, Tool> {
    const tools = this.list()
    if (tools.length <= STATIC_MAX_TOOLS) return this.all()

    const visible: Record<string, Tool> = {}
    for (const tool of tools) {
      if (!tool.defer_loading) visible[tool.name] = tool
    }
    if (question !== null && question.trim()) {
      let added = 0
      for (const tool of this.searchLexical(question, STATIC_PRELOAD_CANDIDATES)) {
        if (!tool.defer_loading || tool.name in visible) continue
        visible[tool.name] = tool
        added += 1
        if (added >= STATIC_PRELOAD_TOP_K) break
      }
    }
    return visible
  }
}
