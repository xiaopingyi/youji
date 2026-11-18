/**
 * 工具类型：内核只认识能力描述，不认识服务器、Shell 或数据库。
 *
 * 与 Python 的 core.tools.types.Tool 对齐；`run` 对应 Python 的 `runner`。
 */

export type JsonSchema = Record<string, unknown>

export type ToolExecutorKind = 'server' | 'client'

export type ToolRunner = (
  arguments_: Record<string, unknown>,
  context?: unknown,
) => string | Promise<string>

export interface ToolMetadata {
  name: string
  description: string
  source: string
  domain: string | null
  tags: readonly string[]
  read_only: boolean
  destructive: boolean
  requires_approval: boolean
  version: string
  defer_loading: boolean
  required_mode: string | null
  executor: ToolExecutorKind
}

export interface Tool extends ToolMetadata {
  parameters: JsonSchema
  run?: ToolRunner
}

export type ToolInput = Partial<Omit<Tool, 'name' | 'description'>> &
  Pick<Tool, 'name' | 'description'>

export type ToolDescriptor = ToolMetadata

const normalizedTools = new WeakSet<object>()

function defaultParameters(): JsonSchema {
  return { type: 'object', properties: {} }
}

/** 补齐默认值并冻结，等价于 Python 的 frozen dataclass。 */
export function createTool(input: ToolInput): Tool {
  if (normalizedTools.has(input)) return input as Tool
  const tool: Tool = Object.freeze({
    name: input.name,
    description: input.description ?? '',
    source: input.source ?? 'builtin',
    domain: input.domain ?? null,
    tags: Object.freeze([...(input.tags ?? [])]),
    read_only: input.read_only ?? true,
    destructive: input.destructive ?? false,
    requires_approval: input.requires_approval ?? false,
    version: input.version ?? '1.0',
    defer_loading: input.defer_loading ?? false,
    required_mode: input.required_mode ?? null,
    executor: input.executor ?? 'server',
    parameters: input.parameters ?? defaultParameters(),
    run: input.run,
  })
  normalizedTools.add(tool)
  return tool
}

export function isTool(value: unknown): value is Tool {
  return typeof value === 'object' && value !== null && normalizedTools.has(value)
}

/** 工具元数据快照，对应 Python 的 ToolDescriptor.as_dict。 */
export function toolDescriptor(tool: Tool): ToolDescriptor {
  return {
    name: tool.name,
    description: tool.description,
    source: tool.source,
    domain: tool.domain,
    tags: [...tool.tags],
    read_only: tool.read_only,
    destructive: tool.destructive,
    requires_approval: tool.requires_approval,
    version: tool.version,
    defer_loading: tool.defer_loading,
    required_mode: tool.required_mode,
    executor: tool.executor,
  }
}
