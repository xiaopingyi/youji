import {
  executeRun,
  resumeRunAfterApproval,
  type AgentTool,
  type ModelClient,
  type ToolExecution,
} from '@ops-agent/core-agent'
import type { RemoteAgentTools } from '@ops-agent/core-app'
import { execSshCommand } from '@ops-agent/core-connect'
import {
  agentVersions,
  getAppSettings,
  getApproval,
  getRun,
  getSession,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { createBuiltinTools, type ExecFn } from '@ops-agent/core-tools'
import type { OpsMemoryRuntime } from '@ops-agent/memory-ops-adapter'
import { eq } from 'drizzle-orm'

import { MAX_PLAN_COMMANDS } from './command-plan'
import { buildConfigTools } from './config-tools'
import { loadCustomTools } from './custom-tools'
import { createRunGate } from './gate'
import { selectedHostScopes } from './host-scope'
import { LOCAL_TOOLS } from './local-tools'
import type { McpToolSet } from './mcp-runtime'
import {
  createModelSelection,
  resolveProvider,
  resolveProviderApiKey,
} from './model-selection'
import { OPS_COMPACTION_PROMPT, opsApprovalReviewer } from './ops-hooks'
import { createSystemPrompt } from './prompt'
import { createRecall } from './recall'
import { applyRunResult } from './task-state'
import { createToolDispatcher } from './tools'
import { CONTEXT_TOOLS } from './tools/context'
import { memoryTools } from './tools/memory'
import { isUntrustedTool, markContextTainted, wrapUntrusted } from './untrusted'
import { WORKSPACE_TOOLS } from './workspace'

export { resolveProvider, resolveProviderApiKey }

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
  /** 记忆内核（memory.db），记忆功能的唯一存储。 */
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

export function buildRunRuntime(options: RuntimeOptions): RunRuntime {
  const settings = getAppSettings(options.db)
  const budgetDefaults = runtimeBudget(options.db)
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

  let model: ModelClient
  const selection = createModelSelection({
    db: options.db,
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
    ...(options.decrypt ? { decrypt: options.decrypt } : {}),
    ...(options.model ? { injectedModel: options.model } : {}),
    fallbackModel: () => model,
  })
  model =
    options.model ??
    (() => {
      const provider = resolveProvider(options.db)
      return selection.clientFor(provider, provider.model)
    })()

  const callTool = createToolDispatcher({
    db: options.db,
    tools,
    discoveredTools,
    builtins,
    configTools,
    localToolNames,
    workspaceToolNames,
    ...(options.memory ? { memory: options.memory } : {}),
    ...(options.remoteTools ? { remoteTools: options.remoteTools } : {}),
    ...(options.decrypt ? { decrypt: options.decrypt } : {}),
    ...(options.scanWorkspace ? { scanWorkspace: options.scanWorkspace } : {}),
  })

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

  const gate = createRunGate({
    db: options.db,
    ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
    localToolNames,
  })
  const systemPromptForRun = createSystemPrompt({
    db: options.db,
    ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
  })
  const recall = createRecall({
    db: options.db,
    ...(options.memory ? { memory: options.memory } : {}),
  })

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
    evaluate: gate.evaluateForRun(null),
    evaluateForRun: gate.evaluateForRun,
    execute: async (runId) => {
      const mcp = options.mcpTools ? await options.mcpTools().catch(() => null) : null
      const contextLimits = selection.contextLimitsForRun(runId)
      try {
        const result = await executeRun({
          db: options.db,
          runId,
          model: selection.modelForRun(runId),
          modelName: selection.modelNameForRun(runId),
          pricing: selection.pricingForRun(runId),
          systemPrompt: systemPromptForRun(runId),
          reviewApproval: opsApprovalReviewer,
          summaryPrompt: OPS_COMPACTION_PROMPT,
          contextBudgetTokens: contextLimits.contextBudgetTokens,
          maxOutputTokens: contextLimits.maxOutputTokens,
          tools: runTools(runId, mcp),
          enrichMessages: recall.enrichWithMemories(runId),
          normalizeArguments: normalizeArgumentsForRun(runId),
          dynamicTools: dynamicToolsForRun(runId, mcp),
          callTool: (tool, arguments_) => callToolTracked(tool, arguments_, runId, null, mcp),
          evaluate: gate.evaluateForRun(runId),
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
      const contextLimits = selection.contextLimitsForRun(runId)
      try {
        const result = await resumeRunAfterApproval({
          db: options.db,
          approvalId,
          ...(runId ? { systemPrompt: systemPromptForRun(runId) } : {}),
          ...(runId ? { dynamicTools: dynamicToolsForRun(runId, mcp) } : {}),
          reviewApproval: opsApprovalReviewer,
          summaryPrompt: OPS_COMPACTION_PROMPT,
          contextBudgetTokens: contextLimits.contextBudgetTokens,
          maxOutputTokens: contextLimits.maxOutputTokens,
          ...(runId ? { enrichMessages: recall.enrichWithMemories(runId) } : {}),
          ...(runId ? { normalizeArguments: normalizeArgumentsForRun(runId) } : {}),
          runtime: {
            model: runId ? selection.modelForRun(runId) : model,
            ...(runId
              ? {
                  modelName: selection.modelNameForRun(runId),
                  pricing: selection.pricingForRun(runId),
                }
              : {}),
            tools: runTools(runId, mcp),
            callTool: (tool, arguments_) => callToolTracked(tool, arguments_, runId, approvalId, mcp),
            evaluate: gate.evaluateForRun(runId),
          },
          ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
          maxTotalTokens: options.maxTotalTokens ?? budgetDefaults.maxTotalTokens,
          maxActiveSeconds: options.maxActiveSeconds ?? budgetDefaults.maxActiveSeconds,
          maxToolCalls: options.maxToolCalls ?? budgetDefaults.maxToolCalls,
          maxCostUsd: options.maxCostUsd ?? budgetDefaults.maxCostUsd,
          ...(runId ? { pricing: selection.pricingForRun(runId) } : {}),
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
