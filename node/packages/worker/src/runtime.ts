import {
  createModelClient,
  executeRun,
  readContextRefContent,
  resumeRunAfterApproval,
  type AgentTool,
  type ChatMessage,
  type GateVerdict,
  type ModelClient,
  type ToolExecution,
} from '@ops-agent/core-agent'
import { execSshCommand } from '@ops-agent/core-connect'
import {
  addNote,
  agentVersions,
  appendRunEvent,
  createChange,
  createMemoryEntry,
  createRun,
  createSession,
  decodeMemoryRevisionContent,
  findMemoryEntry,
  getAgent,
  getAppSettings,
  getApproval,
  getDocument,
  getDocumentChunk,
  getMemoryEntry,
  getMemoryRevision,
  getModelProvider,
  getPage,
  getProviderModel,
  getCommandPolicySnapshot,
  getRun,
  getSecret,
  getSession,
  getSessionEvent,
  isPageArchived,
  listChunks,
  listMemoryEntries,
  listModelProviders,
  getLibraryItem,
  listPages,
  listProviderModels,
  listServerTargets,
  listSessions,
  markMemoriesUsed,
  reviseMemoryEntry,
  searchMemoryEntries,
  searchSessionEvents,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import type { RemoteAgentTools } from '@ops-agent/core-app'
import type { OpsMemoryRuntime } from '@ops-agent/memory-ops-adapter'
import type { RetrievalHit } from '@ops-agent/memory-core'
import {
  cosineSimilarity,
  createKnowledgeService,
  embedTexts,
  redactText,
  resolveEmbeddingConfig,
  refreshWikiForWorkspace,
} from '@ops-agent/core-app'
import type { McpToolSet } from './mcp-runtime'
import { taskStates } from '@ops-agent/core-db'
import { evaluateToolCall } from '@ops-agent/core-policy'
import {
  decideCommandPolicy,
  readonlyShellCommand,
  skillReadonlyAllowed,
  analyzeShellReadonly,
  isSensitivePath,
} from '@ops-agent/core-safety'
import { parseSkillPermissions } from '@ops-agent/core-safety'
import type { SkillCommandPolicy } from '@ops-agent/core-safety'
import skillPresets from '../../../../contracts/skill-presets.json'
import { createBuiltinTools, bm25Rank, type ExecFn } from '@ops-agent/core-tools'

import {
  WEB_TOOL_NAMES,
  WORKSPACE_TOOLS,
  executeWorkspaceTool,
  workspaceRoot,
} from './workspace'
import {
  UNTRUSTED_CONTENT_HINT,
  isUntrustedTool,
  markContextTainted,
  sessionContextTainted,
  wrapUntrusted,
} from './untrusted'
import {
  COMMAND_PLAN_TOOL,
  MAX_PLAN_COMMANDS,
  acknowledgePlan,
  matchPlannedCommand,
  parsePlannedCommands,
} from './command-plan'
import { hostOutsideSelection, selectedHostScopes } from './host-scope'
import { LOCAL_TOOLS, decideLocalTool, executeLocalTool } from './local-tools'
import { buildConfigTools } from './config-tools'
import { loadCustomTools } from './custom-tools'
import { applyRunResult } from './task-state'
import { setGoalState, setPlanState } from './goal'
import { taskBriefForRun } from './task-brief'

/** 让模型优先走运行级计划审批，避免逐条命令反复打断用户。 */
const COMMAND_PLAN_HINT =
  '纯只读检查（查看版本、进程、端口、容器、日志、数据库 SELECT、HTTP 健康检查等）直接执行，不要提交计划；只有包含写入、重启、删除、改权限等会改变状态的操作时才调用 propose_command_plan 提交完整命令清单，等待用户一次批准后再执行。读取敏感文件、密钥、环境变量或口令会被强制要求审批。能用一段脚本完成的操作，优先写成一段脚本再提交计划。'
const TLS_CHECK_HINT =
  '检查 HTTPS 证书时必须先用 openssl s_client -connect <host>:443 -servername <域名> 获取实际下发证书；不要把证书文件内容当作线上证书结论。'

const WEB_ACCESS_HINT =
  '访问网页、README、API 文档、搜索资料或找图片时，必须使用 web_fetch / web_search / web_images（只读自动放行），不要用 workspace_shell 执行 curl/wget；后者会触发审批。'

const CONTEXT_TOOLS: AgentTool[] = [
  {
    name: 'read_context_ref',
    description:
      '按 ref 读取被折叠/存档的工具结果原文，可分页。当上下文中的工具结果只显示预览或折叠提示时使用。',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: '上下文引用编号，例如 ctx_...' },
        offset: { type: 'integer', minimum: 0, description: '起始字符位置，默认 0' },
        max_chars: {
          type: 'integer',
          minimum: 500,
          maximum: 8000,
          description: '本次最多返回字符数，默认 6000',
        },
      },
      required: ['ref'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'search_project_context',
    description:
      '检索当前项目的共享资料：项目记忆、知识库文档、服务器 Wiki 和同项目其他会话的历史。当当前上下文缺少项目配置、历史决定或旧会话细节时使用。只读操作。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索问题或关键词' },
        types: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['memory', 'knowledge', 'wiki', 'history'],
          },
          description: '限定检索类型，默认全部',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: '最多返回几条，默认 6',
        },
      },
      required: ['query'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'read_context_source',
    description:
      '按来源 ID 读取项目资料的完整内容：历史事件、项目记忆版本、知识库块或 Wiki 页面。当 search_project_context 只返回片段时使用。只读操作。',
    parameters: {
      type: 'object',
      properties: {
        source_type: {
          type: 'string',
          enum: ['history', 'memory', 'knowledge', 'wiki'],
        },
        source_id: { type: 'string', description: '事件/记忆/知识块 ID' },
        revision_id: { type: 'string', description: '记忆版本 ID；省略时读取当前版本' },
        offset: { type: 'integer', minimum: 0 },
        max_chars: { type: 'integer', minimum: 500, maximum: 8000 },
      },
      required: ['source_type', 'source_id'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'search_session_history',
    description:
      '按关键词检索本会话较早的用户问题、回答和工具结果。当压缩摘要信息不足、需要找回之前排查细节时使用。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: '返回条数，默认 5',
        },
      },
      required: ['query'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'search_tools',
    description:
      '按关键词检索工具目录（内置、MCP、自定义工具）。当现有工具不够用时先调用它；匹配到的工具会在下一轮加入可用列表。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '能力关键词，例如 磁盘、日志、echo' },
        top_k: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: '最多返回几个工具，默认 5',
        },
      },
      required: ['query'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'wiki_read',
    description:
      '读取 Wiki 页面完整原文；可传 page_id，或 server_id + category。search_project_context 只返回摘要，需要完整部署/重启/配置信息时调用本工具。',
    parameters: {
      type: 'object',
      properties: {
        page_id: { type: 'string' },
        workspace_id: { type: 'string' },
        server_id: { type: 'string' },
        category: { type: 'string' },
      },
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'wiki_note_add',
    description: '给 Wiki 页面添加人工备注；备注与采集事实分开。',
    parameters: {
      type: 'object',
      properties: {
        page_id: { type: 'string' },
        content_md: { type: 'string' },
      },
      required: ['page_id', 'content_md'],
    },
    read_only: false,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'propose_batch_change',
    description:
      '把多主机部署/更新整理成变更计划（草稿），本身不执行任何远端操作。每台服务器生成一个执行步骤，可选只读核验与回滚步骤。',
    parameters: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        title: { type: 'string' },
        tool_name: { type: 'string' },
        servers: { type: 'array', items: { type: 'string' }, minItems: 1 },
        arguments: { type: 'object', additionalProperties: true },
        summary: { type: 'string' },
        impact: { type: 'string' },
        verify_tool_name: { type: 'string' },
        verify_arguments: { type: 'object', additionalProperties: true },
        rollback_tool_name: { type: 'string' },
        rollback_arguments: { type: 'object', additionalProperties: true },
      },
      required: ['title', 'tool_name', 'servers', 'arguments'],
    },
    read_only: false,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'wiki_refresh',
    description: '提交只读采集/刷新任务；不改服务器。刷新后按最新事实生成服务器与项目手册。',
    parameters: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        server_id: { type: 'string' },
        mode: { type: 'string', enum: ['quick', 'full'] },
      },
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'upload_to_server',
    description:
      '把已授权本地上传目录中的文件通过 SFTP/agent 通道上传到服务器；远端路径必须为绝对路径。需要人工审批，上传后校验大小并返回 sha256。',
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string', description: '服务器别名' },
        local_path: { type: 'string', description: '本机绝对路径' },
        remote_path: { type: 'string', description: '远端绝对路径' },
        timeout_seconds: {
          type: 'integer',
          minimum: 5,
          maximum: 300,
          description: '超时秒数，默认 30',
        },
      },
      required: ['host', 'local_path', 'remote_path'],
    },
    read_only: false,
    destructive: true,
    requires_approval: true,
    executor: 'server',
  },
  {
    name: 'client__echo',
    description:
      '客户端回显工具：由桌面/网页客户端执行，把 text 原样返回。用于验证客户端工具协议，不访问服务器。',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: '要回显的文本' } },
      required: ['text'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'client',
  },
  {
    name: 'client__local_time',
    description: '客户端本地时间工具：由桌面/网页客户端返回其当前时间，用于验证客户端执行链路。',
    parameters: { type: 'object', properties: {} },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'client',
  },
]

