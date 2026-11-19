import type { AgentTool } from '@ops-agent/core-agent'
import {
  ProjectMemoryError,
  embedTexts,
  redactText,
  resolveEmbeddingConfig,
  upsertProjectMemory,
} from '@ops-agent/core-app'
import { getRun, getSession } from '@ops-agent/core-db'

import type { ToolDeps, ToolHandler } from './types'

export const memoryTools: AgentTool[] = [
  {
    name: 'remember_fact',
    description:
      '把一条稳定的项目事实写入长期记忆。只在用户明确陈述或工具结果证实时使用，例如版本、路径、端口、部署位置、配置项、依赖关系；不要记录临时状态、日志原文或未确认的猜测。已有同一实体的同一属性会自动生成新版本。用户明确说“所有项目/全局”时 scope=global，否则用 project。',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '一句可独立理解的事实，不要写“记住”' },
        entity: { type: 'string', description: '对象，例如 moviepilot、postgres、xinjiapo' },
        predicate: { type: 'string', description: '属性，例如 版本、数据目录、部署位置' },
        environment: { type: 'string', description: '服务器/环境别名，可选' },
        scope: { type: 'string', enum: ['project', 'global'], description: '默认 project' },
        kind: {
          type: 'string',
          enum: ['fact', 'preference', 'decision', 'environment', 'pitfall'],
          description: '默认 fact',
        },
        title: { type: 'string', description: '可选短标题' },
        keywords: {
          type: 'array',
          items: { type: 'string' },
          description: '便于检索的关键词',
        },
      },
      required: ['content', 'entity', 'predicate'],
    },
    read_only: false,
    destructive: false,
    requires_approval: false,
    always_ask: false,
    executor: 'server',
  },
]

export function memoryHandlers(deps: ToolDeps): Record<string, ToolHandler> {
  return {
    remember_fact: async (_tool, arguments_, { runId }) => {
      const run = runId ? getRun(deps.db, runId) : null
      const session = run ? getSession(deps.db, run.sessionId) : null
      const requestedScope = String(arguments_.scope ?? 'project').trim().toLowerCase()
      const scope = requestedScope === 'global' ? 'global' : 'project'
      const workspaceId =
        String(arguments_.workspace_id ?? '').trim() || session?.workspaceId || ''
      if (scope === 'project' && !workspaceId) {
        return { content: '当前会话未绑定工作区，无法写入项目记忆', isError: true }
      }
      const targetScope = scope === 'global' ? 'global' : workspaceId
      const contentRaw = String(arguments_.content ?? '').trim()
      const entity = String(arguments_.entity ?? '').trim()
      const predicate = String(arguments_.predicate ?? '').trim()
      if (!contentRaw || !entity || !predicate) {
        return { content: 'content/entity/predicate 不能为空', isError: true }
      }
      const content = redactText(contentRaw)
      const environment = String(arguments_.environment ?? '').trim() || null
      const kind = String(arguments_.kind ?? 'fact').trim() || 'fact'
      const title = String(arguments_.title ?? '').trim() || null
      const keywords = Array.isArray(arguments_.keywords)
        ? arguments_.keywords.map((item) => String(item).trim()).filter(Boolean).slice(0, 12)
        : []
      if (!deps.memory) return { content: '记忆内核未初始化，无法写入记忆', isError: true }
      let embedding: number[] | null = null
      let embeddingModel: string | null = null
      const config = resolveEmbeddingConfig(deps.db)
      if (config) {
        try {
          const [vector] = await embedTexts(config, [content])
          embedding = vector ?? null
          if (embedding) embeddingModel = `${config.baseUrl}|${config.model}`
        } catch {
          embedding = null
        }
      }
      let written
      try {
        // Agent 写入是模型推断：不冒充用户确认，取值变化时进冲突待确认而不是覆盖。
        written = upsertProjectMemory(
          deps.memory,
          targetScope,
          {
            entity,
            predicate,
            value: content,
            environment,
            kind,
            title,
            keywords,
            source: 'agent',
            sourceLevel: 'assistant_inferred',
            origin: 'agent',
            opSource: 'agent',
            evidence: [{ sourceType: 'run', sourceId: runId ?? 'unknown', readable: true }],
            ...(embedding ? { embedding, embeddingModel } : {}),
          },
          { replaces: false },
        )
      } catch (error) {
        if (error instanceof ProjectMemoryError) {
          return {
            content:
              error.status === 409
                ? '这条事实已被用户遗忘，未自动写回；如确需恢复请让用户手动确认'
                : error.message,
            isError: true,
          }
        }
        throw error
      }
      const conflict = written.view.status === 'conflict'
      return {
        content: JSON.stringify({
          written: true,
          action: conflict ? 'conflict' : written.action,
          ...(conflict ? { note: '与已有取值不同，已记为待用户确认，原值保留' } : {}),
          scope,
          memory_id: written.view.id,
          environment,
          entity,
          predicate,
        }),
      }
    },
  }
}
