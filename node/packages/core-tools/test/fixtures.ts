/** 测试语料：从 contracts/tools.json 固定挑选 20 个工具，避免手抄描述漂移。 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { createTool, type Tool, type ToolInput } from '../src/index'

interface ContractTool {
  name: string
  description: string
  parameters?: Record<string, unknown>
  source?: string
  domain?: string
  tags?: string[]
  read_only?: boolean
  destructive?: boolean
  version?: string
  defer_loading?: boolean
  required_mode?: string
  executor?: 'server' | 'client'
}

const contractPath = fileURLToPath(new URL('../../../../contracts/tools.json', import.meta.url))
const contractTools = JSON.parse(readFileSync(contractPath, 'utf8')) as ContractTool[]
const contractByName = new Map(contractTools.map((tool) => [tool.name, tool]))

/** 固定语料：20 个来自冻结契约的工具，覆盖中英文描述、多个 domain。 */
export const CORPUS_TOOL_NAMES = [
  'check_disk_usage',
  'check_service_status',
  'list_running_services',
  'restart_service',
  'docker_ps',
  'docker_logs',
  'docker_container_action',
  'k8s_get',
  'k8s_logs',
  'k8s_delete_pod',
  'file_backup_list',
  'file_backup_create',
  'remote_file_read',
  'remote_file_write',
  'run_command',
  'run_diagnostic',
  'search_knowledge',
  'search_wiki',
  'update_plan',
  'read_context_ref',
] as const

const DEFAULT_DEFERRED = new Set<string>([
  'docker_ps',
  'docker_logs',
  'docker_container_action',
  'k8s_get',
  'k8s_logs',
  'k8s_delete_pod',
  'file_backup_list',
  'file_backup_create',
  'remote_file_read',
  'remote_file_write',
])

export function contractTool(name: string, overrides: Partial<ToolInput> = {}): Tool {
  const source = contractByName.get(name)
  if (source === undefined) {
    throw new Error(`contracts/tools.json 缺少工具：${name}`)
  }
  return createTool({
    name: source.name,
    description: source.description,
    parameters: source.parameters ?? { type: 'object', properties: {} },
    source: source.source ?? 'builtin',
    domain: source.domain ?? null,
    tags: source.tags ?? [],
    read_only: source.read_only ?? true,
    destructive: source.destructive ?? false,
    version: source.version ?? '1.0',
    defer_loading: source.defer_loading ?? false,
    required_mode: source.required_mode ?? null,
    executor: source.executor ?? 'server',
    ...overrides,
  })
}

export interface CorpusOptions {
  names?: readonly string[]
  deferred?: readonly string[]
}

export function buildCorpus(options: CorpusOptions = {}): Tool[] {
  const names = options.names ?? CORPUS_TOOL_NAMES
  const deferred = new Set(options.deferred ?? DEFAULT_DEFERRED)
  return names.map((name) => contractTool(name, { defer_loading: deferred.has(name) }))
}

export function makeTool(
  name: string,
  description: string,
  overrides: Partial<ToolInput> = {},
): Tool {
  return createTool({
    name,
    description,
    parameters: { type: 'object', properties: {} },
    ...overrides,
  })
}