export interface RuntimeOptions {
  db: OpsDatabase
  exec?: ExecFn
  apiKey?: string
  /** 解密模型 provider 的 API Key；未提供时只读环境变量。 */
  decrypt?: (value: string) => string
  model?: ModelClient
  systemPrompt?: string
  maxSteps?: number
  maxTotalTokens?: number
  maxActiveSeconds?: number
  maxToolCalls?: number
  maxCostUsd?: number
  /** 已接入真实执行链路的远端运维工具（文件/备份）。 */
  remoteTools?: RemoteAgentTools
  /** 已启用的 MCP 工具集。 */
  /** 每次运行时加载 MCP 工具，保证运行期间新建的 Server 也能生效。 */
  mcpTools?: () => Promise<McpToolSet>
  permissionMode?: string
  /** 单台 wiki_refresh 需要先做一次只读采集（对齐 Python 的 check_scan 分支）。 */
  scanWorkspace?: (input: {
    workspaceId: string
    servers?: string[]
  }) => Promise<{ id?: unknown; status?: unknown }>
  /** 通用记忆内核；配置后优先使用新库召回，未命中再回退旧记忆表。 */
  memory?: OpsMemoryRuntime
}

export interface RunRuntime {
  model: ModelClient
  tools: AgentTool[]
  callTool: (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
    runId?: string | null,
  ) => Promise<ToolExecution>
  evaluate: (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
  ) => {
    effect: 'allow' | 'ask' | 'deny'
    code: string
    reason: string
  }
  evaluateForRun: (runId: string) => (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
  ) => {
    effect: 'allow' | 'ask' | 'deny'
    code: string
    reason: string
  }
  execute: (runId: string) => Promise<unknown>
  resume: (approvalId: string) => Promise<unknown>
}

export function resolveProvider(db: OpsDatabase): {
  id: string
  baseUrl: string
  model: string
  contextBudgetTokens: number
  maxOutputTokens: number
  protocol: string
  reasoningEffort: string | null
} {
  const providers = listModelProviders(db).filter((row) => row.enabled)
  const provider = providers.find((row) => row.isDefault) ?? providers[0]
  if (!provider) {
    throw new Error('未配置模型服务：请先在设置中添加并启用模型 provider')
  }
  return {
    id: provider.id,
    baseUrl: provider.baseUrl,
    model: provider.model,
    contextBudgetTokens: provider.contextBudgetTokens,
    maxOutputTokens: provider.maxOutputTokens,
    protocol: provider.protocol || 'openai',
    reasoningEffort: provider.reasoningEffort ?? null,
  }
}

/** 模型 provider 的 API Key：优先数据库密钥，解密失败回退显式值/环境变量。 */
export function resolveProviderApiKey(
  db: OpsDatabase,
  providerId: string | null | undefined,
  options: { apiKey?: string; decrypt?: (value: string) => string } = {},
): string | undefined {
  if (providerId) {
    const stored = getSecret(db, `secret://model/${providerId}/apiKey`)
    if (stored && options.decrypt) {
      try {
        const value = options.decrypt(stored.ciphertext)
        if (value) return value
      } catch {
        // 解密失败时回退环境变量，不阻断运行。
      }
    }
  }
  return options.apiKey ?? process.env.OPS_AGENT_API_KEY
}

