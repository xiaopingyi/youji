/**
 * 命令类工具：run_command / run_shell。
 *
 * 与 Python 的 ops_agent.tools 对齐：工具只做「命令策略判定 + 执行」。
 * deny 直接抛错；ask 抛错交给上层 Gate/executor 走审批，本层不落库、
 * 不等待确认。输出裁剪与超时由 exec 负责，这里原样返回 stdout。
 */

import { decideCommandPolicy, type PolicySnapshot } from '@ops-agent/core-safety'

import type { ExecFn } from './builtins'

export interface CommandTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  read_only: false
  destructive: boolean
  requires_approval: true
  policy_driven: true
  required_mode: string | null
  execute: (arguments_: Record<string, unknown>) => Promise<string>
}

export interface CommandTools {
  run_command: CommandTool
  run_shell: CommandTool
}

export interface CreateCommandToolsOptions {
  exec: ExecFn
  snapshot?: PolicySnapshot | null
  permissionMode?: string
}

const SHELL_TOOL = 'run_shell'
const COMMAND_TOOL = 'run_command'
const SHELL_REQUIRED_MODE = 'full'

const HOST_PARAMETER = {
  type: 'string',
  description: '目标主机别名（必须在授权列表内）',
}

const JUMP_HOSTS_PARAMETER = {
  type: 'array',
  maxItems: 4,
  uniqueItems: true,
  items: { type: 'string', minLength: 1, maxLength: 200 },
  description: '可选 ad-hoc 跳板链，按顺序连接；每跳必须在授权范围内',
}

const TIMEOUT_PARAMETER = {
  type: 'integer',
  minimum: 1,
  maximum: 30,
  description: '命令超时秒数；默认 30',
}

function hostOf(arguments_: Record<string, unknown>): string {
  const host = String(arguments_.host ?? '').trim()
  if (!host) throw new Error('host 不能为空')
  return host
}

function commandOf(arguments_: Record<string, unknown>): string {
  return String(arguments_.command ?? '').trim()
}

function jumpHostsOf(arguments_: Record<string, unknown>): string[] | undefined {
  if (arguments_.jump_hosts === undefined) return undefined
  if (!Array.isArray(arguments_.jump_hosts) || arguments_.jump_hosts.length > 4) {
    throw new Error('jump_hosts 必须为最多 4 个字符串')
  }
  const list = arguments_.jump_hosts.map((item) =>
    typeof item === 'string' ? item.trim() : '',
  )
  if (list.some((item) => !item || item.length > 200)) {
    throw new Error('jump_hosts 每项必须为 1-200 字符')
  }
  if (new Set(list).size !== list.length) throw new Error('jump_hosts 不能重复')
  return list
}

function dialectOf(arguments_: Record<string, unknown>): 'auto' | 'bash' | 'sh' | 'powershell' {
  const dialect = String(arguments_.dialect ?? 'auto').trim()
  if (!['auto', 'bash', 'sh', 'powershell'].includes(dialect)) {
    throw new Error('dialect 必须为 auto/bash/sh/powershell')
  }
  return dialect as 'auto' | 'bash' | 'sh' | 'powershell'
}

function timeoutOf(arguments_: Record<string, unknown>): number | undefined {
  if (arguments_.timeout_seconds === undefined) return undefined
  const seconds = Number(arguments_.timeout_seconds)
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 30) {
    throw new Error('timeout_seconds 必须为 1-30 的整数')
  }
  return seconds
}

async function executeCommand(
  exec: ExecFn,
  host: string,
  command: string,
  arguments_: Record<string, unknown>,
): Promise<string> {
  const dialect = dialectOf(arguments_)
  if (dialect === 'powershell') {
    throw new Error('当前连接尚未支持 PowerShell 方言（capability_unsupported）')
  }
  const jumpHosts = jumpHostsOf(arguments_)
  const timeoutSeconds = timeoutOf(arguments_)
  const result = await exec(host, command, {
    ...(jumpHosts ? { jumpHosts } : {}),
    ...(timeoutSeconds !== undefined ? { timeoutMs: timeoutSeconds * 1000 } : {}),
  })
  if (result.code !== 0) {
    const detail =
      result.stderr.trim() ||
      (result.code === -1 ? '连接超时或命令被中断' : `命令未成功：${command}`)
    throw new Error(`命令失败（${result.code}）：${detail}`)
  }
  return result.stdout
}

