import { bm25Rank } from '@ops-agent/core-tools'

import type { ToolDeps, ToolHandler } from './types'

export function discoveryHandlers(deps: ToolDeps): Record<string, ToolHandler> {
  return {
    search_tools: async (_tool, arguments_, { mcp }) => {
      const query = String(arguments_.query ?? '').trim()
      if (!query) return { content: 'query 不能为空', isError: true }
      const topK = Math.max(1, Math.min(Math.trunc(Number(arguments_.top_k ?? 5)) || 5, 10))
      const pool = [...deps.tools, ...(mcp?.tools ?? [])].filter(
        (item) => item.name !== 'search_tools',
      )
      const ranked = bm25Rank(
        pool.map((item) => ({
          name: item.name,
          description: item.description ?? '',
          source: 'builtin',
          domain: null,
          tags: [],
          read_only: true,
          destructive: false,
          requires_approval: false,
          version: '1',
          defer_loading: false,
          required_mode: null,
          executor: 'server',
          parameters: {},
        })),
        query,
      ).slice(0, topK)
      for (const item of ranked) {
        const match = pool.find((candidate) => candidate.name === item.tool.name)
        if (match) deps.discoveredTools.set(match.name, match)
      }
      return {
        content: JSON.stringify({
          query,
          matches: ranked.map((item) => ({
            name: item.tool.name,
            description: item.tool.description,
            score: item.score,
          })),
        }),
      }
    },
  }
}