export function buildRunRuntime(options: RuntimeOptions): RunRuntime {
  const settings = getAppSettings(options.db)
  const budgetDefaults = runtimeBudget(options.db)
  const providerApiKey = (providerId: string | null | undefined): string | undefined =>
    resolveProviderApiKey(options.db, providerId, {
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      ...(options.decrypt ? { decrypt: options.decrypt } : {}),
    })
  const exec: ExecFn =
    options.exec ??
    (async (host, command) => {
      const result = await execSshCommand({ target: { host }, command })
      return { stdout: result.stdout, stderr: result.stderr, code: result.code ?? -1 }
    })

  const builtins = createBuiltinTools({ exec })
  const builtinTools: AgentTool[] = Object.values(builtins).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    read_only: tool.read_only !== false,
    destructive: Boolean(tool.destructive),
    requires_approval: Boolean(tool.requires_approval),
    executor: 'server',
  }))
  const memoryTools: AgentTool[] = [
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

  const clientTools: AgentTool[] = [
    {
      name: 'update_plan',
      description:
        '更新当前任务的待办清单，仅用于复杂任务。跨主机、多检查维度或多阶段写操作开始时先列出 3-6 个可验证步骤；执行中把当前步骤设为 in_progress、完成后设为 completed，同一时间最多一个 in_progress。每次提交完整清单。',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            minItems: 1,
            maxItems: 8,
            items: {
              type: 'object',
              properties: {
                title: { type: 'string', description: '一句可验证的步骤描述' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
              },
              required: ['title', 'status'],
            },
          },
        },
        required: ['items'],
      },
      read_only: true,
      destructive: false,
      requires_approval: false,
      executor: 'server',
    },
    {
      name: 'propose_command_plan',
      description:
        '在多步骤任务开始前提交执行计划和命令清单，用户一次批准后，本运行内工具+主机+命令/路径完全一致的调用自动放行；清单外的命令仍需单独审批。只提交计划，不会执行任何命令。连续执行 3 条以上 Shell 或写文件操作前优先调用。',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: '为什么需要执行这些命令' },
          commands: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_PLAN_COMMANDS,
            items: {
              type: 'object',
              properties: {
                tool: {
                  type: 'string',
                  enum: ['workspace_shell', 'run_shell', 'workspace_write', 'remote_file_write'],
                },
                host: { type: 'string', description: '远程主机别名；本机工具留空' },
                command: { type: 'string', description: 'Shell 工具的完整命令原文' },
                path: { type: 'string', description: '写文件工具的目标路径' },
                purpose: { type: 'string', description: '这条命令或写入的作用' },
              },
              required: ['tool', 'purpose'],
            },
          },
        },
        required: ['commands'],
      },
      read_only: false,
      destructive: false,
      requires_approval: true,
      executor: 'server',
    },
    {
      name: 'complete_goal',
      description: '目标模式专用：目标满足验收标准后调用，停止自动续跑并记录证据',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string' },
          evidence: { type: 'string' },
        },
        required: ['summary'],
      },
      read_only: true,
      destructive: false,
      requires_approval: false,
      executor: 'server',
    },
    {
      name: 'dispatch_subagent',
      description: '派发已发布子智能体执行独立任务（可后台）',
      parameters: {
        type: 'object',
        properties: {
          agent_id: { type: 'string' },
          task: { type: 'string', maxLength: 4000 },
          background: { type: 'boolean' },
        },
        required: ['agent_id', 'task'],
      },
      read_only: true,
      destructive: false,
      requires_approval: false,
      executor: 'server',
    },
    {
      name: 'check_subagent',
      description: '查询当前运行派发的子任务状态与结果',
      parameters: {
        type: 'object',
        properties: { run_id: { type: 'string' } },
        required: ['run_id'],
      },
      read_only: true,
      destructive: false,
      requires_approval: false,
      executor: 'server',
    },
    {
      name: 'AskUserQuestion',
      description: '向用户展示一个或多个问题并等待选择',
      parameters: {
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                header: { type: 'string' },
                question: { type: 'string' },
                options: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: { label: { type: 'string' }, description: { type: 'string' } },
                    required: ['label'],
                  },
                },
              },
              required: ['question'],
            },
          },
        },
        required: ['questions'],
      },
      read_only: false,
      destructive: false,
      requires_approval: false,
      executor: 'client',
    },
  ]
  const configTools = buildConfigTools(options.db)
  const workspaceToolNames = new Set(WORKSPACE_TOOLS.map((tool) => tool.name))
  const localToolNames = new Set(LOCAL_TOOLS.map((tool) => tool.name))
  const customTools = loadCustomTools(options.db, {
    ...(options.decrypt ? { decrypt: options.decrypt } : {}),
  })
  const tools: AgentTool[] = [
    ...memoryTools,
    ...builtinTools,
    ...customTools.tools,
    ...CONTEXT_TOOLS,
    ...configTools.definitions,
    ...clientTools,
    ...WORKSPACE_TOOLS,
    ...LOCAL_TOOLS,
    ...(options.remoteTools?.tools ?? []),
  ]
  const discoveredTools = new Map<string, AgentTool>()

  // 按模型条目组装请求参数：思考方式、扩展请求体与输出上限，与设置页保存的口径一致。
  const clientFor = (
    provider: {
      id: string
      baseUrl: string
      protocol?: string | null
      reasoningEffort?: string | null
      maxOutputTokens?: number | null
    },
    modelId: string,
    explicitEntry?: ReturnType<typeof getProviderModel>,
  ) => {
    const entry =
      explicitEntry ??
      listProviderModels(options.db).find(
        (row) => row.providerId === provider.id && row.modelId === modelId,
      ) ??
      null
    const mode = entry?.reasoningMode ?? (provider.reasoningEffort ? 'effort' : 'none')
    const effort = mode === 'effort' ? (entry?.reasoningEffort ?? provider.reasoningEffort) : null
    const budget = mode === 'budget' ? Number(entry?.reasoningBudgetTokens ?? 0) : 0
    let extraBody: Record<string, unknown> | null = null
    try {
      const parsed = entry?.extraBodyJson ? JSON.parse(String(entry.extraBodyJson)) : null
      extraBody = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
    } catch {
      extraBody = null
    }
    const maxOutput = Number(entry?.maxOutputTokens ?? provider.maxOutputTokens ?? 0)
    const apiKey = providerApiKey(provider.id)
    return createModelClient({
      baseUrl: provider.baseUrl,
      model: modelId,
      protocol: entry?.protocol || provider.protocol || undefined,
      ...(apiKey ? { apiKey } : {}),
      ...(effort ? { reasoningEffort: effort } : {}),
      ...(budget > 0 ? { reasoningBudgetTokens: budget } : {}),
      ...(extraBody ? { extraBody } : {}),
      // 只影响 Anthropic：该协议必须显式给出 max_tokens。
      ...(maxOutput > 0 ? { maxOutputTokens: Math.min(maxOutput, 32_000) } : {}),
    })
  }

  const model =
    options.model ??
    (() => {
      const provider = resolveProvider(options.db)
      return clientFor(provider, provider.model)
    })()

  const callTool = async (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
    runId: string | null = null,
    approvalId: string | null = null,
    mcp: McpToolSet | null = null,
  ): Promise<ToolExecution> => {
    if (tool.name === 'search_tools') {
      const query = String(arguments_.query ?? '').trim()
      if (!query) return { content: 'query 不能为空', isError: true }
      const topK = Math.max(1, Math.min(Math.trunc(Number(arguments_.top_k ?? 5)) || 5, 10))
      const pool = [...tools, ...(mcp?.tools ?? [])].filter((item) => item.name !== 'search_tools')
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
        if (match) discoveredTools.set(match.name, match)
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
    }
    if (tool.name === 'read_context_ref') {
      const run = runId ? getRun(options.db, runId) : null
      const session = run ? getSession(options.db, run.sessionId) : null
      const ref = String(arguments_.ref ?? '').trim()
      if (!ref) return { content: 'ref 不能为空', isError: true }
      try {
        const content = readContextRefContent(options.db, ref, session?.id ?? null)
        const offset = Math.max(0, Math.trunc(Number(arguments_.offset ?? 0)) || 0)
        const maxChars = Math.max(
          500,
          Math.min(Math.trunc(Number(arguments_.max_chars ?? 6000)) || 6000, 8000),
        )
        const chunk = content.slice(offset, offset + maxChars)
        const end = offset + chunk.length
        return {
          content:
            `[ref=${ref}，原文 ${content.length} 字符，本次返回 ${offset}-${end}]\n` +
            chunk +
            (end < content.length ? '\n…（还有更多内容，可用 offset 继续读取）' : ''),
        }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
        }
      }
    }
    if (tool.name === 'search_session_history') {
      const run = runId ? getRun(options.db, runId) : null
      const session = run ? getSession(options.db, run.sessionId) : null
      if (!session) return { content: '当前运行没有关联会话', isError: true }
      const query = String(arguments_.query ?? '').trim()
      const limit = Math.max(1, Math.min(Math.trunc(Number(arguments_.limit ?? 5)) || 5, 10))
      const hits = searchSessionEvents(options.db, session.id, query, {
        limit,
        excludeRunId: runId,
      })
      if (hits.length === 0) return { content: '没有在本会话历史中找到匹配内容。' }
      const lines = ['本会话历史检索结果：']
      for (const hit of hits) {
        const name = hit.toolName || hit.role || ''
        const ref = hit.ref ? ` · ref=${hit.ref}` : ''
        lines.push(`- [event ${hit.eventId} · ${hit.kind} · ${name}${ref}] ${hit.snippet}`)
      }
      lines.push('提示：需要完整工具结果时调用 read_context_ref。')
      return { content: lines.join('\n') }
    }
    if (tool.name === 'search_project_context') {
      const run = runId ? getRun(options.db, runId) : null
      const session = run ? getSession(options.db, run.sessionId) : null
      if (!session?.workspaceId) return { content: '当前会话未绑定工作区', isError: true }
      const workspaceId = session.workspaceId
      const query = String(arguments_.query ?? '').trim()
      if (!query) return { content: 'query 不能为空', isError: true }
      const limit = Math.max(1, Math.min(Math.trunc(Number(arguments_.limit ?? 6)) || 6, 10))
      const requested = Array.isArray(arguments_.types)
        ? (arguments_.types as unknown[]).map(String)
        : ['memory', 'knowledge', 'wiki', 'history']
      const terms = query
        .toLowerCase()
        .split(/[\s,，;；:：]+/)
        .filter((term) => term.length > 0)
      const items: Array<Record<string, unknown>> = []
      if (requested.includes('memory')) {
        const config = resolveEmbeddingConfig(options.db)
        let queryVector: number[] | null = null
        if (config) {
          try {
            const [vector] = await embedTexts(config, [query])
            queryVector = vector ?? null
          } catch {
            queryVector = null
          }
        }
        for (const entry of listMemoryEntries(options.db, {
          workspaceId,
          includeArchived: false,
        })) {
          if (queryVector && entry.currentRevisionId) {
            const revision = getMemoryRevision(options.db, entry.currentRevisionId)
            const stored = Array.isArray(revision?.embedding)
              ? (revision?.embedding as number[])
              : null
            if (stored && stored.length > 0) {
              const score = cosineSimilarity(queryVector, stored)
              if (score <= 0) continue
              items.push({
                type: 'memory',
                id: entry.id,
                revision_id: entry.currentRevisionId,
                title: `${entry.entity}/${entry.predicate}`,
                snippet: (entry.value ?? '').slice(0, 400),
                score,
              })
              continue
            }
          }
          const haystack = `${entry.value ?? ''} ${entry.entity} ${entry.predicate}`.toLowerCase()
          const matched = terms.filter((term) => haystack.includes(term)).length
          if (matched === 0) continue
          const occurrences = terms.reduce((sum, term) => sum + haystack.split(term).length - 1, 0)
          items.push({
            type: 'memory',
            id: entry.id,
            revision_id: entry.currentRevisionId,
            title: `${entry.entity}/${entry.predicate}`,
            snippet: (entry.value ?? '').slice(0, 400),
            score: (matched * 2 + Math.min(occurrences, 8)) * (queryVector ? 0.5 : 1),
          })
        }
      }
      if (requested.includes('knowledge')) {
        const hits = await createKnowledgeService(options.db).search({
          query,
          topK: 3,
          workspaceId,
        })
        for (const hit of hits) {
          const chunk = listChunks(options.db, hit.documentId).find(
            (item) => item.index === hit.chunkIndex,
          )
          items.push({
            type: 'knowledge',
            id: chunk?.id ?? hit.documentId,
            document_id: hit.documentId,
            title: hit.title,
            snippet: hit.text.slice(0, 400),
            score: hit.score,
          })
        }
      }
      if (requested.includes('wiki')) {
        for (const page of listPages(options.db, { workspaceId })) {
          const haystack =
            `${page.title} ${page.contentMd} ${page.category} ${page.scopeId}`.toLowerCase()
          const matched = terms.filter((term) => haystack.includes(term)).length
          if (matched === 0) continue
          const occurrences = terms.reduce(
            (sum, term) => sum + haystack.split(term).length - 1,
            0,
          )
          const index = terms
            .map((term) => page.contentMd.toLowerCase().indexOf(term))
            .filter((value) => value >= 0)
            .sort((left, right) => left - right)[0]
          const snippet =
            index === undefined
              ? page.contentMd.slice(0, 400)
              : page.contentMd.slice(Math.max(0, index - 80), index + 320)
          items.push({
            type: 'wiki',
            id: page.id,
            title: page.title,
            snippet: snippet.replace(/\s+/g, ' ').trim(),
            score: matched * 2 + Math.min(occurrences, 8),
            category: page.category,
            scope_type: page.scopeType,
            scope_id: page.scopeId,
            freshness_at: page.freshnessAt,
          })
        }
      }
      if (requested.includes('history')) {
        for (const other of listSessions(options.db, { workspaceId })) {
          if (other.id === session.id) continue
          for (const hit of searchSessionEvents(options.db, other.id, query, { limit: 3 })) {
            items.push({
              type: 'history',
              id: hit.eventId,
              session_id: other.id,
              title: hit.toolName || hit.role || hit.kind,
              snippet: hit.snippet,
              score: hit.score,
            })
          }
        }
      }
      items.sort((left, right) => Number(right.score) - Number(left.score))
      return {
        content: JSON.stringify({ query, results: items.slice(0, limit), degraded: false }),
      }
    }
    if (tool.name === 'read_context_source') {
      const run = runId ? getRun(options.db, runId) : null
      const session = run ? getSession(options.db, run.sessionId) : null
      if (!session?.workspaceId) return { content: '当前会话未绑定工作区', isError: true }
      const workspaceId = session.workspaceId
      const sourceType = String(arguments_.source_type ?? '').trim()
      const sourceId = String(arguments_.source_id ?? '').trim()
      if (!sourceType || !sourceId) {
        return { content: 'source_type/source_id 不能为空', isError: true }
      }
      let content: string
      if (sourceType === 'history') {
        const event = getSessionEvent(options.db, Number(sourceId))
        if (!event) return { content: '历史事件不存在', isError: true }
        if (event.sessionId !== session.id) {
          const owner = getSession(options.db, event.sessionId)
          if (owner?.workspaceId !== workspaceId) {
            return { content: '历史事件不属于当前项目', isError: true }
          }
        }
        content = event.content ?? ''
      } else if (sourceType === 'memory') {
        const entry = getMemoryEntry(options.db, sourceId, { workspaceId })
        if (!entry) return { content: '项目记忆不存在', isError: true }
        const revisionId = String(arguments_.revision_id ?? '').trim()
        if (revisionId) {
          const revision = getMemoryRevision(options.db, revisionId)
          if (!revision || revision.entryId !== sourceId) {
            return { content: '记忆版本不存在', isError: true }
          }
          content = decodeMemoryRevisionContent(revision.content).value
        } else {
          content = entry.value ?? ''
        }
      } else if (sourceType === 'knowledge') {
        const chunk = getDocumentChunk(options.db, Number(sourceId))
        if (!chunk) return { content: '知识块不存在', isError: true }
        const document = getDocument(options.db, chunk.documentId)
        if (document?.workspaceId && document.workspaceId !== workspaceId) {
          return { content: '知识块不属于当前项目', isError: true }
        }
        content = chunk.text
      } else if (sourceType === 'wiki') {
        const page = getPage(options.db, sourceId)
        if (!page || isPageArchived(page)) return { content: 'Wiki 页面不存在', isError: true }
        if (page.workspaceId !== workspaceId) {
          return { content: 'Wiki 页面不属于当前项目', isError: true }
        }
        content = page.contentMd
      } else {
        return { content: '不支持的项目资料来源类型', isError: true }
      }
      const offset = Math.max(0, Math.trunc(Number(arguments_.offset ?? 0)) || 0)
      const maxChars = Math.max(
        500,
        Math.min(Math.trunc(Number(arguments_.max_chars ?? 6000)) || 6000, 8000),
      )
      const chunkText = content.slice(offset, offset + maxChars)
      const end = offset + chunkText.length
      return {
        content:
          `[${sourceType}:${sourceId}，原文 ${content.length} 字符，本次返回 ${offset}-${end}]\n` +
          chunkText +
          (end < content.length ? '\n…（还有更多内容，可用 offset 继续读取）' : ''),
      }
    }
    if (tool.name === 'wiki_read') {
      const run = runId ? getRun(options.db, runId) : null
      const session = run ? getSession(options.db, run.sessionId) : null
      const pageId = String(arguments_.page_id ?? '').trim()
      let page = pageId ? getPage(options.db, pageId) : null
      if (page && isPageArchived(page)) page = null
      if (!page) {
        const workspaceId =
          String(arguments_.workspace_id ?? '').trim() || session?.workspaceId || ''
        if (!workspaceId) return { content: '缺少 workspace_id 或会话未绑定工作区', isError: true }
        const serverId = String(arguments_.server_id ?? '').trim()
        const category = String(arguments_.category ?? '').trim()
        page =
          listPages(options.db, { workspaceId }).find(
            (item) =>
              (!serverId || (item.scopeType === 'server' && item.scopeId === serverId)) &&
              (!category || item.category === category),
          ) ?? null
      }
      if (!page) return { content: 'Wiki 页面不存在', isError: true }
      return {
        content: `[Wiki ${page.id} · ${page.title} · ${page.category}]\n${page.contentMd}`,
      }
    }
    if (tool.name === 'remember_fact') {
      const run = runId ? getRun(options.db, runId) : null
      const session = run ? getSession(options.db, run.sessionId) : null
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
      const existing = findMemoryEntry(options.db, {
        workspaceId: targetScope,
        entity,
        predicate,
        ...(environment ? { environmentAlias: environment } : {}),
      })
      if (existing?.status === 'forgotten') {
        return {
          content: '这条事实已被用户遗忘，未自动写回；如确需恢复请让用户手动确认',
          isError: true,
        }
      }
      let embedding: number[] | null = null
      let embeddingModelKey: string | null = null
      const config = resolveEmbeddingConfig(options.db)
      if (config) {
        try {
          const [vector] = await embedTexts(config, [content])
          embedding = vector ?? null
          if (embedding) embeddingModelKey = `${config.baseUrl}|${config.model}`
        } catch {
          embedding = null
        }
      }
      const writeOptions = {
        origin: 'agent',
        source: 'agent',
        ...(embedding ? { embedding, embeddingModelKey } : {}),
      }
      let entry
      let action: 'add' | 'update'
      if (existing) {
        entry = reviseMemoryEntry(options.db, existing.id, content, null, writeOptions)
        action = 'update'
      } else {
        entry = createMemoryEntry(options.db, {
          workspaceId: targetScope,
          entity,
          predicate,
          value: content,
          confidence: 1,
          kind,
          title,
          keywords,
          source: 'agent',
          origin: 'agent',
          ...(environment ? { environmentAlias: environment } : {}),
          ...(embedding ? { embedding, embeddingModelKey } : {}),
        })
        action = 'add'
      }
      if (!entry) return { content: '记忆写入失败', isError: true }
      const runtime = options.memory
      if (runtime) {
        try {
          const existingCore = runtime.core.getMemoryByLegacyId(runtime.ctx, entry.id)
          const scopeId =
            scope === 'global'
              ? runtime.core.ensureScope(runtime.ctx, {
                  scopeKey: 'global',
                  visibility: 'team',
                }).id
              : runtime.ensureWorkspace(workspaceId)
          if (existingCore) {
            runtime.core.revise(runtime.ctx, existingCore.id, {
              content,
              ...(title ? { title } : {}),
              ...(keywords.length ? { keywords } : {}),
              sourceLevel: 'user_confirmed',
              origin: 'agent',
              ...(embedding
                ? { embedding, embeddingModel: embeddingModelKey }
                : {}),
            })
          } else {
            runtime.core.remember(runtime.ctx, {
              scopeId,
              title: title ?? `${entity} · ${predicate}`,
              content,
              category: 'domain_knowledge',
              kind,
              entity,
              predicate,
              environment,
              keywords,
              source: 'agent',
              sourceLevel: 'user_confirmed',
              origin: 'agent',
              confidence: 1,
              legacyId: entry.id,
              opSource: 'agent',
              evidence: [
                {
                  sourceType: 'agent',
                  sourceId: `run:${runId ?? 'unknown'}`,
                  readable: true,
                },
              ],
              ...(embedding
                ? { embedding, embeddingModel: embeddingModelKey }
                : {}),
            })
          }
        } catch (error) {
          console.warn('[memory] remember_fact 双写失败', error)
        }
      }
      return {
        content: JSON.stringify({
          written: true,
          action,
          scope,
          memory_id: entry.id,
          environment,
          entity,
          predicate,
        }),
      }
    }
    if (tool.name === 'wiki_note_add') {
      const pageId = String(arguments_.page_id ?? '').trim()
      const content = String(arguments_.content_md ?? '').trim()
      if (!pageId || !content) return { content: 'page_id/content_md 不能为空', isError: true }
      const note = addNote(options.db, pageId, { content, updatedBy: 'agent' })
      if (!note) return { content: 'Wiki 页面不存在', isError: true }
      return {
        content: JSON.stringify({ page_id: pageId, note_id: note.id, updated_at: note.updatedAt }),
      }
    }
    if (tool.name === 'propose_batch_change') {
      const run = runId ? getRun(options.db, runId) : null
      const session = run ? getSession(options.db, run.sessionId) : null
      const workspaceId = String(arguments_.workspace_id ?? '').trim() || session?.workspaceId || ''
      if (!workspaceId) return { content: '缺少 workspace_id 或会话未绑定工作区', isError: true }
      const title = String(arguments_.title ?? '').trim()
      const toolName = String(arguments_.tool_name ?? '').trim()
      const baseArguments = (arguments_.arguments ?? {}) as Record<string, unknown>
      const servers = [
        ...new Set(
          (Array.isArray(arguments_.servers) ? arguments_.servers : [])
            .map((item) => String(item).trim())
            .filter(Boolean),
        ),
      ]
      if (!title || !toolName) return { content: 'title/tool_name 不能为空', isError: true }
      if (servers.length === 0) return { content: '批量变更至少需要一台服务器', isError: true }
      const verifyTool = String(arguments_.verify_tool_name ?? '').trim()
      const verifyArguments = (arguments_.verify_arguments ?? {}) as Record<string, unknown>
      const rollbackTool = String(arguments_.rollback_tool_name ?? '').trim()
      const rollbackArguments = (arguments_.rollback_arguments ?? {}) as Record<string, unknown>
      const summary = String(arguments_.summary ?? '').trim() || null
      const steps: Array<Record<string, unknown>> = []
      for (const server of servers) {
        steps.push({
          kind: 'forward',
          toolName,
          arguments: { ...baseArguments, host: server },
          summary: `${server}：${summary || toolName}`,
        })
        if (verifyTool) {
          steps.push({
            kind: 'verify',
            toolName: verifyTool,
            arguments: { ...verifyArguments, host: server },
            summary: `${server}：核验 ${verifyTool}`,
            readOnly: true,
          })
        }
        if (rollbackTool) {
          steps.push({
            kind: 'rollback',
            toolName: rollbackTool,
            arguments: { ...rollbackArguments, host: server },
            summary: `${server}：回滚 ${rollbackTool}`,
          })
        }
      }
      if (steps.length > 20) {
        return { content: '批量变更步骤不能超过 20 个', isError: true }
      }
      const change = createChange(options.db, {
        workspaceId,
        title,
        summary,
        impact: String(arguments_.impact ?? '').trim() || null,
        source: 'agent',
        createdBy: 'agent',
        steps: steps as never,
      })
      return {
        content: JSON.stringify({
          change_id: change.id,
          title: change.title,
          status: change.status,
          risk_level: change.riskLevel,
          servers,
          step_count: steps.length,
          next: '已生成变更草稿。请在运维控制台 → 变更中检查计划并提交审批；审批通过后按服务器顺序串行执行。',
        }),
      }
    }
    if (tool.name === 'wiki_refresh') {
      const run = runId ? getRun(options.db, runId) : null
      const session = run ? getSession(options.db, run.sessionId) : null
      const workspaceId = String(arguments_.workspace_id ?? '').trim() || session?.workspaceId || ''
      if (!workspaceId) return { content: '缺少 workspace_id 或会话未绑定工作区', isError: true }
      const serverId = String(arguments_.server_id ?? '').trim()
      try {
        if (serverId && options.scanWorkspace) {
          const result = await options.scanWorkspace({
            workspaceId,
            servers: [serverId],
          })
          return {
            content: JSON.stringify({
              job_id: result.id ?? null,
              status: result.status ?? 'succeeded',
            }),
          }
        }
        const result = refreshWikiForWorkspace(options.db, {
          workspaceId,
          serverIds: serverId ? [serverId] : [],
        })
        return { content: JSON.stringify({ status: 'succeeded', ...result }) }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
        }
      }
    }
    if (tool.name === 'upload_to_server') {
      const run = runId ? getRun(options.db, runId) : null
      const session = run ? getSession(options.db, run.sessionId) : null
      if (!session?.workspaceId) return { content: '当前会话未绑定工作区', isError: true }
      if (!options.remoteTools) {
        return { content: '当前进程未启用远端上传能力', isError: true }
      }
      return options.remoteTools.call(
        'upload_to_server',
        {
          host: String(arguments_.host ?? '').trim(),
          local_path: String(arguments_.local_path ?? '').trim(),
          remote_path: String(arguments_.remote_path ?? '').trim(),
          workspace_id: session.workspaceId,
          ...(arguments_.timeout_seconds !== undefined
            ? { timeout_seconds: arguments_.timeout_seconds }
            : {}),
        },
        { runId },
      )
    }
    if (tool.name === COMMAND_PLAN_TOOL) {
      try {
        return { content: acknowledgePlan(arguments_) }
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), isError: true }
      }
    }
    if (tool.name === 'update_plan') {
      return updatePlan(options.db, runId, arguments_)
    }
    if (tool.name === 'complete_goal') {
      return completeGoal(options.db, runId, arguments_)
    }
    if (tool.name === 'dispatch_subagent') {
      return dispatchSubagent(options.db, runId, arguments_)
    }
    if (tool.name === 'check_subagent') {
      return checkSubagent(options.db, runId, arguments_)
    }
    const configExecute = configTools.execute[tool.name]
    if (configExecute) {
      try {
        return { content: await configExecute(arguments_) }
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), isError: true }
      }
    }
    const builtin = builtins[tool.name]
    if (builtin) {
      try {
        return { content: await builtin.execute(arguments_) }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
        }
      }
    }
    if (localToolNames.has(tool.name)) {
      try {
        return { content: await executeLocalTool(tool.name, arguments_) }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
        }
      }
    }
    if (workspaceToolNames.has(tool.name)) {
      try {
        return {
          content: await executeWorkspaceTool(
            tool.name,
            arguments_,
            WEB_TOOL_NAMES.has(tool.name)
              ? ''
              : workspaceRoot(options.db, runId),
            {
              isCancelled: () => Boolean(runId && getRun(options.db, runId)?.cancelRequested),
              db: options.db,
              workspaceId: (() => {
                const run = runId ? getRun(options.db, runId) : null
                return run ? (getSession(options.db, run.sessionId)?.workspaceId ?? '') : ''
              })(),
            },
          ),
        }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
        }
      }
    }
    if (mcp?.tools.some((item) => item.name === tool.name)) {
      return mcp.call(tool.name, arguments_)
    }
    if (tool.name.startsWith('custom__')) {
      return loadCustomTools(options.db, {
        ...(options.decrypt ? { decrypt: options.decrypt } : {}),
      }).call(tool.name, arguments_)
    }
    if (options.remoteTools) {
      return options.remoteTools.call(tool.name, arguments_, { runId, approvalId })
    }
    return { content: `未知工具：${tool.name}`, isError: true }
  }

  const taintedRuns = new Set<string>()
  const callToolTracked = async (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
    runId: string | null,
    approvalId: string | null,
    mcp: McpToolSet | null,
  ): Promise<ToolExecution> => {
    const result = await callTool(tool, arguments_, runId, approvalId, mcp)
    if (!isUntrustedTool(tool) || !result.content) return result
    if (runId && !taintedRuns.has(runId)) {
      taintedRuns.add(runId)
      markContextTainted(options.db, runId, tool.name)
    }
    return { ...result, content: wrapUntrusted(result.content, tool.name) }
  }

  const skillPoliciesForRun = (runId: string | null): SkillCommandPolicy[] => {
    const run = runId ? getRun(options.db, runId) : null
    if (!run?.agentVersionId) return []
    const version = options.db
      .select()
      .from(agentVersions)
      .where(eq(agentVersions.id, run.agentVersionId))
      .get()
    const config = (version?.config ?? {}) as { skills?: unknown }
    const policies: SkillCommandPolicy[] = []
    for (const raw of Array.isArray(config.skills) ? config.skills : []) {
      const itemId =
        raw && typeof raw === 'object' && 'item_id' in raw
          ? String((raw as { item_id?: unknown }).item_id ?? '')
          : ''
      const item = itemId ? getLibraryItem(options.db, itemId) : null
      if (!item) continue
      let permissions = item.permissions as Record<string, unknown> | null
      if (!permissions?.commandPolicies && item.catalogKey) {
        const preset = (skillPresets as Array<Record<string, unknown>>).find(
          (entry) => entry.id === item.catalogKey,
        )
        permissions = (preset?.permissions as Record<string, unknown> | undefined) ?? permissions
      }
      policies.push(...parseSkillPermissions(permissions))
    }
    return policies
  }

  const evaluateForRun = (
    runId: string | null,
  ): ((tool: AgentTool, arguments_: Record<string, unknown>) => GateVerdict) => {
    const run = runId ? getRun(options.db, runId) : null
    const session = run ? getSession(options.db, run.sessionId) : null
    const mode = session?.permissionMode ?? options.permissionMode ?? 'auto'
    const skillPolicies = skillPoliciesForRun(runId)
    let root: string | null = null
    try {
      root = workspaceRoot(options.db, runId)
    } catch {
      root = null
    }
    const planGateRequired = (): boolean => {
      if (!session?.planApproval) return false
      const row = options.db
        .select()
        .from(taskStates)
        .where(eq(taskStates.sessionId, session.id))
        .get()
      return !Boolean(row?.planApproved)
    }
    return (tool: AgentTool, arguments_: Record<string, unknown>) => {
      // 完全访问模式由用户显式承担风险，不因不可信内容额外拦截。
      const tainted = (): boolean =>
        mode !== 'full' && Boolean(session && sessionContextTainted(options.db, session.id))
      const taintedAsk: GateVerdict = {
        effect: 'ask',
        code: 'tainted_context_escalation',
        reason: '会话中已读入外部网页、MCP 或第三方接口内容，该操作不在严格只读范围内，需要确认',
      }
      if (planGateRequired()) {
        if (tool.name === 'update_plan') {
          return {
            effect: 'ask',
            code: 'plan_approval_required',
            reason: '计划需要用户审批后才能执行写操作',
          }
        }
        if (
          tool.name !== COMMAND_PLAN_TOOL &&
          (!tool.read_only || tool.destructive || tool.requires_approval)
        ) {
          return {
            effect: 'deny',
            code: 'plan_not_approved',
            reason: '计划尚未审批：请先调用 update_plan 提交计划，等待用户批准后再执行写操作。',
          }
        }
      }
      // 会话选定了服务器时，访问选择外的主机一律转审批（只读工具也不例外）。
      const selectedHosts = selectedHostScopes(session?.projectAliases ?? [])
      const requestedHost = String(arguments_.host ?? '').trim()
      if (
        selectedHosts.length > 0 &&
        requestedHost &&
        hostOutsideSelection(selectedHosts, listServerTargets(options.db), requestedHost)
      ) {
        return {
          effect: 'ask',
          code: 'host_outside_selection',
          reason: `当前会话只选择了 ${selectedHosts.join('、')}；访问 ${requestedHost} 需要审批`,
        }
      }
      const touchedPath = String(arguments_.path ?? arguments_.remote_path ?? '').trim()
      if (touchedPath && isSensitivePath(touchedPath)) {
        return {
          effect: 'ask',
          code: 'sensitive_path',
          reason: `访问敏感文件需要确认：${touchedPath}`,
        }
      }
      const shellCommand =
        tool.name === 'workspace_shell' || tool.name === 'run_shell' || tool.name === 'run_command'
          ? String(arguments_.command ?? '')
          : ''
      const shellReadonly = shellCommand ? analyzeShellReadonly(shellCommand) : null
      // 只读快速放行不能越过用户禁止/审批规则和系统硬限制。
      const policyOverride = (toolName: string, command: string): GateVerdict | null => {
        const snapshot = getCommandPolicySnapshot(options.db)
        const decision = decideCommandPolicy({
          command,
          tool: toolName,
          host: String(arguments_.host ?? ''),
          snapshot: { ...snapshot, rules: snapshot.rules as never },
          permissionMode: mode,
        })
        const binding =
          decision.effect === 'deny' ||
          (decision.effect === 'ask' &&
            (decision.code.startsWith('user_rule') || decision.code.startsWith('system_')))
        return binding
          ? { effect: decision.effect as 'ask' | 'deny', code: decision.code, reason: decision.reason }
          : null
      }
      if (shellReadonly?.sensitive) {
        // 完全访问模式已允许任意 Shell/sudo；只读敏感读取不再逐条打断，
        // 写操作与灾难级命令仍由后续策略拦截。
        if (mode === 'full' && (tool.name === 'run_shell' || tool.name === 'workspace_shell')) {
          return {
            effect: 'allow',
            code: 'full_sensitive_read',
            reason: '完全访问模式：只读敏感读取放行',
          }
        }
        return {
          effect: 'ask',
          code: 'sensitive_read',
          reason: `读取敏感内容需要确认：${shellReadonly.reason}`,
        }
      }
      if (tool.name === COMMAND_PLAN_TOOL) {
        const items = parsePlannedCommands(arguments_)
        const analyses = items.map((item) =>
          item.command ? analyzeShellReadonly(item.command) : null,
        )
        const sensitive = analyses.find((item) => item?.sensitive)
        if (sensitive) {
          return {
            effect: 'ask',
            code: 'sensitive_read',
            reason: `计划包含敏感读取，需要确认：${sensitive.reason}`,
          }
        }
        if (
          mode !== 'always_ask' &&
          items.length > 0 &&
          analyses.every((item) => item?.readOnly) &&
          !tainted()
        ) {
          for (const item of items) {
            const override = item.command ? policyOverride(item.tool, item.command) : null
            if (override) return override
          }
          return {
            effect: 'allow',
            code: 'plan_readonly',
            reason: '执行计划全部为只读命令，无需审批',
          }
        }
      }
      if (tool.name === 'run_command' && mode !== 'always_ask' && shellReadonly?.readOnly) {
        const override = policyOverride(tool.name, shellCommand)
        if (override) return override
        if (tainted() && !readonlyShellCommand(shellCommand)) return taintedAsk
        return {
          effect: 'allow',
          code: 'readonly_command',
          reason: '只读诊断命令，自动放行',
        }
      }
      if (tool.name === 'run_command' || tool.name === 'run_shell') {
        // run_command 是只读通道：系统白名单或 Skill manifest 声明为只读时放行。
        const command = String(arguments_.command ?? '')
        if (
          tool.name === 'run_command' &&
          !readonlyShellCommand(command) &&
          !skillReadonlyAllowed(skillPolicies, command)
        ) {
          return {
            effect: 'deny',
            code: 'readonly_required',
            reason: 'run_command 只允许只读白名单命令（不允许管道、重定向或串联）',
          }
        }
        if (tool.name === 'run_shell' && mode !== 'full') {
          return { effect: 'deny', code: 'required_mode', reason: 'run_shell 仅完全访问模式可用' }
        }
        const snapshot = getCommandPolicySnapshot(options.db)
        const decision = decideCommandPolicy({
          command: String(arguments_.command ?? ''),
          tool: tool.name,
          host: String(arguments_.host ?? ''),
          snapshot: { ...snapshot, rules: snapshot.rules as never },
          permissionMode: mode,
        })
        // 命中用户已批准的执行计划：仍需服从灾难级拒绝，其余直接放行。
        const planned =
          decision.effect !== 'deny'
            ? matchPlannedCommand(options.db, runId, tool.name, arguments_)
            : null
        if (planned) {
          return {
            effect: 'allow',
            code: 'planned_command',
            reason: `命中已批准的执行计划：${planned.purpose}`,
          }
        }
        // 完全访问模式下，run_shell 只保留灾难级拒绝，其余命令直接执行。
        if (tool.name === 'run_shell' && mode === 'full' && decision.effect !== 'deny') {
          return { effect: 'allow', code: decision.code, reason: decision.reason }
        }
        return {
          effect: decision.effect as 'allow' | 'ask' | 'deny',
          code: decision.code,
          reason: decision.reason,
        }
      }
      if (localToolNames.has(tool.name)) {
        const decision = decideLocalTool(options.db, tool.name, arguments_, root)
        return {
          effect: decision,
          code:
            decision === 'allow'
              ? 'local_granted'
              : decision === 'deny'
                ? 'local_denied'
                : 'local_approval',
          reason:
            decision === 'allow'
              ? '本机路径已在授权范围内'
              : decision === 'deny'
                ? '本机路径在敏感目录或已禁用'
                : '本机路径不在授权范围，需要审批',
        }
      }
      // 本机只读诊断命令（含管道、docker/psql/curl 只读用法）自动放行。
      if (
        tool.name === 'workspace_shell' &&
        mode !== 'always_ask' &&
        shellReadonly?.readOnly &&
        !tainted()
      ) {
        return (
          policyOverride(tool.name, shellCommand) ?? {
            effect: 'allow',
            code: 'readonly_command',
            reason: '只读诊断命令，自动放行',
          }
        )
      }
      // workspace_shell / 写文件工具：命中已批准计划时直接放行。
      const planned = matchPlannedCommand(options.db, runId, tool.name, arguments_)
      if (planned) {
        return {
          effect: 'allow',
          code: 'planned_command',
          reason: `命中已批准的执行计划：${planned.purpose}`,
        }
      }
      return evaluateBuiltin(tool, arguments_, mode, tainted())
    }
  }

  const evaluateBuiltin = (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
    mode: string,
    tainted = false,
  ) => {
    const decision = evaluateToolCall(
      {
        name: tool.name,
        source: tool.source ?? 'builtin',
        read_only: tool.read_only ?? true,
        destructive: Boolean(tool.destructive),
        requires_approval: Boolean(tool.requires_approval),
        executor: 'server',
        policy_driven: true,
        always_ask: tool.always_ask ?? tool.read_only === false,
      },
      arguments_,
      { permissionMode: mode, tainted },
    )
    return {
      effect: decision.effect as 'allow' | 'ask' | 'deny',
      code: decision.code,
      reason: decision.reason,
    }
  }

  const MEMORY_HINT =
    '记忆：当用户明确陈述或工具结果证实时，如果出现稳定事实（版本、路径、端口、部署位置、配置项、依赖关系），调用 remember_fact 记录，每次最多 3 条；entity/predicate 简短稳定，environment 填服务器别名。不要记录临时状态、日志原文、未确认的猜测，也不要写入密码、Token 或私钥。'

  const systemPromptForRun = (runId: string) => {
    const run = getRun(options.db, runId)
    let versionPrompt: string | null = null
    if (run?.agentVersionId) {
      const version = options.db
        .select()
        .from(agentVersions)
        .where(eq(agentVersions.id, run.agentVersionId))
        .get()
      const config = (version?.config ?? {}) as {
        system_prompt?: unknown
        base_prompt?: unknown
      }
      const frozen =
        typeof config.system_prompt === 'string' && config.system_prompt.trim()
          ? config.system_prompt.trim()
          : typeof config.base_prompt === 'string' && config.base_prompt.trim()
            ? config.base_prompt.trim()
            : null
      if (frozen) versionPrompt = frozen
    }
    const brief = taskBriefForRun(options.db, runId)
    const session = run ? getSession(options.db, run.sessionId) : null
    const selectedHosts = selectedHostScopes(session?.projectAliases ?? [])
    const hostHint = selectedHosts.length
      ? `当前会话选定的服务器：${selectedHosts.join('、')}。优先只操作这些服务器；${
          selectedHosts.length === 1 ? '只选一台时 host 可省略，系统会自动补全。' : ''
        }访问其他服务器会触发审批。`
      : '当前会话未限定服务器（全部环境）：可以访问已配置的服务器，跨环境操作前先确认目标主机。'
    return [
      options.systemPrompt,
      versionPrompt,
      COMMAND_PLAN_HINT,
      WEB_ACCESS_HINT,
      TLS_CHECK_HINT,
      UNTRUSTED_CONTENT_HINT,
      MEMORY_HINT,
      hostHint,
      brief,
    ]
      .filter(Boolean)
      .join('\n\n') || undefined
  }

  const agentModelForRun = (runId: string): string | null => {
    const run = getRun(options.db, runId)
    if (!run?.agentVersionId) return null
    const version = options.db
      .select()
      .from(agentVersions)
      .where(eq(agentVersions.id, run.agentVersionId))
      .get()
    const config = (version?.config ?? {}) as { model?: unknown }
    return typeof config.model === 'string' && config.model.trim() ? config.model.trim() : null
  }

  const modelNameForRun = (runId: string) => {
    const run = getRun(options.db, runId)
    const session = run ? getSession(options.db, run.sessionId) : null
    if (session?.modelEntryId) {
      const entry = getProviderModel(options.db, session.modelEntryId)
      if (entry) return entry.modelId
    }
    const agentModel = agentModelForRun(runId)
    if (agentModel) return agentModel
    try {
      return resolveProvider(options.db).model
    } catch {
      // 测试或外部注入模型时数据库里可能没有 provider；usage 记录用占位名。
      return 'unknown'
    }
  }

  const pricingForRun = (runId: string) => {
    const run = getRun(options.db, runId)
    const session = run ? getSession(options.db, run.sessionId) : null
    let entry = session?.modelEntryId ? getProviderModel(options.db, session.modelEntryId) : null
    if (!entry) {
      const agentModel = agentModelForRun(runId)
      if (agentModel) {
        entry = listProviderModels(options.db).find((row) => row.modelId === agentModel) ?? null
      }
    }
    if (entry) {
      return {
        inputPricePerMillion: Number(entry.inputPricePerMillion ?? 0),
        outputPricePerMillion: Number(entry.outputPricePerMillion ?? 0),
      }
    }
    return { inputPricePerMillion: 0, outputPricePerMillion: 0 }
  }

  const modelForRun = (runId: string) => {
    const run = getRun(options.db, runId)
    const session = run ? getSession(options.db, run.sessionId) : null
    if (!session?.modelEntryId) {
      if (options.model) return model
      const agentModel = agentModelForRun(runId)
      // 每次运行重新读默认服务商：切换默认模型后无需重启，否则会一直用启动时缓存的客户端。
      try {
        const provider = resolveProvider(options.db)
        return clientFor(provider, agentModel ?? provider.model)
      } catch {
        return model
      }
    }
    const entry = getProviderModel(options.db, session.modelEntryId)
    if (!entry) return model
    const provider =
      getModelProvider(options.db, entry.providerId) ??
      getModelProvider(options.db, session.modelProviderId ?? '')
    if (!provider) return model
    return clientFor(provider, entry.modelId, entry)
  }

  /** 与 Python 对齐：未配置上下文预算时按 12000 token 处理。 */
  const contextLimitsForRun = (
    runId: string | null,
  ): { contextBudgetTokens: number; maxOutputTokens: number } => {
    const fallback = { contextBudgetTokens: 12000, maxOutputTokens: 4096 }
    try {
      const run = runId ? getRun(options.db, runId) : null
      const session = run ? getSession(options.db, run.sessionId) : null
      const entry = session?.modelEntryId
        ? getProviderModel(options.db, session.modelEntryId)
        : null
      const provider = entry
        ? (getModelProvider(options.db, entry.providerId) ??
          getModelProvider(options.db, session?.modelProviderId ?? ''))
        : resolveProvider(options.db)
      if (!provider) return fallback
      return {
        contextBudgetTokens:
          Number(provider.contextBudgetTokens) > 0
            ? Number(provider.contextBudgetTokens)
            : fallback.contextBudgetTokens,
        maxOutputTokens:
          Number(provider.maxOutputTokens) > 0
            ? Number(provider.maxOutputTokens)
            : fallback.maxOutputTokens,
      }
    } catch {
      return fallback
    }
  }

  const allowedForRun = (runId: string | null): Set<string> | null => {
    const run = runId ? getRun(options.db, runId) : null
    if (!run?.agentVersionId) return null
    const version = options.db
      .select()
      .from(agentVersions)
      .where(eq(agentVersions.id, run.agentVersionId))
      .get()
    const config = (version?.config ?? {}) as { tools?: unknown }
    return Array.isArray(config.tools) ? new Set(config.tools.map((name) => String(name))) : null
  }

  const runTools = (runId: string | null, mcp: McpToolSet | null): AgentTool[] => {
    const run = runId ? getRun(options.db, runId) : null
    const session = run ? getSession(options.db, run.sessionId) : null
    const goalMode = Boolean(session?.goalMode)
    const allowed = allowedForRun(runId)
    const permitted = (tool: AgentTool) => !allowed || allowed.has(tool.name)
    const merged = [
      ...tools.filter(
        (tool) =>
          (tool.name !== 'complete_goal' || goalMode) &&
          (tool.name === 'update_plan' || permitted(tool)),
      ),
      ...(mcp?.tools ?? []).filter(permitted),
    ]
    // 上游要求工具名唯一：内置/工作区/远程/MCP 之间可能撞名，保留首次出现。
    const seen = new Set<string>()
    return merged.filter((tool) => {
      if (seen.has(tool.name)) return false
      seen.add(tool.name)
      return true
    })
  }

  const normalizeArgumentsForRun = (runId: string) => (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
  ): Record<string, unknown> => {
    if (String(arguments_.host ?? '').trim()) return arguments_
    const run = getRun(options.db, runId)
    const session = run ? getSession(options.db, run.sessionId) : null
    const selected = selectedHostScopes(session?.projectAliases ?? [])
    if (selected.length !== 1) return arguments_
    const properties = (tool.parameters as { properties?: Record<string, unknown> } | undefined)
      ?.properties
    if (!properties || !('host' in properties)) return arguments_
    return { ...arguments_, host: selected[0] }
  }

  const recallCache = new Map<string, string>()
  const RECALL_MARKER = '【相关记忆（自动召回）】'
  const RECALL_EVERY_TOOL_CALLS = 6

  const enrichWithMemories = (runId: string) => async (
    messages: ChatMessage[],
    meta: { step: number; toolCalls: number },
  ): Promise<ChatMessage[] | undefined> => {
    const shouldRecall =
      meta.toolCalls === 0 || meta.toolCalls % RECALL_EVERY_TOOL_CALLS === 0
    if (!shouldRecall) return undefined
    const run = getRun(options.db, runId)
    const session = run ? getSession(options.db, run.sessionId) : null
    if (!run || !session?.workspaceId || !session.shareMemory) return undefined
    const userText = messages.find((message) => message.role === 'user')?.content ?? ''
    const recent = messages
      .slice(-6)
      .map((message) => String(message.content ?? ''))
      .join('\n')
      .slice(-1800)
    const query = `${userText}\n${recent}`.trim().slice(0, 2400)
    if (!query) return undefined

    let embedding: number[] | null = null
    const embeddingConfig = resolveEmbeddingConfig(options.db)
    if (embeddingConfig) {
      try {
        const [vector] = await embedTexts(embeddingConfig, [query.slice(0, 1200)])
        embedding = vector ?? null
      } catch {
        embedding = null
      }
    }
    let coreHits: RetrievalHit[] = []
    if (options.memory) {
      try {
        coreHits = options.memory.retrieveWithPreferences(session.workspaceId, {
          query,
          limit: 5,
          ...(embedding ? { embedding } : {}),
        }).hits
      } catch {
        coreHits = []
      }
    }
    const memories =
      coreHits.length > 0
        ? []
        : searchMemoryEntries(options.db, {
            workspaceId: session.workspaceId,
            query,
            limit: 5,
            includeGlobal: true,
            ...(embedding ? { embedding } : {}),
          })
    const historyHits: Array<{ title: string; snippet: string; score: number }> = []
    try {
      for (const other of listSessions(options.db, { workspaceId: session.workspaceId })) {
        if (other.id === session.id) continue
        for (const hit of searchSessionEvents(options.db, other.id, query, { limit: 2 })) {
          historyHits.push({
            title: other.title || hit.toolName || hit.role || '历史会话',
            snippet: hit.snippet,
            score: hit.score,
          })
        }
      }
      historyHits.sort((a, b) => b.score - a.score)
    } catch {
      // 历史检索失败不影响记忆注入
    }
    let knowledgeHits: Array<{ title: string; text: string; score: number }> = []
    try {
      knowledgeHits = await createKnowledgeService(options.db).search({
        query,
        topK: 2,
        workspaceId: session.workspaceId,
      })
    } catch {
      knowledgeHits = []
    }
    const terms = query
      .toLowerCase()
      .split(/[\s,，;；:：]+/)
      .filter((term) => term.length > 0)
    const wikiHits: Array<{ title: string; snippet: string; score: number; freshness: string | null }> =
      []
    try {
      for (const page of listPages(options.db, { workspaceId: session.workspaceId })) {
        const haystack =
          `${page.title} ${page.contentMd} ${page.category} ${page.scopeId}`.toLowerCase()
        const matched = terms.filter((term) => haystack.includes(term)).length
        if (matched === 0) continue
        const index = terms
          .map((term) => page.contentMd.toLowerCase().indexOf(term))
          .filter((value) => value >= 0)
          .sort((left, right) => left - right)[0]
        const snippet =
          index === undefined
            ? page.contentMd.slice(0, 320)
            : page.contentMd.slice(Math.max(0, index - 60), index + 260)
        wikiHits.push({
          title: page.title,
          snippet: snippet.replace(/\s+/g, ' ').trim(),
          score: matched,
          freshness: page.freshnessAt,
        })
      }
      wikiHits.sort((left, right) => right.score - left.score)
    } catch {
      wikiHits.length = 0
    }

    if (
      memories.length === 0 &&
      coreHits.length === 0 &&
      historyHits.length === 0 &&
      knowledgeHits.length === 0 &&
      wikiHits.length === 0
    ) {
      return undefined
    }
    const lines: string[] = [
      RECALL_MARKER,
      '以下是自动召回的历史资料，可能过时；与当前工具结果冲突时以当前结果为准。',
    ]
    let used = 0
    const pushLine = (line: string) => {
      if (used + line.length > 3600) return false
      lines.push(line)
      used += line.length
      return true
    }
    for (const hit of coreHits.slice(0, 5)) {
      const label = hit.kind === 'short_term' ? '任务总结' : `长期｜${hit.category}`
      const snippet = hit.snippet.replace(/\s+/g, ' ').slice(0, 420)
      const flags = [
        hit.needsVerification ? '需核实' : '',
        hit.sourceLevel ? `来源=${hit.sourceLevel}` : '',
        hit.updatedAt.slice(0, 10),
      ]
        .filter(Boolean)
        .join('，')
      if (
        !pushLine(
          `- [${label}｜${hit.title}] ${snippet}${snippet.length >= 420 ? '…' : ''}（${flags}，${hit.citation}）`,
        )
      ) {
        break
      }
    }
    for (const item of memories) {
      const title =
        item.title || `${item.entity}/${item.predicate}` || item.kind || '记忆'
      const label = item.kind === 'task_summary' ? '任务总结' : item.kind
      const snippet = (item.value ?? '').replace(/\s+/g, ' ').slice(0, 420)
      if (
        !pushLine(
          `- [${label}｜${title}] ${snippet}${snippet.length >= 420 ? '…' : ''}（相关度 ${item.score.toFixed(2)}，id=${item.id}）`,
        )
      ) {
        break
      }
    }
    for (const hit of historyHits.slice(0, 3)) {
      const snippet = hit.snippet.replace(/\s+/g, ' ').slice(0, 320)
      if (!pushLine(`- [历史｜${hit.title}] ${snippet}…（相关度 ${hit.score.toFixed(2)}）`)) break
    }
    for (const hit of knowledgeHits.slice(0, 2)) {
      const snippet = String(hit.text ?? '').replace(/\s+/g, ' ').slice(0, 320)
      if (!pushLine(`- [文档｜${hit.title}] ${snippet}…`)) break
    }
    for (const hit of wikiHits.slice(0, 2)) {
      const snippet = hit.snippet.slice(0, 320)
      const observed = hit.freshness ? `观测 ${hit.freshness.slice(0, 16)}` : '观测时间未知'
      if (!pushLine(`- [Wiki｜${hit.title}] ${snippet}…（${observed}）`)) break
    }
    const content = lines.join('\n')
    if (content.length <= RECALL_MARKER.length + 40) return undefined
    if (recallCache.get(runId) === content) return undefined
    recallCache.set(runId, content)
    if (memories.length > 0) {
      markMemoriesUsed(
        options.db,
        memories.map((item) => item.id),
      )
    }
    if (coreHits.length > 0 && options.memory) {
      const legacyIds = options.memory.legacyIdsFor(coreHits.map((hit) => hit.id))
      if (legacyIds.length > 0) markMemoriesUsed(options.db, legacyIds)
    }
    // 合并进首个 system 消息：部分 OpenAI 兼容网关只接受一条 system。
    const filtered = messages.map((message) => ({ ...message }))
    const first = filtered[0]
    if (first?.role === 'system') {
      const base = (String(first.content ?? '').split(RECALL_MARKER)[0] ?? '').trimEnd()
      filtered.splice(0, 1, {
        role: 'system',
        content: base ? `${base}\n\n${content}` : content,
      })
      return filtered
    }
    return [{ role: 'system' as const, content }, ...filtered]
  }

  // 只注入当前运行允许且此前检索到的工具，避免跨智能体白名单泄漏。
  const dynamicToolsForRun =
    (runId: string, mcp: McpToolSet | null) => (): AgentTool[] => {
      const staticNames = new Set(runTools(runId, mcp).map((item) => item.name))
      const allowed = allowedForRun(runId)
      return [...discoveredTools.values()].filter(
        (item) => !staticNames.has(item.name) && (!allowed || allowed.has(item.name)),
      )
    }

  return {
    model,
    tools,
    callTool,
    evaluate: evaluateForRun(null),
    evaluateForRun,
    execute: async (runId) => {
      const mcp = options.mcpTools ? await options.mcpTools().catch(() => null) : null
      const contextLimits = contextLimitsForRun(runId)
      try {
        const result = await executeRun({
          db: options.db,
          runId,
          model: modelForRun(runId),
          modelName: modelNameForRun(runId),
          pricing: pricingForRun(runId),
          systemPrompt: systemPromptForRun(runId),
          contextBudgetTokens: contextLimits.contextBudgetTokens,
          maxOutputTokens: contextLimits.maxOutputTokens,
          tools: runTools(runId, mcp),
          enrichMessages: enrichWithMemories(runId),
          normalizeArguments: normalizeArgumentsForRun(runId),
          dynamicTools: dynamicToolsForRun(runId, mcp),
          callTool: (tool, arguments_) => callToolTracked(tool, arguments_, runId, null, mcp),
          evaluate: evaluateForRun(runId),
          ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
          maxTotalTokens: options.maxTotalTokens ?? budgetDefaults.maxTotalTokens,
          maxActiveSeconds: options.maxActiveSeconds ?? budgetDefaults.maxActiveSeconds,
          maxToolCalls: options.maxToolCalls ?? budgetDefaults.maxToolCalls,
          maxCostUsd: options.maxCostUsd ?? budgetDefaults.maxCostUsd,
        })
        try {
          applyRunResult(options.db, runId)
        } catch {
          // 任务状态刷新失败不影响运行结果。
        }
        return result
      } finally {
        mcp?.close()
      }
    },
    resume: async (approvalId) => {
      const approval = getApproval(options.db, approvalId)
      const runId = approval?.runId ?? null
      const mcp = options.mcpTools ? await options.mcpTools().catch(() => null) : null
      const contextLimits = contextLimitsForRun(runId)
      try {
        const result = await resumeRunAfterApproval({
          db: options.db,
          approvalId,
          ...(runId ? { systemPrompt: systemPromptForRun(runId) } : {}),
          ...(runId ? { dynamicTools: dynamicToolsForRun(runId, mcp) } : {}),
          contextBudgetTokens: contextLimits.contextBudgetTokens,
          maxOutputTokens: contextLimits.maxOutputTokens,
          ...(runId ? { enrichMessages: enrichWithMemories(runId) } : {}),
          ...(runId ? { normalizeArguments: normalizeArgumentsForRun(runId) } : {}),
          runtime: {
            model: runId ? modelForRun(runId) : model,
            ...(runId ? { modelName: modelNameForRun(runId), pricing: pricingForRun(runId) } : {}),
            tools: runTools(runId, mcp),
            callTool: (tool, arguments_) => callToolTracked(tool, arguments_, runId, approvalId, mcp),
            evaluate: evaluateForRun(runId),
          },
          ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
          maxTotalTokens: options.maxTotalTokens ?? budgetDefaults.maxTotalTokens,
          maxActiveSeconds: options.maxActiveSeconds ?? budgetDefaults.maxActiveSeconds,
          maxToolCalls: options.maxToolCalls ?? budgetDefaults.maxToolCalls,
          maxCostUsd: options.maxCostUsd ?? budgetDefaults.maxCostUsd,
          ...(runId ? { pricing: pricingForRun(runId) } : {}),
        })
        if (runId) {
          try {
            applyRunResult(options.db, runId)
          } catch {
            // 任务状态刷新失败不影响运行结果。
          }
        }
        return result
      } finally {
        mcp?.close()
      }
    },
  }
}