export function createCommandTools(options: CreateCommandToolsOptions): CommandTools {
  const { exec } = options
  const snapshot = options.snapshot ?? null
  const permissionMode = options.permissionMode ?? 'auto'

  /** 只放行 allow；deny / ask / 其它未知结果一律抛错，绝不静默放行。 */
  function assertAllowed(tool: string, host: string, command: string): void {
    const decision = decideCommandPolicy({
      command,
      tool,
      snapshot,
      host,
      permissionMode,
    })
    if (decision.effect === 'deny') {
      throw new Error(`权限拒绝：${decision.reason}`)
    }
    if (decision.effect === 'ask') {
      throw new Error(`需要审批：${decision.code}`)
    }
    if (decision.effect !== 'allow') {
      throw new Error(`权限拒绝：未知策略结果 ${decision.effect}`)
    }
  }

  const runCommand: CommandTool = {
    name: COMMAND_TOOL,
    description:
      '在目标主机执行受控只读命令；可用 jump_hosts 指定 ad-hoc 跳板链（需已授权），由命令策略判定是否放行、需要审批或拒绝',
    parameters: {
      type: 'object',
      properties: {
        host: HOST_PARAMETER,
        command: {
          type: 'string',
          description: '单条只读命令，由命令策略判定，命中敏感路径或规则时转人工审批',
        },
        jump_hosts: JUMP_HOSTS_PARAMETER,
        dialect: {
          type: 'string',
          enum: ['auto', 'bash', 'sh', 'powershell'],
          description: '目标 Shell 方言；当前仅支持 auto/bash/sh',
        },
        timeout_seconds: TIMEOUT_PARAMETER,
        purpose: { type: 'string', maxLength: 500, description: '供审批/审计展示的一句话目的' },
      },
      required: ['host', 'command'],
    },
    read_only: false,
    destructive: false,
    requires_approval: true,
    policy_driven: true,
    required_mode: null,
    execute: async (arguments_) => {
      const host = hostOf(arguments_)
      const command = commandOf(arguments_)
      assertAllowed(COMMAND_TOOL, host, command)
      return executeCommand(exec, host, command, arguments_)
    },
  }

  const runShell: CommandTool = {
    name: SHELL_TOOL,
    description:
      '完全访问模式下的通用 Shell，支持管道与重定向；只读诊断优先 network_probe/run_command，跨主机不要用本工具手工 ssh。可用 jump_hosts 指定已授权跳板链',
    parameters: {
      type: 'object',
      properties: {
        host: HOST_PARAMETER,
        command: {
          type: 'string',
          description: '任意 Shell 命令；灾难性命令直接拒绝，命中用户规则时拒绝或转人工审批',
        },
        jump_hosts: JUMP_HOSTS_PARAMETER,
        dialect: {
          type: 'string',
          enum: ['auto', 'bash', 'sh', 'powershell'],
          description: '目标 Shell 方言；当前仅支持 auto/bash/sh',
        },
        timeout_seconds: TIMEOUT_PARAMETER,
        purpose: { type: 'string', maxLength: 500, description: '供审批/审计展示的一句话目的' },
      },
      required: ['host', 'command'],
    },
    read_only: false,
    destructive: true,
    requires_approval: true,
    policy_driven: true,
    required_mode: SHELL_REQUIRED_MODE,
    execute: async (arguments_) => {
      // 未知或空模式按非 full 处理，保守拒绝。
      if (permissionMode !== SHELL_REQUIRED_MODE) {
        throw new Error(`当前权限模式（${permissionMode}）不允许运行任意 Shell`)
      }
      const host = hostOf(arguments_)
      const command = commandOf(arguments_)
      assertAllowed(SHELL_TOOL, host, command)
      return executeCommand(exec, host, command, arguments_)
    },
  }

  return { run_command: runCommand, run_shell: runShell }
}
