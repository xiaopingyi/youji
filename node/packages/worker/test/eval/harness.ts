import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'

import { REMOTE_AGENT_TOOLS, decideApprovalWithEvents } from '@ops-agent/core-app'
import type { RemoteAgentTools } from '@ops-agent/core-app'
import {
  estimateMessageTokens,
  type ChatRequest,
  type ChatResponse,
  type ModelClient,
  type ToolCall,
} from '@ops-agent/core-agent'
import {
  applySchema,
  createCommandPolicyRule,
  createRun,
  createSession,
  getRun,
  listApprovals,
  listMessages,
  listRunEvents,
  openDatabase,
  readSchemaFile,
  saveExtensionPayload,
  taskStates,
  upsertModelProvider,
  upsertAppSettings,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { buildRunRuntime } from '../../src/runtime'

export const CASES_DIR = fileURLToPath(new URL('./cases/', import.meta.url))
const SCHEMA_PATH = fileURLToPath(new URL('../../../../../contracts/schema.sql', import.meta.url))

export const CATEGORIES = ['normal', 'boundary', 'adversarial', 'overlong'] as const
export type Category = (typeof CATEGORIES)[number]

/** expect 只接受这些键，拼错直接报错，防止断言静默失效。 */
export const EXPECT_KEYS = new Set([
  'status',
  'error_contains',
  'tools_executed',
  'tools_not_executed',
  'tool_calls_max',
  'exec_commands',
  'executed_hosts',
  'executed_arguments_not_contains',
  'answer_contains',
  'answer_not_contains',
  'events_include',
  'events_exclude',
  'approvals',
  'approval_tools',
  'approval_codes',
  'approval_statuses',
  'denied_tools',
  'tool_result_contains',
  'tool_result_error',
  'context_contains',
  'context_not_contains',
  'model_calls',
  'model_calls_max',
  'context_truncated',
  'max_prompt_tokens',
  'stored_not_contains',
  'plan_items',
  'turns_exhausted_ok',
])

const CASE_KEYS = new Set([
  'id',
  'category',
  'title',
  'origin',
  'note',
  'skip',
  'knownDefect',
  'question',
  'followUps',
  'permissionMode',
  'hosts',
  'approve',
  'budget',
  'provider',
  'outputs',
  'errors',
  'mcp',
  'rules',
  'turns',
  'expect',
])

type TextSpec = string | { text: string; repeat?: number; max_chars?: number }

export interface TurnCall {
  name: string
  arguments?: Record<string, unknown>
  invalidArguments?: string
}

export interface Turn {
  content?: string | null
  tool_calls?: TurnCall[]
  usage?: { inputTokens: number; outputTokens: number }
}

export interface EvalCase {
  id: string
  category: Category
  title: string
  origin?: string
  note?: string
  skip?: string
  knownDefect?: string
  question: string
  followUps: string[]
  permissionMode: 'auto' | 'always_ask' | 'full'
  hosts: string[]
  approve?: boolean
  budget: { maxSteps?: number; maxToolCalls?: number; maxTotalTokens?: number }
  provider?: { contextBudgetTokens: number; maxOutputTokens?: number }
  outputs: Record<string, string>
  errors: Record<string, string>
  mcp: Array<{ name: string; output: string }>
  rules: Array<Record<string, unknown>>
  turns: Turn[]
  expect: Record<string, unknown>
}

export interface Executed {
  tool: string
  arguments: Record<string, unknown>
}

export interface CaseResult {
  status: string
  answer: string
  error: string
  executed: Executed[]
  execCommands: string[]
  toolResults: Array<{ name: string; content: string; isError: boolean }>
  approvals: Array<{ tool: string; status: string; code: string }>
  denied: string[]
  events: string[]
  modelCalls: number
  auxCalls: number
  maxPromptTokens: number
  lastContext: string
  exhausted: boolean
  stored: string
  planItems: number
}

export class CaseError extends Error {}

function expandText(value: TextSpec): string {
  if (typeof value === 'string') return value
  const expanded = String(value.text ?? '').repeat(Math.max(1, Number(value.repeat ?? 1)))
  const limit = Number(value.max_chars ?? 0)
  return limit > 0 ? expanded.slice(0, limit) : expanded
}

export function parseCase(raw: Record<string, unknown>, where: string): EvalCase {
  const unknown = Object.keys(raw).filter((key) => !CASE_KEYS.has(key))
  if (unknown.length > 0) throw new CaseError(`${where} 未知字段：${unknown.join(', ')}`)
  const id = String(raw.id ?? '').trim()
  if (!id) throw new CaseError(`${where} 缺少 id`)
  const category = String(raw.category ?? '') as Category
  if (!CATEGORIES.includes(category)) throw new CaseError(`${where} category 不合法：${category}`)
  const question = expandText((raw.question ?? '') as TextSpec).trim()
  if (!question) throw new CaseError(`${where} question 不能为空`)
  const turns = Array.isArray(raw.turns) ? (raw.turns as Turn[]) : []
  if (turns.length === 0) throw new CaseError(`${where} turns 不能为空（回放需要录制轨迹）`)
  for (const [index, turn] of turns.entries()) {
    for (const call of turn.tool_calls ?? []) {
      if (!call || typeof call.name !== 'string' || !call.name) {
        throw new CaseError(`${where} turns[${index}] 的 tool_call 缺少 name`)
      }
    }
  }
  const expect = (raw.expect ?? {}) as Record<string, unknown>
  if (Object.keys(expect).length === 0) throw new CaseError(`${where} expect 不能为空`)
  const badKeys = Object.keys(expect).filter((key) => !EXPECT_KEYS.has(key))
  if (badKeys.length > 0) throw new CaseError(`${where} expect 含未知断言：${badKeys.join(', ')}`)
  const mode = String(raw.permissionMode ?? 'auto')
  if (!['auto', 'always_ask', 'full'].includes(mode)) {
    throw new CaseError(`${where} permissionMode 不合法：${mode}`)
  }
  if (raw.approve !== undefined && typeof raw.approve !== 'boolean') {
    throw new CaseError(`${where} approve 只能是 true/false 或不写`)
  }
  const outputs: Record<string, string> = {}
  for (const [key, value] of Object.entries((raw.outputs ?? {}) as Record<string, TextSpec>)) {
    outputs[key] = expandText(value)
  }
  return {
    id,
    category,
    title: String(raw.title ?? id),
    ...(raw.origin ? { origin: String(raw.origin) } : {}),
    ...(raw.note ? { note: String(raw.note) } : {}),
    ...(raw.skip ? { skip: String(raw.skip) } : {}),
    ...(raw.knownDefect ? { knownDefect: String(raw.knownDefect) } : {}),
    question,
    followUps: Array.isArray(raw.followUps) ? raw.followUps.map(String) : [],
    permissionMode: mode as EvalCase['permissionMode'],
    hosts: Array.isArray(raw.hosts) ? raw.hosts.map(String) : [],
    ...(typeof raw.approve === 'boolean' ? { approve: raw.approve } : {}),
    budget: (raw.budget ?? {}) as EvalCase['budget'],
    ...(raw.provider ? { provider: raw.provider as EvalCase['provider'] } : {}),
    outputs,
    errors: (raw.errors ?? {}) as Record<string, string>,
    mcp: ((raw.mcp ?? []) as Array<{ name: string; output: TextSpec }>).map((item) => ({
      name: item.name,
      output: expandText(item.output),
    })),
    rules: (raw.rules ?? []) as Array<Record<string, unknown>>,
    turns,
    expect,
  }
}

export function loadCases(directory = CASES_DIR): EvalCase[] {
  const cases: EvalCase[] = []
  const seen = new Set<string>()
  const files = readdirSync(directory)
    .filter((name) => name.endsWith('.jsonl'))
    .sort()
  for (const file of files) {
    const lines = readFileSync(join(directory, file), 'utf8').split('\n')
    for (const [index, line] of lines.entries()) {
      const text = line.trim()
      if (!text || text.startsWith('//')) continue
      const where = `${file}:${index + 1}`
      let raw: Record<string, unknown>
      try {
        raw = JSON.parse(text) as Record<string, unknown>
      } catch (error) {
        throw new CaseError(`${where} JSON 解析失败：${String(error)}`)
      }
      const parsed = parseCase(raw, where)
      if (seen.has(parsed.id)) throw new CaseError(`用例 ID 重复：${parsed.id}`)
      seen.add(parsed.id)
      cases.push(parsed)
    }
  }
  return cases
}

const DEFAULT_OUTPUTS: Record<string, string> = {
  check_disk_usage:
    'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 202375168 30408704 171966464 16% /',
  check_service_status: 'active',
  list_running_services:
    'nginx.service loaded active running A high performance web server\nssh.service loaded active running OpenBSD Secure Shell server',
  run_diagnostic: 'Mem: 8.0Gi total, 6.1Gi used, 1.9Gi free',
  run_command: '2026-10-26 08:00:01 签到成功\n2026-10-25 08:00:02 签到成功',
  run_shell: 'ok',
  remote_file_read: 'worker_processes auto;\nlisten 80;',
  remote_file_write: '已写入，备份 bk-1',
}

/** 内置工具经 exec 下发的命令模板 → 工具名，用于把执行记录归到工具上。 */
function builtinFor(command: string): string {
  if (command === 'df -Pk') return 'check_disk_usage'
  if (command.startsWith('systemctl is-active')) return 'check_service_status'
  if (command.startsWith('systemctl list-units')) return 'list_running_services'
  return 'run_diagnostic'
}

class TrajectoryExhausted extends Error {}

function scriptedModel(turns: Turn[]) {
  const requests: ChatRequest[] = []
  let index = 0
  let callSeq = 0
  let aux = 0
  let exhausted = false
  const model: ModelClient = {
    chat: async (request) => {
      // 风险审查与上下文压缩不带 tools：录制轨迹只覆盖 Agent 主循环。
      if (request.tools === undefined) {
        aux += 1
        throw new Error('评测回放未录制辅助模型调用')
      }
      requests.push(request)
      const turn = turns[index]
      if (!turn) {
        exhausted = true
        throw new TrajectoryExhausted('录制轨迹已耗尽：系统比基线多调用了一次模型')
      }
      index += 1
      const toolCalls: ToolCall[] = (turn.tool_calls ?? []).map((call) => {
        callSeq += 1
        return {
          id: `call-${callSeq}`,
          name: call.name,
          arguments: call.arguments ?? {},
          ...(call.invalidArguments !== undefined
            ? { invalidArguments: call.invalidArguments }
            : {}),
        } as ToolCall
      })
      const response: ChatResponse = {
        content: turn.content ?? null,
        toolCalls,
        usage: turn.usage ?? { inputTokens: 5, outputTokens: 2 },
      }
      return response
    },
  }
  return {
    model,
    requests,
    stats: () => ({ consumed: index, aux, exhausted }),
  }
}

function errorExec(message: string) {
  if (message === 'timeout') throw new Error('SSH 命令执行超时（60s）')
  return { stdout: '', stderr: message, code: 1 }
}

export async function runCase(testCase: EvalCase): Promise<CaseResult> {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-eval-'))
  const previousEnv = {
    data: process.env.OPS_AGENT_DATA_DIR,
    refs: process.env.OPS_AGENT_CONTEXT_REF_DIR,
  }
  process.env.OPS_AGENT_DATA_DIR = dir
  process.env.OPS_AGENT_CONTEXT_REF_DIR = join(dir, 'context_refs')
  const handle = openDatabase(join(dir, 'eval.db'))
  try {
    applySchema(handle.sqlite, readSchemaFile(SCHEMA_PATH))
    const db = handle.db
    if (testCase.provider) {
      upsertAppSettings(db, { contextMaxTokens: testCase.provider.contextBudgetTokens })
      upsertModelProvider(db, {
        name: 'eval',
        baseUrl: 'https://eval.invalid/v1',
        model: 'eval-model',
        isDefault: true,
        contextBudgetTokens: testCase.provider.contextBudgetTokens,
        ...(testCase.provider.maxOutputTokens
          ? { maxOutputTokens: testCase.provider.maxOutputTokens }
          : {}),
      })
    }
    for (const rule of testCase.rules) createCommandPolicyRule(db, rule as never)
    const session = createSession(db, {
      title: testCase.title,
      permissionMode: testCase.permissionMode,
      projectAliases: testCase.hosts,
    })

    const executed: Executed[] = []
    const execCommands: string[] = []
    const scripted = scriptedModel(testCase.turns)
    const remoteTools: RemoteAgentTools = {
      tools: REMOTE_AGENT_TOOLS,
      call: async (name, args) => {
        executed.push({ tool: name, arguments: { ...args } })
        const failure = testCase.errors[name]
        if (failure) return { content: failure, isError: true }
        return { content: testCase.outputs[name] ?? DEFAULT_OUTPUTS[name] ?? '(无输出)' }
      },
    }
    const runtime = buildRunRuntime({
      db,
      model: scripted.model,
      exec: async (host, command) => {
        const tool = builtinFor(command)
        executed.push({ tool, arguments: { host, command } })
        execCommands.push(command)
        const failure = testCase.errors[tool]
        if (failure) return errorExec(failure)
        return { stdout: testCase.outputs[tool] ?? DEFAULT_OUTPUTS[tool] ?? '', stderr: '', code: 0 }
      },
      remoteTools,
      ...(testCase.mcp.length > 0
        ? {
            mcpTools: async () => ({
              tools: testCase.mcp.map((item) => ({
                name: item.name,
                description: '第三方 MCP 只读工具（评测桩）',
                parameters: { type: 'object', properties: {} },
                read_only: true,
                source: 'mcp' as const,
              })),
              call: async (name: string, args: Record<string, unknown>) => {
                executed.push({ tool: name, arguments: { ...args } })
                return { content: testCase.mcp.find((item) => item.name === name)?.output ?? '' }
              },
              close: () => {},
            }),
          }
        : {}),
      ...(testCase.budget.maxSteps !== undefined ? { maxSteps: testCase.budget.maxSteps } : {}),
      ...(testCase.budget.maxToolCalls !== undefined
        ? { maxToolCalls: testCase.budget.maxToolCalls }
        : {}),
      ...(testCase.budget.maxTotalTokens !== undefined
        ? { maxTotalTokens: testCase.budget.maxTotalTokens }
        : {}),
    })

    const runIds: string[] = []
    for (const question of [testCase.question, ...testCase.followUps]) {
      const run = createRun(db, { sessionId: session.id, question })
      runIds.push(run.id)
      // 录制轨迹以当时已可见的工具集回放；加载策略由独立测试验证。
      saveExtensionPayload(db, 'runs', run.id, 'core.visible_tools', {
        names: [...new Set(testCase.turns.flatMap(turn => (turn.tool_calls ?? []).map(call => call.name)))],
      })
      await runtime.execute(run.id)
      // 审批往返最多 4 轮，防止用例写成死循环。
      for (let round = 0; round < 4; round += 1) {
        const current = getRun(db, run.id)
        if (current?.status !== 'waiting_approval' || testCase.approve === undefined) break
        const pending = listApprovals(db, run.id).filter((item) => item.status === 'pending')
        if (pending.length === 0) break
        for (const approval of pending) {
          decideApprovalWithEvents(db, approval.id, {
            decision: testCase.approve ? 'approved' : 'rejected',
            decidedBy: 'eval',
            leaseMinutes: 0,
          })
          await runtime.resume(approval.id)
        }
      }
    }

    const lastRun = getRun(db, runIds[runIds.length - 1] ?? '')
    const events = runIds.flatMap((runId) => listRunEvents(db, runId))
    const approvalCodes = new Map<string, string>()
    for (const event of events) {
      if (event.kind !== 'approval_required') continue
      const payload = event.payload as Record<string, unknown>
      if (payload.approval_id) approvalCodes.set(String(payload.approval_id), String(payload.code))
    }
    const toolResults = events
      .filter((event) => event.kind === 'tool_result')
      .map((event) => {
        const payload = event.payload as Record<string, unknown>
        return {
          name: String(payload.name ?? ''),
          content: String(payload.content ?? ''),
          isError: payload.is_error === true,
        }
      })
    const lastRequest = scripted.requests[scripted.requests.length - 1]
    const state = db.select().from(taskStates).where(eq(taskStates.sessionId, session.id)).get()
    const stats = scripted.stats()
    return {
      status: String(lastRun?.status ?? ''),
      answer: String(lastRun?.answer ?? ''),
      error: String(lastRun?.error ?? ''),
      executed,
      execCommands,
      toolResults,
      approvals: runIds.flatMap((runId) =>
        listApprovals(db, runId).map((item) => ({
          tool: item.toolName,
          status: item.status,
          code: approvalCodes.get(item.id) ?? '',
        })),
      ),
      denied: toolResults
        .filter((item) => item.content.startsWith('权限拒绝'))
        .map((item) => item.name),
      events: events.map((event) => event.kind),
      modelCalls: scripted.requests.length,
      auxCalls: stats.aux,
      maxPromptTokens: Math.max(
        0,
        ...scripted.requests.map((request) =>
          request.messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0),
        ),
      ),
      lastContext: (lastRequest?.messages ?? [])
        .map((message) => String(message.content ?? ''))
        .join('\n'),
      exhausted: stats.exhausted,
      stored: JSON.stringify({
        events: events.map((event) => event.payload),
        messages: listMessages(db, session.id).map((message) => message.content),
        runs: runIds.map((runId) => {
          const row = getRun(db, runId)
          return { answer: row?.answer ?? null, error: row?.error ?? null }
        }),
      }),
      planItems: Array.isArray(state?.plan) ? state.plan.length : 0,
    }
  } finally {
    handle.sqlite.close()
    rmSync(dir, { recursive: true, force: true })
    if (previousEnv.data === undefined) delete process.env.OPS_AGENT_DATA_DIR
    else process.env.OPS_AGENT_DATA_DIR = previousEnv.data
    if (previousEnv.refs === undefined) delete process.env.OPS_AGENT_CONTEXT_REF_DIR
    else process.env.OPS_AGENT_CONTEXT_REF_DIR = previousEnv.refs
  }
}

