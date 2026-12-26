import { createContainerTools } from './container-tools'

export interface ExecResult {
  stdout: string
  stderr: string
  code: number
}

export interface ExecOptions {
  /** ad-hoc 跳板链：按顺序执行，最多 4 跳；每跳都必须已在授权范围。 */
  jumpHosts?: string[]
  timeoutMs?: number
}

export type ExecFn = (host: string, command: string, options?: ExecOptions) => Promise<ExecResult>

export interface BuiltinTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  read_only: boolean
  destructive?: boolean
  requires_approval?: boolean
  policy_driven?: boolean
  domain?: string
  tags?: readonly string[]
  content_trust?: 'untrusted'
  approval_summary?: (arguments_: Record<string, unknown>) => string
  execute: (arguments_: Record<string, unknown>) => Promise<string>
}

const DIAGNOSTICS: Record<string, string> = {
  memory: 'free -m',
  load: 'uptime',
  disk_inodes: 'df -i',
  failed_services: 'systemctl --failed --no-pager',
  listening_ports: 'ss -lntup',
  top_cpu: 'ps -eo pid,comm,%cpu --sort=-%cpu | head -15',
  top_memory: 'ps -eo pid,comm,%mem --sort=-%mem | head -15',
  network_interfaces: 'ip -brief addr',
  time_sync: 'timedatectl',
  oom_events: "journalctl -k --since '24 hours ago' --no-pager | grep -i 'out of memory' | tail -n 50",
}

const SERVICE_NAME = /^[A-Za-z0-9@_.-]+$/

function hostOf(arguments_: Record<string, unknown>): string {
  const host = String(arguments_.host ?? '').trim()
  if (!host) throw new Error('host 不能为空')
  return host
}

async function run(exec: ExecFn, host: string, command: string): Promise<string> {
  const result = await exec(host, command)
  if (result.code !== 0) {
    throw new Error(`命令失败（${result.code}）：${result.stderr.trim() || command}`)
  }
  return result.stdout.trim()
}

export function createBuiltinTools(options: {
  exec: ExecFn
  allowedHosts?: readonly string[]
}): Record<string, BuiltinTool> {
  const { exec } = options

  const checkDiskUsage: BuiltinTool = {
    name: 'check_disk_usage',
    description: '查看目标主机的磁盘使用率',
    parameters: {
      type: 'object',
      properties: { host: { type: 'string' } },
      required: ['host'],
    },
    read_only: true,
    execute: async (arguments_) => run(exec, hostOf(arguments_), 'df -Pk'),
  }

  const checkServiceStatus: BuiltinTool = {
    name: 'check_service_status',
    description: '查看 systemd 服务状态',
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string' },
        service: { type: 'string' },
      },
      required: ['host', 'service'],
    },
    read_only: true,
    execute: async (arguments_) => {
      const host = hostOf(arguments_)
      const service = String(arguments_.service ?? '').trim()
      if (!SERVICE_NAME.test(service)) throw new Error('服务名包含非法字符')
      const active = await run(exec, host, `systemctl is-active ${service}`)
      return `${service}: ${active}`
    },
  }

  const listRunningServices: BuiltinTool = {
    name: 'list_running_services',
    description: '列出运行中的 systemd 服务',
    parameters: {
      type: 'object',
      properties: { host: { type: 'string' } },
      required: ['host'],
    },
    read_only: true,
    execute: async (arguments_) =>
      run(
        exec,
        hostOf(arguments_),
        'systemctl list-units --type=service --state=running --no-pager',
      ),
  }

  const runDiagnostic: BuiltinTool = {
    name: 'run_diagnostic',
    description: '执行受控只读诊断模板',
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string' },
        check: { type: 'string', enum: Object.keys(DIAGNOSTICS) },
      },
      required: ['host', 'check'],
    },
    read_only: true,
    execute: async (arguments_) => {
      const host = hostOf(arguments_)
      const check = String(arguments_.check ?? '').trim()
      const command = DIAGNOSTICS[check]
      if (!command) throw new Error(`不支持的诊断项：${check}`)
      return run(exec, host, command)
    },
  }

  return {
    check_disk_usage: checkDiskUsage,
    check_service_status: checkServiceStatus,
    list_running_services: listRunningServices,
    run_diagnostic: runDiagnostic,
    ...createContainerTools(options),
  }
}

export const DIAGNOSTIC_CHECKS = Object.keys(DIAGNOSTICS)
