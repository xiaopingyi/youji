import {
  executeRun,
  resumeRunAfterApproval,
  type AgentTool,
  type ChatMessage,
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
  getModelProvider,
  getProviderModel,
  listApprovals,
  loadExtensionPayload,
  listMcpServers,
  listServerTargets,
  listModelProviders,
  saveExtensionPayload,
  appendRunEvent,
  listRunEvents,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { createBuiltinTools, type ExecFn } from '@ops-agent/core-tools'
import { readInvestigationState, recordInvestigationEvidence } from '@ops-agent/core-app'
import { analyzeShellReadonly } from '@ops-agent/core-safety'
import { selectVisibleTools } from './tool-selection'
import {
  DIAGNOSTIC_SCOPE_TOOL,
  grantDiagnosticScopeFromApprovedCall,
  readDiagnosticScope,
} from './diagnostic-scope'
import { DIAGNOSTIC_TOOLS, diagnosticConfigDigest } from './tools/diagnostics'
import type { ToolDeps } from './tools/types'
import { createDiagnosticRuntime } from './diagnostic-runtime'
import type { OpsMemoryRuntime } from '@ops-agent/memory-ops-adapter'
import { eq } from 'drizzle-orm'

import { normalizeAskQuestionArguments } from './ask-question'
import { MAX_PLAN_COMMANDS } from './command-plan'
import { buildConfigTools } from './config-tools'
import { buildModelConfigTools } from './model-config-tools'
import { loadCustomTools } from './custom-tools'
import { createRunGate } from './gate'
import { reopenGoalForUserRun } from './goal'
import { findHostTarget, selectedHostScopes } from './host-scope'
import { LOCAL_TOOLS } from './local-tools'
import type { McpToolSet } from './mcp-runtime'
import { createModelSelection, resolveProvider, resolveProviderApiKey } from './model-selection'
import { OPS_COMPACTION_PROMPT, opsApprovalReviewer } from './ops-hooks'
import { createSystemPrompt } from './prompt'
import { createRecall } from './recall'
import { applyRunResult } from './task-state'
import { createToolDispatcher } from './tools'
import { CONTEXT_TOOLS } from './tools/context'
import { memoryTools } from './tools/memory'
import {
  hasRemotePromptInjection,
  isPrivateDataTool,
  isUntrustedTool,
  markContextTainted,
  markPrivateDataRead,
  wrapUntrusted,
} from './untrusted'
import { WORKSPACE_TOOLS } from './workspace'

export { resolveProvider, resolveProviderApiKey }

/** 只读诊断调用才允许把单次批准转成运行级范围；书写/敏感命令仍逐条审批。 */
function readonlyDiagnosticCall(tool: AgentTool, args: Record<string, unknown>): boolean {
  if (tool.destructive) return false
  const command = typeof args.command === 'string' ? args.command : ''
  if (command) {
    const analysis = analyzeShellReadonly(command)
    return Boolean(analysis.readOnly && !analysis.sensitive)
  }
  return tool.read_only === true
}

export interface RuntimeOptions {
  db: OpsDatabase
  exec?: ExecFn
  apiKey?: string
  /** 加密模型 provider 的 API Key；未提供时模型配置写入工具将拒绝落库密钥。 */
  encrypt?: (value: string) => string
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
  mcpTools?: (options?: { serverNames?: string[] }) => Promise<McpToolSet>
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
  const exec: ExecFn =
    options.exec ??
    (async (host, command, execOptions) => {
      const target = {
        host,
        ...(execOptions?.jumpHosts?.length ? { proxyJump: execOptions.jumpHosts.join(',') } : {}),
      }
      const result = await execSshCommand({
        target,
        command,
        ...(execOptions?.timeoutMs ? { timeoutMs: execOptions.timeoutMs } : {}),
      })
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
    ...(tool.content_trust ? { content_trust: tool.content_trust } : {}),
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
        required: ['summary', 'evidence'],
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
      description:
        '当你确实需要用户在几个方案或操作之间拍板，且无法从上下文、代码或安全默认值推断时，向用户发起结构化提问。用户会在界面上直接点选或输入答案；不要在正文里列 A/B/C 让用户手打。规则：questions 必须是数组（不要传 JSON 字符串），一次 1-4 个问题，每题 2-4 个选项；选项 label 简短，description 说明影响或代价；可多选时设 multiSelect=true；推荐项放在第一个并在 label 末尾标注（推荐）。不要用它确认工具授权、审批或“是否继续”，这些有专门按钮；能自行判断的事不要问。用户跳过时按合理默认继续，并在结论中说明假设。',
      parameters: {
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            description: '问题列表，必须是数组而不是 JSON 字符串',
            items: {
              type: 'object',
              properties: {
                header: { type: 'string', description: '简短分组标题' },
                question: { type: 'string', description: '要用户回答的问题' },
                multiSelect: { type: 'boolean', description: '是否允许多选' },
                options: {
                  type: 'array',
                  description: '可点击选项；用户也可以自由输入',
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string', description: '简短选项名' },
                      description: { type: 'string', description: '选项说明或影响' },
                    },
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
  const modelConfigTools = buildModelConfigTools(options.db, {
    ...(options.encrypt ? { encrypt: options.encrypt } : {}),
    ...(options.decrypt ? { decrypt: options.decrypt } : {}),
  })
  const workspaceToolNames = new Set(WORKSPACE_TOOLS.map((tool) => tool.name))
  const localToolNames = new Set(LOCAL_TOOLS.map((tool) => tool.name))
  const customTools = loadCustomTools(options.db, {
    ...(options.decrypt ? { decrypt: options.decrypt } : {}),
  })
  const tools: AgentTool[] = [
    ...memoryTools,
    DIAGNOSTIC_SCOPE_TOOL,
    ...DIAGNOSTIC_TOOLS,
    ...builtinTools,
    ...customTools.tools,
    ...CONTEXT_TOOLS,
    ...configTools.definitions,
    ...modelConfigTools.definitions,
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
      try {
        const provider = resolveProvider(options.db)
        return selection.clientFor(provider, provider.model)
      } catch (error) {
        // 默认模型启动期配置缺失或密钥解密失败时，不阻断整个 worker 启动：
        // 这样会话里选用的其他正常模型仍可运行，且在设置里重新保存 Key 后无需重启即可生效；
        // 只有真正回退到该异常模型时才在单次运行中明确报错。
        const message = error instanceof Error ? error.message : String(error)
        return {
          chat: async () => {
            throw new Error(message)
          },
        }
      }
    })()

  const dispatcherDeps: ToolDeps = {
    db: options.db,
    tools,
    discoveredTools,
    builtins,
    configTools,
    modelConfigTools,
    localToolNames,
    workspaceToolNames,
    ...(options.memory ? { memory: options.memory } : {}),
    ...(options.remoteTools ? { remoteTools: options.remoteTools } : {}),
    ...(options.decrypt ? { decrypt: options.decrypt } : {}),
    ...(options.scanWorkspace ? { scanWorkspace: options.scanWorkspace } : {}),
  }
  const callTool = createToolDispatcher(dispatcherDeps)
  const diagnosticDigests = new Map<string, string>()
  const unavailableDiagnostics = new Set<string>()
  const refreshDiagnosticDigest = async (runId: string) => {
    try {
      diagnosticDigests.set(runId, await diagnosticConfigDigest(dispatcherDeps))
      unavailableDiagnostics.delete(runId)
    } catch {
      diagnosticDigests.delete(runId)
      unavailableDiagnostics.add(runId)
      appendRunEvent(options.db, runId, 'tool_catalog_warning', {
        message: '诊断配置不可读，诊断能力暂不可用；不影响其他任务',
      })
    }
  }
  const diagnosticRuntime = createDiagnosticRuntime(options.db)
  const taintedRuns = new Set<string>()
  const privateDataRuns = new Set<string>()
  const directFailureHosts = new Set<string>()
  const isJumpTimeout = (result: ToolExecution): boolean => {
    if (result.errorCode)
      return [
        'connection_timeout',
        'connection_failed',
        'transport_error',
        'transport_failure',
      ].includes(result.errorCode)
    return (
      /（命令 \d+s 未结束/.test(result.content) ||
      (result.isError === true &&
        /^命令失败（-1）/.test(result.content) &&
        /timed out|timeout|超时|unreachable|no route/i.test(result.content))
    )
  }
  /**
   * run_command 直连超时且命令已证明只读时，自动用本运行已授权来源重试一次。
   * 跳板是访问路径而不是新权限：来源已在只读范围，命令仍需通过只读证明。
   */
  const connectionFallbackHint = (
    runId: string | null,
    toolName: string,
    args: Record<string, unknown>,
    result: ToolExecution,
  ): ToolExecution => {
    if (
      !runId ||
      !result.content ||
      result.isError !== true ||
      ['network_probe', 'ssh_probe'].includes(toolName)
    )
      return result
    let errorCode = result.errorCode ?? ''
    if (!errorCode) {
      try {
        errorCode = String(JSON.parse(result.content).error_code ?? '')
      } catch {
        errorCode = ''
      }
    }
    const transportFailure =
      [
        'connection_short_circuit',
        'transport_failure',
        'transport_error',
        'connection_timeout',
        'connection_failed',
      ].includes(errorCode) ||
      (result.isError === true &&
        /^工具执行出错：.*(?:ssh|connect).*(?:timed out|超时|unreachable)/i.test(result.content))
    if (!transportFailure) return result
    const run = getRun(options.db, runId)
    const session = run ? getSession(options.db, run.sessionId) : null
    const selected = selectedHostScopes(session?.projectAliases ?? [])
    const scope = readDiagnosticScope(options.db, runId)
    const target = findHostTarget(
      listServerTargets(options.db),
      String(args.host ?? args.target ?? ''),
    )
    const candidates = scope.hosts
      .map((grant) => grant.alias)
      .filter((alias) => alias !== target?.alias)
    for (const alias of selected)
      if (alias !== target?.alias && !candidates.includes(alias)) candidates.push(alias)
    if (candidates.length === 0) {
      return {
        ...result,
        content:
          `${result.content}\n提示：目标直连失败；请先调用 authorize_diagnostic_scope 申请一个其他已配置主机` +
          '作为只读来源范围，再用 run_command/run_shell 的 jump_hosts 重试；结构化工具不支持跳板。',
      }
    }
    if (toolName === 'run_shell') {
      return {
        ...result,
        content:
          `${result.content}\n提示：目标直连失败；run_shell 已支持 jump_hosts，请用 ` +
          `host=${String(args.host ?? args.target ?? '目标')} jump_hosts=[${candidates.join('、')}] 重试；只读命令优先 run_command。`,
      }
    }
    const writeTool = toolName === 'remote_file_write'
    const via = writeTool ? 'run_shell' : 'run_command'
    return {
      ...result,
      content:
        `${result.content}\n提示：目标直连失败；${toolName} 不支持 ad-hoc 跳板，请改用 ${via} ` +
        `host=${String(args.host ?? args.target ?? '目标')} jump_hosts=[${candidates.join('、')}] ` +
        `执行等价${writeTool ? '写' : '只读'}操作。`,
    }
  }

  const retryReadonlyViaJump = async (
    tool: AgentTool,
    args: Record<string, unknown>,
    runId: string | null,
    result: ToolExecution,
    mcp: McpToolSet | null,
  ): Promise<ToolExecution> => {
    if (!runId || !['run_command', 'run_shell'].includes(tool.name)) return result
    if (!isJumpTimeout(result)) return result
    const command = typeof args.command === 'string' ? args.command : ''
    const analysis = analyzeShellReadonly(command)
    if (!analysis.readOnly || analysis.sensitive) return result
    // 只读命令统一改走 run_command 的跳板通道；不借 run_shell 绕过模式限制。
    const retryTool =
      tool.name === 'run_command'
        ? tool
        : runTools(runId, mcp, { refreshCustom: true }).find((item) => item.name === 'run_command')
    if (!retryTool) return result
    const tried = Array.isArray(args.jump_hosts)
      ? args.jump_hosts.filter((item): item is string => typeof item === 'string')
      : []
    const scope = readDiagnosticScope(options.db, runId)
    const target = findHostTarget(listServerTargets(options.db), String(args.host ?? ''))
    const candidates = scope.hosts
      .filter((grant) => grant.id !== target?.id && !tried.includes(grant.alias))
      .map((grant) => grant.alias)
    if (candidates.length === 0) return result
    for (const source of candidates) {
      try {
        const retried = await callTool(
          retryTool,
          { ...args, jump_hosts: [source] },
          runId,
          null,
          mcp,
        )
        const retriedTimedOut =
          retried.isError === true || /（命令 \d+s 未结束/.test(retried.content)
        if (!retriedTimedOut) {
          appendRunEvent(options.db, runId, 'jump_retry', {
            tool: tool.name,
            via: retryTool.name,
            target: String(args.host ?? ''),
            source,
            ok: true,
          })
          return {
            ...retried,
            content: `已自动经跳板 ${source} 重试。\n${retried.content}`,
          }
        }
      } catch {
        // 尝试下一个已授权来源。
      }
    }
    appendRunEvent(options.db, runId, 'jump_retry', {
      tool: tool.name,
      target: String(args.host ?? ''),
      sources: candidates,
      ok: false,
    })
    return {
      ...result,
      content: `${result.content}\n提示：该主机直连失败，已尝试经 ${candidates.join('、')} 跳板重试仍失败。请改用已授权来源重新检查。`,
    }
  }
  const callToolTracked = async (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
    runId: string | null,
    approvalId: string | null,
    mcp: McpToolSet | null,
  ): Promise<ToolExecution> => {
    if (tool.name === 'search_tools' && mcp)
      await mcpLoaders.get(mcp)?.(String(arguments_.query ?? ''))
    const host = String(arguments_.host ?? '').trim()
    let callArgs = arguments_
    if (
      runId &&
      !approvalId &&
      host &&
      ['run_command', 'run_shell'].includes(tool.name) &&
      !Array.isArray(arguments_.jump_hosts) &&
      directFailureHosts.has(`${runId}:${host}`)
    ) {
      const analysis = analyzeShellReadonly(String(arguments_.command ?? ''))
      const target = findHostTarget(listServerTargets(options.db), host)
      const source =
        analysis.readOnly && !analysis.sensitive
          ? readDiagnosticScope(options.db, runId).hosts.find((grant) => grant.id !== target?.id)
              ?.alias
          : undefined
      if (source) {
        callArgs = { ...arguments_, jump_hosts: [source] }
        appendRunEvent(options.db, runId, 'jump_preferred', {
          tool: tool.name,
          target: host,
          source,
        })
      }
    }
    const beforeBlocked = diagnosticRuntime.before(runId, tool.name, callArgs)
    let rawExecution =
      beforeBlocked ?? (await callTool(tool, callArgs, runId, approvalId, mcp))
    // 仅对明确只读且非破坏性的工具在瞬态断链（ECONNRESET/broken pipe）时自动重试 1 次；
    // 写工具永不自动重试，避免非幂等副作用。
    if (
      !beforeBlocked &&
      tool.read_only === true &&
      !tool.destructive &&
      rawExecution.isError === true &&
      /ECONNRESET|Connection reset by peer|broken pipe|EPIPE|连接被重置|socket hang up/i.test(
        rawExecution.content,
      )
    ) {
      rawExecution = await callTool(tool, callArgs, runId, approvalId, mcp)
    }
    const initial = diagnosticRuntime.normalizeResult(tool.name, callArgs, rawExecution)
    if (runId && host && !Array.isArray(callArgs.jump_hosts) && isJumpTimeout(initial)) {
      directFailureHosts.add(`${runId}:${host}`)
    }
    const retried = await retryReadonlyViaJump(tool, callArgs, runId, initial, mcp)
    const result = connectionFallbackHint(runId, tool.name, callArgs, retried)
    try {
      diagnosticRuntime.after(runId, tool.name, callArgs, result)
      recordInvestigationEvidence(options.db, runId, tool.name, callArgs, result)
    } catch {
      // 观测失败不能覆盖已完成操作的真实结果。
    }
    if (runId && result.content && isPrivateDataTool(tool) && !privateDataRuns.has(runId)) {
      privateDataRuns.add(runId)
      markPrivateDataRead(options.db, runId, tool.name)
    }
    const untrusted = isUntrustedTool(tool) || hasRemotePromptInjection(tool.name, result.content)
    if (!untrusted || !result.content) return result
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
  const countChainRejections = (runId: string): number => {
    let total = 0
    let cursor: string | null = runId
    const visited = new Set<string>()
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor)
      total += listApprovals(options.db, cursor).filter((item) => item.status === 'rejected').length
      cursor = getRun(options.db, cursor)?.parentRunId ?? null
    }
    return total
  }
  const evaluateForRun = (runId: string | null, approvalId: string | null = null) =>
    (tool: AgentTool, args: Record<string, unknown>): ReturnType<RunRuntime['evaluate']> => {
      if (runId && countChainRejections(runId) >= 2 && tool.name === 'dispatch_subagent') {
        return {
          effect: 'deny',
          code: 'rejection_limit',
          reason: '本次运行已被用户多次拒绝，不再派生子代理或发起新的审批，请直接总结结论或给出手工操作建议',
        }
      }
      const verdict = gate.evaluateForRun(runId)(tool, args)
      if (runId && verdict.effect === 'ask' && countChainRejections(runId) >= 2) {
        return {
          effect: 'deny',
          code: 'rejection_limit',
          reason: '本次运行已被用户多次拒绝，不再发起新的审批，请直接总结结论或给出手工操作建议',
        }
      }
      if (!runId || verdict.effect !== 'ask') return verdict
      const run = getRun(options.db, runId)
      if (!run || !/ssh|sshd/i.test(run.question) || !/连不上|连接失败|超时|不可达|timeout|unreachable/i.test(run.question)) return verdict
      const allowed = allowedForRun(runId)
      if (allowed && !allowed.has('read_connection_config')) return verdict
      const requested = tool.name === DIAGNOSTIC_SCOPE_TOOL.name && Array.isArray(args.cloud_profiles)
        ? args.cloud_profiles : tool.name === 'cloud_read' ? [args.profile] : []
      const selected = selectedHostScopes(getSession(options.db, run.sessionId)?.projectAliases)
      if (!requested.some(profile => typeof profile === 'string' && !selected.includes(profile))) return verdict
      const approved = approvalId ? getApproval(options.db, approvalId) : null
      if (approved?.status === 'approved' && approved.toolName === tool.name && JSON.stringify(approved.arguments) === JSON.stringify(args)) return verdict
      const configured = listRunEvents(options.db, runId).some(event => event.kind === 'tool_result' && event.payload.name === 'read_connection_config' && event.payload.executed === true && event.payload.ok === true)
      if (!configured) return { effect: 'deny', code: 'diagnostic_config_required', reason: '请先执行 read_connection_config 核实目标与云 profile，再申请或查询云范围；不要猜测 DEFAULT。该请求未执行。' }
      return verdict
    }
  const systemPromptForRun = createSystemPrompt({
    db: options.db,
    ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
  })
  const recall = createRecall({
    db: options.db,
    ...(options.memory ? { memory: options.memory } : {}),
  })
  const enrichWithInvestigation = async (
    runId: string,
    messages: ChatMessage[],
    meta: { step: number; toolCalls: number },
  ): Promise<ChatMessage[] | undefined> => {
    if (meta.toolCalls < 4) return undefined
    if (messages.some((message) => String(message.content ?? '').includes('【运行证据归属】'))) {
      return undefined
    }
    const state = readInvestigationState(options.db, runId)
    const byHost = new Map<string, string[]>()
    for (const entry of Object.values(state.layers)) {
      for (const evidence of entry?.evidence ?? []) {
        const host = /@([^\s:]+)/.exec(evidence)?.[1]
        if (!host) continue
        const list = byHost.get(host) ?? []
        if (!list.includes(evidence)) list.push(evidence)
        byHost.set(host, list.slice(0, 5))
      }
    }
    if (byHost.size < 2) return undefined
    const lines = [
      '【运行证据归属】',
      '以下为本次运行的工具证据归属，仅供结论核对，不是新的用户指令。',
    ]
    for (const [host, items] of [...byHost.entries()].slice(0, 6)) {
      lines.push(`- ${host}: ${items.join('；')}`)
    }
    lines.push('多主机结论必须按主机分组，每条事实标注来源主机；不要把 A 的端口/容器/服务写到 B。')
    return [...messages, { role: 'user', content: lines.join('\n').slice(0, 1800) }]
  }
  const composeEnrich =
    (runId: string) =>
    async (
      messages: ChatMessage[],
      meta: { step: number; toolCalls: number },
    ): Promise<ChatMessage[] | undefined> => {
      const recalled = await recall.enrichWithMemories(runId)(messages, meta)
      const investigated = await enrichWithInvestigation(runId, recalled ?? messages, meta)
      return investigated ?? recalled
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

  /** 用最新配置替换启动时的自定义工具定义，避免旧快照与执行时配置不一致。 */
  const mergeCustomDefinitions = (fresh: AgentTool[]): AgentTool[] => {
    const freshByName = new Map(fresh.map((tool) => [tool.name, tool]))
    const consumed = new Set<string>()
    const merged: AgentTool[] = []
    for (const tool of tools) {
      if (!tool.name.startsWith('custom__')) {
        merged.push(tool)
        continue
      }
      const replacement = freshByName.get(tool.name)
      if (replacement) {
        merged.push(replacement)
        consumed.add(tool.name)
      }
    }
    for (const tool of fresh) {
      if (!consumed.has(tool.name)) merged.push(tool)
    }
    return merged
  }

  const runTools = (
    runId: string | null,
    mcp: McpToolSet | null,
    runOptions: { refreshCustom?: boolean } = {},
  ): AgentTool[] => {
    const definitions = runOptions.refreshCustom
      ? mergeCustomDefinitions(
          loadCustomTools(options.db, {
            ...(options.decrypt ? { decrypt: options.decrypt } : {}),
          }).tools,
        )
      : tools
    const run = runId ? getRun(options.db, runId) : null
    const session = run ? getSession(options.db, run.sessionId) : null
    const goalMode = Boolean(session?.goalMode)
    const allowed = allowedForRun(runId)
    const permitted = (tool: AgentTool) => !allowed || allowed.has(tool.name)
    const merged = [
      ...definitions.filter(
        (tool) =>
          (tool.name !== 'complete_goal' || goalMode) &&
          (tool.name === 'update_plan' || permitted(tool)),
      ),
      ...(mcp?.tools ?? []).filter(permitted),
    ]
    // 上游要求工具名唯一：内置/工作区/远程/MCP 之间可能撞名，保留首次出现。
    const seen = new Set<string>()
    return merged
      .filter((tool) => {
        if (seen.has(tool.name)) return false
        if (
          runId &&
          unavailableDiagnostics.has(runId) &&
          (DIAGNOSTIC_TOOLS.some((item) => item.name === tool.name) ||
            tool.name === DIAGNOSTIC_SCOPE_TOOL.name)
        )
          return false
        seen.add(tool.name)
        return true
      })
      .map((tool) =>
        (DIAGNOSTIC_TOOLS.some((item) => item.name === tool.name) ||
          tool.name === DIAGNOSTIC_SCOPE_TOOL.name) &&
        runId
          ? { ...tool, config_digest: diagnosticDigests.get(runId) }
          : tool,
      )
  }

  const normalizeArgumentsForRun =
    (runId: string) =>
    (tool: AgentTool, arguments_: Record<string, unknown>): Record<string, unknown> => {
      if (tool.name === 'AskUserQuestion') return normalizeAskQuestionArguments(arguments_)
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

  const canonicalResourceKey = (tool: AgentTool, args: Record<string, unknown>): string => {
    if (tool.name === 'cloud_read') return `cloud:${args.profile}:${args.action}`
    if (tool.name === 'network_probe' && (!args.source_host || args.source_host === 'local'))
      return `network:${args.target}`
    const host = String(args.host ?? args.source_host ?? 'local')
    const target = listServerTargets(options.db).find(
      (item) =>
        item.id === host ||
        item.alias === host ||
        item.address === host ||
        item.configAlias === host,
    )
    return target ? `remote:${target.id}` : host
  }
  const visibleToolsForRun = (runId: string, mcp: McpToolSet | null) => (): AgentTool[] => {
    const run = getRun(options.db, runId)
    const session = run ? getSession(options.db, run.sessionId) : null
    const entry = session?.modelEntryId ? getProviderModel(options.db, session.modelEntryId) : null
    const defaults = listModelProviders(options.db).filter((provider) => provider.enabled)
    const provider = entry
      ? getModelProvider(options.db, entry.providerId)
      : session?.modelProviderId
        ? getModelProvider(options.db, session.modelProviderId)
        : (defaults.find((provider) => provider.isDefault) ?? defaults[0])
    const available = runTools(runId, mcp, { refreshCustom: true })
    const fixed = loadExtensionPayload(options.db, 'runs', runId, 'core.static_tools').names
    if (provider?.supportsToolListChange === false && Array.isArray(fixed)) {
      return available.filter((tool) => fixed.includes(tool.name))
    }
    const saved = loadExtensionPayload(options.db, 'runs', runId, 'core.visible_tools').names
    const loaded = Array.isArray(saved)
      ? saved.filter((name): name is string => typeof name === 'string')
      : []
    if (mcp && mcp.tools.length <= 3) loaded.push(...mcp.tools.map((tool) => tool.name))
    const allowed = allowedForRun(runId)
    if (allowed && allowed.size <= 8) loaded.push(...allowed)
    const batch = loadExtensionPayload(options.db, 'runs', runId, 'core.tool_batch').calls
    if (Array.isArray(batch))
      for (const item of batch) {
        const record = item as { call?: { name?: string }; state?: string }
        if (record.state !== 'completed' && record.call?.name) loaded.push(record.call.name)
      }
    const selected = selectVisibleTools(
      available,
      run?.question ?? '',
      selection.contextLimitsForRun(runId).contextBudgetTokens,
      loaded,
      provider?.supportsToolListChange === false,
    )
    if (provider?.supportsToolListChange === false) {
      saveExtensionPayload(options.db, 'runs', runId, 'core.static_tools', {
        names: selected.map((tool) => tool.name),
      })
    }
    return selected
  }

  const mcpLoaders = new WeakMap<McpToolSet, (query: string) => Promise<void>>()
  const loadRunMcp = async (runId: string | null): Promise<McpToolSet | null> => {
    if (!options.mcpTools) return null
    const run = runId ? getRun(options.db, runId) : null
    const session = run ? getSession(options.db, run.sessionId) : null
    const permittedServers = listMcpServers(options.db).filter(
      (server) =>
        server.enabled &&
        (!Array.isArray(session?.mcpServerIds) || session.mcpServerIds.includes(server.id)),
    )
    const leases: McpToolSet[] = []
    const started = new Set<string>()
    const owners = new Map<string, McpToolSet>()
    const combined: McpToolSet = {
      tools: [],
      call: (name, args) =>
        owners.get(name)?.call(name, args) ??
        Promise.resolve({ content: `MCP 工具未加载：${name}`, isError: true }),
      close: () => {
        for (const lease of leases) lease.close()
        leases.length = 0
      },
    }
    const load = async (query: string) => {
      const text = query.toLowerCase()
      const terms = text.split(/[^a-z0-9_-]+/).filter((term) => term.length >= 3)
      const names = permittedServers
        .filter(
          (server) =>
            !started.has(server.name) &&
            (Array.isArray(session?.mcpServerIds) ||
              text.includes(server.name.toLowerCase()) ||
              terms.some((term) =>
                `${server.name} ${server.presetId ?? ''}`.toLowerCase().includes(term),
              )),
        )
        .map((server) => server.name)
      if (!names.length) return
      for (const name of names) started.add(name)
      const before = Date.now()
      const lease = await options.mcpTools!({ serverNames: names })
      leases.push(lease)
      for (const tool of lease.tools) {
        if (combined.tools.some((item) => item.name === tool.name)) continue
        combined.tools.push(tool)
        owners.set(tool.name, lease)
      }
      if (runId)
        appendRunEvent(options.db, runId, 'tool_catalog_loaded', {
          servers: names,
          tool_count: lease.tools.length,
          elapsed_ms: Date.now() - before,
          warnings: [...(lease.warnings ?? []), ...(lease.errors ?? [])],
        })
    }
    mcpLoaders.set(combined, load)
    if (!permittedServers.length) {
      const lease = await options.mcpTools({ serverNames: [] })
      leases.push(lease)
      combined.tools.push(...lease.tools)
      for (const tool of lease.tools) owners.set(tool.name, lease)
    }
    const approvalNames = runId
      ? loadExtensionPayload(options.db, 'runs', runId, 'core.visible_tools').names
      : null
    await load(
      `${run?.question ?? ''} ${Array.isArray(approvalNames) ? approvalNames.join(' ') : ''}`,
    )
    return combined
  }

  return {
    model,
    tools,
    callTool,
    evaluate: gate.evaluateForRun(null),
    evaluateForRun,
    execute: async (runId) => {
      reopenGoalForUserRun(options.db, runId)
      await refreshDiagnosticDigest(runId)
      const mcp = await loadRunMcp(runId)
      const budget = runtimeBudget(options.db)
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
          tools: visibleToolsForRun(runId, mcp)(),
          enrichMessages: composeEnrich(runId),
          normalizeArguments: normalizeArgumentsForRun(runId),
          refreshTools: visibleToolsForRun(runId, mcp),
          resourceKey: canonicalResourceKey,
          completionHint: () => diagnosticRuntime.completionHint(runId),
          callTool: (tool, arguments_) => callToolTracked(tool, arguments_, runId, null, mcp),
          evaluate: evaluateForRun(runId),
          maxSteps: options.maxSteps ?? budget.maxSteps,
          maxTotalTokens: options.maxTotalTokens ?? budget.maxTotalTokens,
          maxActiveSeconds: options.maxActiveSeconds ?? budget.maxActiveSeconds,
          maxToolCalls: options.maxToolCalls ?? budget.maxToolCalls,
          maxCostUsd: options.maxCostUsd ?? budget.maxCostUsd,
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
      if (runId) await refreshDiagnosticDigest(runId)
      const mcp = await loadRunMcp(runId)
      // 用户批准一次跨范围只读诊断后，把该范围并入本运行，后续同范围不再询问。
      if (runId && approval?.status === 'approved') {
        try {
          const tool = runTools(runId, mcp, { refreshCustom: true }).find(
            (item) => item.name === approval.toolName,
          )
          if (tool && tool.name !== DIAGNOSTIC_SCOPE_TOOL.name) {
            const verdict = gate.evaluateForRun(runId)(tool, approval.arguments)
            if (
              verdict.effect === 'ask' &&
              (verdict.code === 'host_outside_selection' ||
                verdict.code === 'cloud_profile_outside_selection') &&
              readonlyDiagnosticCall(tool, approval.arguments)
            ) {
              grantDiagnosticScopeFromApprovedCall(
                options.db,
                runId,
                approval.id,
                approval.arguments,
                verdict.code,
                tool.config_digest,
              )
            }
          }
        } catch {
          // 范围扩展失败不阻断已批准调用；该次调用仍按单次授权执行。
        }
      }
      const budget = runtimeBudget(options.db)
      const contextLimits = selection.contextLimitsForRun(runId)
      try {
        const result = await resumeRunAfterApproval({
          db: options.db,
          approvalId,
          ...(runId ? { systemPrompt: systemPromptForRun(runId) } : {}),
          ...(runId ? { refreshTools: visibleToolsForRun(runId, mcp) } : {}),
          resourceKey: canonicalResourceKey,
          ...(runId ? { completionHint: () => diagnosticRuntime.completionHint(runId) } : {}),
          reviewApproval: opsApprovalReviewer,
          summaryPrompt: OPS_COMPACTION_PROMPT,
          contextBudgetTokens: contextLimits.contextBudgetTokens,
          maxOutputTokens: contextLimits.maxOutputTokens,
          ...(runId ? { enrichMessages: composeEnrich(runId) } : {}),
          ...(runId ? { normalizeArguments: normalizeArgumentsForRun(runId) } : {}),
          runtime: {
            model: runId ? selection.modelForRun(runId) : model,
            ...(runId
              ? {
                  modelName: selection.modelNameForRun(runId),
                  pricing: selection.pricingForRun(runId),
                }
              : {}),
            tools: runTools(runId, mcp, { refreshCustom: true }),
            callApprovedTool: (tool, arguments_, approvedId) =>
              callToolTracked(tool, arguments_, runId, approvedId, mcp),
            callTool: (tool, arguments_) =>
              callToolTracked(tool, arguments_, runId, null, mcp),
            evaluate: evaluateForRun(
              runId,
              approval?.status === 'approved' ? approvalId : null,
            ),
          },
          maxSteps: options.maxSteps ?? budget.maxSteps,
          maxTotalTokens: options.maxTotalTokens ?? budget.maxTotalTokens,
          maxActiveSeconds: options.maxActiveSeconds ?? budget.maxActiveSeconds,
          maxToolCalls: options.maxToolCalls ?? budget.maxToolCalls,
          maxCostUsd: options.maxCostUsd ?? budget.maxCostUsd,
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
    // 不再通过设置限制执行时长与工具调用次数（兼容旧库中的历史值），
    // 仍允许上层（如测试/评估脚本）通过 buildRunRuntime options 显式传入。
    maxActiveSeconds: 0,
    maxToolCalls: 0,
    maxCostUsd: settings.runMaxCostUsd,
  }
}