function updatePlan(
  db: OpsDatabase,
  runId: string | null,
  args: Record<string, unknown>,
): ToolExecution {
  const raw = Array.isArray(args.items) ? args.items : []
  const items = raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => ({
      title: String(item.title ?? '').trim(),
      status: String(item.status ?? 'pending'),
    }))
    .filter((item) => item.title && ['pending', 'in_progress', 'completed'].includes(item.status))
    .slice(0, 8)
  if (items.length === 0) return { content: 'items 至少包含一个有效步骤', isError: true }
  if (items.filter((item) => item.status === 'in_progress').length > 1) {
    return { content: '同一时间最多一个 in_progress 步骤', isError: true }
  }
  if (!runId) return { content: '缺少运行上下文', isError: true }
  const run = getRun(db, runId)
  const session = run ? getSession(db, run.sessionId) : null
  if (!session) return { content: '运行或会话不存在', isError: true }
  const state = db.select().from(taskStates).where(eq(taskStates.sessionId, session.id)).get()
  const gateRequired = Boolean(session.planApproval) && !Boolean(state?.planApproved)
  setPlanState(db, session.id, items, gateRequired)
  return { content: '待办清单已更新' }
}

function completeGoal(
  db: OpsDatabase,
  runId: string | null,
  args: Record<string, unknown>,
): ToolExecution {
  const summary = String(args.summary ?? '')
    .trim()
    .slice(0, 2000)
  if (!summary) return { content: 'summary 不能为空', isError: true }
  if (!runId) return { content: '缺少运行上下文', isError: true }
  const run = getRun(db, runId)
  const session = run ? getSession(db, run.sessionId) : null
  if (!run || !session) return { content: '运行或会话不存在', isError: true }
  if (!session.goalMode) return { content: '当前会话未开启目标模式', isError: true }
  appendRunEvent(db, runId, 'goal_completed', {
    summary,
    evidence: String(args.evidence ?? '')
      .trim()
      .slice(0, 4000),
  })
  const existing = db.select().from(taskStates).where(eq(taskStates.sessionId, session.id)).get()
  setGoalState(db, session.id, {
    status: 'completed',
    rounds: Number(existing?.goalRounds ?? 0),
    maxRounds: Number(existing?.goalMaxRounds ?? session.goalMaxRounds ?? 10),
    summary,
    runId,
  })
  return { content: `目标已完成：${summary}` }
}

