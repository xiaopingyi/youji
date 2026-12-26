import { createHash } from 'node:crypto'

import type { AgentTool } from './types'

/**
 * 审批绑定的是“工具定义”，不只是名字和参数：
 * 同名工具在审批后被改成不同的实现（例如自定义 HTTP 的 method/url 变化），
 * 用户批准的操作就已经变了。指纹覆盖模型可见定义与实际执行定义的摘要。
 */
export function toolFingerprint(tool: AgentTool): string {
  const definition = {
    name: tool.name,
    description: tool.description ?? '',
    parameters: sortDeep(tool.parameters ?? {}),
    read_only: tool.read_only === true,
    destructive: tool.destructive === true,
    requires_approval: tool.requires_approval === true,
    always_ask: tool.always_ask === true,
    executor: tool.executor ?? 'server',
    source: tool.source ?? 'builtin',
    config_digest: tool.config_digest ?? '',
  }
  return createHash('sha256').update(JSON.stringify(definition)).digest('hex')
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, sortDeep((value as Record<string, unknown>)[key])]),
    )
  }
  return value
}