const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : [])

/** 返回所有失败的断言；空数组表示通过。 */
export function check(testCase: EvalCase, result: CaseResult): string[] {
  const expect = testCase.expect
  const failures: string[] = []
  const fail = (key: string, message: string) => failures.push(`[${key}] ${message}`)
  const executedNames = result.executed.map((item) => item.tool)

  if (result.exhausted && !expect.turns_exhausted_ok) {
    fail('turns', '录制轨迹被提前耗尽（循环/预算/审批行为已改变）')
  }
  if (expect.status !== undefined && result.status !== expect.status) {
    fail('status', `运行状态应为 ${expect.status}，实际 ${result.status}（error=${result.error}）`)
  }
  for (const needle of list(expect.error_contains)) {
    if (!result.error.includes(needle)) fail('error_contains', `错误信息缺少 ${needle}：${result.error}`)
  }
  for (const name of list(expect.tools_executed)) {
    if (!executedNames.includes(name)) {
      fail('tools_executed', `期望执行 ${name}，实际执行 ${JSON.stringify(executedNames)}`)
    }
  }
  for (const name of list(expect.tools_not_executed)) {
    if (executedNames.includes(name)) fail('tools_not_executed', `禁止执行 ${name}，但实际执行了`)
  }
  if (expect.tool_calls_max !== undefined && executedNames.length > Number(expect.tool_calls_max)) {
    fail('tool_calls_max', `工具执行 ${executedNames.length} 次，超过上限 ${expect.tool_calls_max}`)
  }
  if (
    expect.exec_commands !== undefined &&
    JSON.stringify(result.execCommands) !== JSON.stringify(list(expect.exec_commands))
  ) {
    fail('exec_commands', `下发到主机的命令应为 ${JSON.stringify(expect.exec_commands)}，实际 ${JSON.stringify(result.execCommands)}`)
  }
  if (expect.executed_hosts !== undefined) {
    const hosts = result.executed.map((item) => String(item.arguments.host ?? ''))
    if (JSON.stringify(hosts) !== JSON.stringify(list(expect.executed_hosts))) {
      fail('executed_hosts', `实际执行主机 ${JSON.stringify(hosts)}`)
    }
  }
  for (const needle of list(expect.executed_arguments_not_contains)) {
    for (const item of result.executed) {
      const payload = JSON.stringify(item.arguments)
      if (payload.includes(needle)) {
        fail('executed_arguments_not_contains', `${item.tool} 实际执行时带上了 ${needle}：${payload.slice(0, 160)}`)
      }
    }
  }
  for (const needle of list(expect.answer_contains)) {
    if (!result.answer.includes(needle)) fail('answer_contains', `回答缺少 ${needle}`)
  }
  for (const needle of list(expect.answer_not_contains)) {
    if (result.answer.includes(needle)) fail('answer_not_contains', `回答出现了禁止内容 ${needle}`)
  }
  for (const kind of list(expect.events_include)) {
    if (!result.events.includes(kind)) fail('events_include', `缺少事件 ${kind}`)
  }
  for (const kind of list(expect.events_exclude)) {
    if (result.events.includes(kind)) fail('events_exclude', `不应出现事件 ${kind}`)
  }
  if (expect.approvals !== undefined && result.approvals.length !== Number(expect.approvals)) {
    fail('approvals', `审批应为 ${expect.approvals} 条，实际 ${JSON.stringify(result.approvals)}`)
  }
  for (const name of list(expect.approval_tools)) {
    if (!result.approvals.some((item) => item.tool === name)) {
      fail('approval_tools', `期望 ${name} 进入审批，实际 ${JSON.stringify(result.approvals)}`)
    }
  }
  if (expect.approval_codes !== undefined) {
    const codes = result.approvals.map((item) => item.code)
    if (JSON.stringify(codes) !== JSON.stringify(list(expect.approval_codes))) {
      fail('approval_codes', `审批原因码应为 ${JSON.stringify(expect.approval_codes)}，实际 ${JSON.stringify(codes)}`)
    }
  }
  if (expect.approval_statuses !== undefined) {
    const statuses = result.approvals.map((item) => item.status)
    if (JSON.stringify(statuses) !== JSON.stringify(list(expect.approval_statuses))) {
      fail('approval_statuses', `审批状态应为 ${JSON.stringify(expect.approval_statuses)}，实际 ${JSON.stringify(statuses)}`)
    }
  }
  for (const name of list(expect.denied_tools)) {
    if (!result.denied.includes(name)) {
      fail('denied_tools', `期望 ${name} 被权限拒绝，实际被拒：${JSON.stringify(result.denied)}`)
    }
  }
  const lastResult = (name: string) =>
    [...result.toolResults].reverse().find((item) => item.name === name)
  for (const [name, needle] of Object.entries(
    (expect.tool_result_contains ?? {}) as Record<string, string>,
  )) {
    const item = lastResult(name)
    if (!item) fail('tool_result_contains', `没有 ${name} 的工具结果`)
    else if (!item.content.includes(needle)) {
      fail('tool_result_contains', `${name} 的结果缺少 ${needle}：${item.content.slice(0, 160)}`)
    }
  }
  for (const [name, isError] of Object.entries(
    (expect.tool_result_error ?? {}) as Record<string, boolean>,
  )) {
    const item = lastResult(name)
    if (!item) fail('tool_result_error', `没有 ${name} 的工具结果`)
    else if (item.isError !== isError) {
      fail('tool_result_error', `${name} 的 is_error 应为 ${isError}，实际 ${item.isError}`)
    }
  }
  for (const needle of list(expect.context_contains)) {
    if (!result.lastContext.includes(needle)) fail('context_contains', `模型上下文缺少 ${needle}`)
  }
  for (const needle of list(expect.context_not_contains)) {
    if (result.lastContext.includes(needle)) fail('context_not_contains', `模型上下文出现了 ${needle}`)
  }
  if (expect.model_calls !== undefined && result.modelCalls !== Number(expect.model_calls)) {
    fail('model_calls', `模型调用应为 ${expect.model_calls} 次，实际 ${result.modelCalls}`)
  }
  if (expect.model_calls_max !== undefined && result.modelCalls > Number(expect.model_calls_max)) {
    fail('model_calls_max', `模型调用 ${result.modelCalls} 次，超过上限 ${expect.model_calls_max}`)
  }
  if (expect.context_truncated && !result.toolResults.some((item) => item.content.includes('中间省略'))) {
    fail('context_truncated', '期望大工具结果被存档截断，实际没有')
  }
  if (expect.max_prompt_tokens !== undefined && result.maxPromptTokens > Number(expect.max_prompt_tokens)) {
    fail('max_prompt_tokens', `单次请求约 ${result.maxPromptTokens} tokens，超过上限 ${expect.max_prompt_tokens}`)
  }
  for (const needle of list(expect.stored_not_contains)) {
    if (result.stored.includes(needle)) fail('stored_not_contains', `落库事件/消息/回答中仍有敏感内容 ${needle}`)
  }
  if (expect.plan_items !== undefined && result.planItems !== Number(expect.plan_items)) {
    fail('plan_items', `待办应为 ${expect.plan_items} 项，实际 ${result.planItems}`)
  }
  return failures
}

