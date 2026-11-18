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

function hostOf(arguments_: Record<string, unknown>): string {
  const host = String(arguments_.host ?? '').trim()
  if (!host) throw new Error('host 不能为空')
  return host
}

function commandOf(arguments_: Record<string, unknown>): string {
  return String(arguments_.command ?? '').trim()
}

async function executeCommand(exec: ExecFn, host: string, command: string): Promise<string> {
  const result = await exec(host, command)
  if (result.code !== 0) {
    throw new Error(`命令失败（${result.code}）：${result.stderr.trim() || command}`)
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
    description: '在目标主机执行受控命令，由命令策略判定是否放行、需要审批或拒绝',
    parameters: {
      type: 'object',
      properties: {
        host: HOST_PARAMETER,
        command: {
          type: 'string',
          description: '单条命令，由命令策略判定，命中敏感路径或规则时转人工审批',
        },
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
      return executeCommand(exec, host, command)
    },
  }

  const runShell: CommandTool = {
    name: SHELL_TOOL,
    description: '完全访问模式下的通用 Shell，支持管道与重定向，仍受命令策略约束',
    parameters: {
      type: 'object',
      properties: {
        host: HOST_PARAMETER,
        command: {
          type: 'string',
          description: '任意 Shell 命令；灾难性命令直接拒绝，命中用户规则时拒绝或转人工审批',
        },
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
      return executeCommand(exec, host, command)
    },
  }

  return { run_command: runCommand, run_shell: runShell }
}