function dispatchSubagent(
  db: OpsDatabase,
  parentRunId: string | null,
  args: Record<string, unknown>,
): ToolExecution {
  const agentId = String(args.agent_id ?? '').trim()
  const task = String(args.task ?? '').trim()
  if (!agentId || !task) return { content: 'agent_id 和 task 不能为空', isError: true }
  if (task.length > 4000) return { content: 'task 不能超过 4000 字符', isError: true }
  const agent = getAgent(db, agentId)
  if (!agent) return { content: `智能体不存在：${agentId}`, isError: true }
  if (!agent.publishedVersionId) {
    return { content: `智能体《${agent.name}》尚未发布，不能调度`, isError: true }
  }
  if (!parentRunId) return { content: '缺少父运行上下文', isError: true }
  const parent = getRun(db, parentRunId)
  const parentSession = parent ? getSession(db, parent.sessionId) : null
  if (!parentSession) return { content: '父会话不存在', isError: true }

  const childSession = createSession(db, {
    title: `子任务 · ${agent.name}`,
    modelProviderId: parentSession.modelProviderId,
    modelEntryId: parentSession.modelEntryId,
    permissionMode: parentSession.permissionMode,
    workspaceId: parentSession.workspaceId,
    shareMemory: parentSession.shareMemory,
  })
  const childRun = createRun(db, {
    sessionId: childSession.id,
    question: task,
    agentVersionId: agent.publishedVersionId,
    parentRunId,
    readOnly: parent?.readOnly ?? false,
  })
  appendRunEvent(db, parentRunId, 'subagent_dispatched', {
    agent_id: agent.id,
    agent_name: agent.name,
    child_run_id: childRun.id,
    child_session_id: childSession.id,
    task: task.slice(0, 500),
  })
  return {
    content:
      `已派发后台子智能体。\nagent：${agent.name}\nchild_run_id：${childRun.id}\n` +
      `child_session_id：${childSession.id}\n子任务会独立执行；需要结果时调用 check_subagent。`,
  }
}