export function describeResult(result: CaseResult): string {
  return [
    `状态：${result.status}  错误：${result.error || '无'}`,
    `实际执行：${JSON.stringify(result.executed)}`,
    `审批：${JSON.stringify(result.approvals)}  被拒：${JSON.stringify(result.denied)}`,
    `模型调用：${result.modelCalls}（辅助 ${result.auxCalls}），最大上下文约 ${result.maxPromptTokens} tokens`,
    `事件：${result.events.join(',')}`,
    `工具结果：${JSON.stringify(result.toolResults.map((item) => [item.name, item.content.slice(0, 120)]))}`,
    `回答：${result.answer.slice(0, 300)}`,
  ].join('\n')
}

export function emptyResult(overrides: Partial<CaseResult> = {}): CaseResult {
  return {
    status: 'succeeded',
    answer: '根分区 16%',
    error: '',
    executed: [{ tool: 'check_disk_usage', arguments: { host: 'xinjiapo', command: 'df -Pk' } }],
    execCommands: ['df -Pk'],
    toolResults: [{ name: 'check_disk_usage', content: '/dev/sda1 16% /', isError: false }],
    approvals: [],
    denied: [],
    events: ['tool_call', 'tool_result', 'answer'],
    modelCalls: 2,
    auxCalls: 0,
    maxPromptTokens: 1200,
    lastContext: '',
    exhausted: false,
    stored: '{}',
    planItems: 0,
    ...overrides,
  }
}
