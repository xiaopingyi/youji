import { spawnSync } from 'node:child_process'

import {
  createMcpServer,
  getMcpServer,
  getSecret,
  listMcpServers,
  upsertSecret,
  type McpServerRow,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { createMcpClient, createStdioTransport, type McpToolInfo } from '@ops-agent/core-tools'
import { RpcError } from '@ops-agent/rpc'

/**
 * MCP 发现与预设安装（RPC Goal 收尾）。
 *
 * 预设目录由 Python 侧导出到 contracts/mcp-presets.json；敏感 env 值以
 * `secret://mcp/<serverId>/env` 加密存一条 JSON，不落明文。
 */

interface PresetField {
  key: string
  label: string
  target: 'env' | 'args'
  kind?: string
  required?: boolean
}

interface McpPreset {
  id: string
  title: string
  name: string
  command: string
  args: string[]
  fields: PresetField[]
  approval_mode: string
  allowed_tools: string[]
  trust_readonly_annotations: boolean
  timeout_seconds: number
}

import presetsJson from '../../../../../contracts/mcp-presets.json'

const PRESETS = presetsJson as unknown as McpPreset[]

export interface McpConnectivityDeps {
  encrypt(value: string): string
  decrypt(value: string): string
}

function presetRuntime(command: string): { available: boolean; hint: string } {
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', [command], {
    encoding: 'utf8',
    timeout: 4000,
  })
  if (probe.status === 0) return { available: true, hint: '' }
  return {
    available: false,
    hint: `未找到命令 ${command}，请先安装并确保在 PATH 中可用`,
  }
}

function readEnv(
  db: OpsDatabase,
  deps: McpConnectivityDeps,
  serverId: string,
): Record<string, string> {
  const row = getSecret(db, `secret://mcp/${serverId}/env`)
  if (!row) return {}
  try {
    const parsed = JSON.parse(deps.decrypt(row.ciphertext)) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {}
  } catch {
    return {}
  }
}

function toolDict(record: McpServerRow, info: McpToolInfo) {
  const allowed = Array.isArray(record.allowedTools) ? (record.allowedTools as string[]) : []
  const readOnly = Boolean(info.readOnlyHint)
  return {
    name: info.name,
    description: info.description,
    input_schema: info.inputSchema,
    annotations: { readOnlyHint: readOnly },
    read_only: readOnly,
    destructive: !readOnly,
    requires_approval:
      record.approvalMode === 'always' || (!readOnly && record.approvalMode !== 'never'),
    allowed: allowed.length === 0 || allowed.includes(info.name),
  }
}

export function createMcpConnectivityService(db: OpsDatabase, deps: McpConnectivityDeps) {
  return {
    'settings.mcp-servers': {
      async discover(payload: Record<string, unknown> | undefined) {
        const serverId = String(payload?.server_id ?? '').trim()
        if (!serverId) throw new RpcError('invalid_argument', 'server_id 不能为空')
        const record = getMcpServer(db, serverId)
        if (!record) throw new RpcError('not_found', 'MCP 服务不存在')
        if (!record.command) throw new RpcError('invalid_argument', 'MCP 服务缺少启动命令')
        const transport = createStdioTransport({
          command: record.command,
          args: Array.isArray(record.args) ? (record.args as string[]) : [],
          env: readEnv(db, deps, serverId),
        })
        const client = createMcpClient({
          serverName: record.name,
          transport,
          timeoutMs: Number(record.timeoutSeconds ?? 30) * 1000,
        })
        try {
          await client.initialize()
          const tools = await client.listTools()
          return tools.map((info) => toolDict(record, info))
        } catch (error) {
          throw new RpcError(
            'unavailable',
            `MCP 发现失败：${error instanceof Error ? error.message : String(error)}`,
          )
        } finally {
          client.close()
          transport.close()
        }
      },
    },
    'settings.mcp-presets': {
      list() {
        const installed = new Map<string, string[]>()
        for (const server of listMcpServers(db)) {
          if (!server.presetId) continue
          const ids = installed.get(server.presetId) ?? []
          ids.push(server.id)
          installed.set(server.presetId, ids)
        }
        return PRESETS.map((preset) => {
          const runtime = presetRuntime(preset.command)
          return {
            ...preset,
            runtime_available: runtime.available,
            runtime_hint: runtime.hint,
            installed_server_ids: installed.get(preset.id) ?? [],
          }
        })
      },
      install(payload: Record<string, unknown> | undefined) {
        const presetId = String(payload?.preset_id ?? '').trim()
        const preset = PRESETS.find((item) => item.id === presetId)
        if (!preset) throw new RpcError('not_found', `未知的 MCP 预设：${presetId}`)
        const runtime = presetRuntime(preset.command)
        if (!runtime.available) throw new RpcError('unavailable', runtime.hint)
        const values =
          payload?.values && typeof payload.values === 'object'
            ? (payload.values as Record<string, unknown>)
            : {}
        const env: Record<string, string> = {}
        let args = [...preset.args]
        for (const field of preset.fields) {
          const value = String(values[field.key] ?? '').trim()
          if (!value) {
            if (field.required !== false) {
              throw new RpcError('invalid_argument', `请填写${field.label}`)
            }
            continue
          }
          if (/[\r\n]/.test(value)) {
            throw new RpcError('invalid_argument', `${field.label}不能包含换行`)
          }
          if (field.kind === 'directory' && !value.startsWith('/')) {
            throw new RpcError('invalid_argument', `${field.label}必须是绝对路径`)
          }
          if (field.target === 'env') env[field.key] = value
          else args = args.map((item) => item.replace(`{${field.key}}`, value))
        }
        const name = String(payload?.name ?? '').trim() || preset.name
        if (listMcpServers(db).some((server) => server.name === name)) {
          throw new RpcError('conflict', `同名 MCP 服务已存在：${name}`)
        }
        const row = createMcpServer(db, {
          name,
          description: preset.title,
          command: preset.command,
          args,
          enabled: true,
          approvalMode: preset.approval_mode,
          allowedTools: preset.allowed_tools,
          trustReadonlyAnnotations: preset.trust_readonly_annotations,
          timeoutSeconds: preset.timeout_seconds,
          presetId: preset.id,
        })
        if (Object.keys(env).length > 0) {
          upsertSecret(db, `secret://mcp/${row.id}/env`, deps.encrypt(JSON.stringify(env)))
        }
        return row
      },
    },
  }
}