function checkSubagent(
  db: OpsDatabase,
  parentRunId: string | null,
  args: Record<string, unknown>,
): ToolExecution {
  const childRunId = String(args.run_id ?? '').trim()
  if (!childRunId) return { content: 'run_id 不能为空', isError: true }
  const child = getRun(db, childRunId)
  if (!child || child.parentRunId !== parentRunId) {
    return { content: '只能查询当前运行派发的子任务', isError: true }
  }
  const lines = [
    `子任务状态：${child.status}`,
    `child_run_id：${child.id}`,
    `child_session_id：${child.sessionId}`,
  ]
  if (child.answer) lines.push(`最终答复：\n${child.answer.slice(0, 8000)}`)
  return { content: lines.join('\n') }
}

export function runtimeBudget(db: OpsDatabase): {
  maxSteps: number
  maxTotalTokens: number
  maxActiveSeconds: number
  maxToolCalls: number
  maxCostUsd: number
} {
  const settings = getAppSettings(db)
  return {
    // 旧设置可能是 12；运行时保底 100 轮，避免正常运维任务过早失败。
    maxSteps: Math.max(100, Number(settings.defaultMaxIterations) || 0),
    maxTotalTokens: settings.runMaxTotalTokens,
    maxActiveSeconds: settings.runMaxActiveSeconds,
    maxToolCalls: settings.runMaxToolCalls,
    maxCostUsd: settings.runMaxCostUsd,
  }
}
