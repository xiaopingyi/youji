import type { OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
import {
  createCustomTool,
  createMcpServer,
  deleteCustomTool,
  deleteMcpServer,
  getCustomTool,
  getMcpServer,
  listCustomTools,
  listMcpServers,
  updateCustomTool,
  updateMcpServer,
  upsertSecret,
  deleteSecret,
} from '@ops-agent/core-db'

import { encryptSecret } from '../secret-box'
import { HttpError } from '../views'

function storeHeaders(db: OpsDatabase, toolId: string, body: Body): void {
  const ref = `secret://custom_tool/${toolId}/headers`
  if (body.clear_headers) {
    deleteSecret(db, ref)
    return
  }
  const headers = body.headers
  if (!headers || typeof headers !== 'object') return
  const cleaned: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    const name = String(key).trim()
    if (!/^[A-Za-z0-9-]+$/.test(name)) throw new HttpError(422, `Header 名称不合法：${name}`)
    cleaned[name] = String(value)
  }
  upsertSecret(db, ref, encryptSecret(JSON.stringify(cleaned)))
}

type Body = Record<string, unknown>
const bodyOf = (request: any): Body => (request.body ?? {}) as Body

function required(body: Body, key: string): string {
  const value = String(body[key] ?? '').trim()
  if (!value) throw new HttpError(422, `${key} 不能为空`)
  return value
}

export function customView(row: any) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    method: row.method,
    url: row.url,
    input_schema: row.inputSchema,
    allowed_hosts: row.allowedHosts,
    domain: row.domain,
    tags: row.tags,
    read_only: row.readOnly,
    approval_mode: row.approvalMode,
    timeout_seconds: row.timeoutSeconds,
    enabled: row.enabled,
    version: row.version,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

export function mcpView(row: any) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    command: row.command,
    args: row.args,
    enabled: row.enabled,
    approval_mode: row.approvalMode,
    allowed_tools: row.allowedTools,
    trust_readonly_annotations: row.trustReadonlyAnnotations,
    timeout_seconds: row.timeoutSeconds,
    preset_id: row.presetId,
    workspace_id: row.workspaceId,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

export function registerToolingSettingsRoutes(app: FastifyInstance, db: OpsDatabase): void {
  app.get('/api/settings/custom-tools', async () => listCustomTools(db).map(customView))

  app.post('/api/settings/custom-tools', async (request: any, reply: any) => {
    const body = bodyOf(request)
    try {
      const tool = createCustomTool(db, {
        name: required(body, 'name'),
        description: body.description !== undefined ? String(body.description) : '',
        method: String(body.method ?? 'GET').toUpperCase(),
        url: String(body.url ?? ''),
        ...(body.input_schema !== undefined
          ? { inputSchema: body.input_schema as Record<string, unknown> }
          : {}),
        ...(body.allowed_hosts !== undefined
          ? { allowedHosts: body.allowed_hosts as string[] }
          : {}),
        ...(body.domain !== undefined ? { domain: body.domain as string | null } : {}),
        ...(body.tags !== undefined ? { tags: body.tags as string[] } : {}),
        ...(body.read_only !== undefined ? { readOnly: Boolean(body.read_only) } : {}),
        ...(body.approval_mode !== undefined
          ? { approvalMode: body.approval_mode as string | null }
          : {}),
        ...(body.timeout_seconds !== undefined
          ? { timeoutSeconds: Number(body.timeout_seconds) }
          : {}),
        ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
      })
      storeHeaders(db, tool.id, body)
      reply.code(201)
      return customView(tool)
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(409, error instanceof Error ? error.message : String(error))
    }
  })

  app.put('/api/settings/custom-tools/:toolId', async (request: any) => {
    const body = bodyOf(request)
    const toolId = String(request.params.toolId)
    const tool = updateCustomTool(db, toolId, {
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.description !== undefined ? { description: String(body.description) } : {}),
      ...(body.method !== undefined ? { method: String(body.method) } : {}),
      ...(body.url !== undefined ? { url: String(body.url) } : {}),
      ...(body.input_schema !== undefined
        ? { inputSchema: body.input_schema as Record<string, unknown> }
        : {}),
      ...(body.allowed_hosts !== undefined ? { allowedHosts: body.allowed_hosts as string[] } : {}),
      ...(body.tags !== undefined ? { tags: body.tags as string[] } : {}),
      ...(body.read_only !== undefined ? { readOnly: Boolean(body.read_only) } : {}),
      ...(body.approval_mode !== undefined
        ? { approvalMode: body.approval_mode as string | null }
        : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
    })
    if (!tool) throw new HttpError(404, '自定义工具不存在')
    return customView(tool)
  })

  app.delete('/api/settings/custom-tools/:toolId', async (request: any) => {
    const id = String(request.params.toolId)
    if (!deleteCustomTool(db, id)) throw new HttpError(404, '自定义工具不存在')
    deleteSecret(db, `secret://custom_tool/${id}/headers`)
    return { id, deleted: true }
  })

  app.get('/api/settings/mcp-servers', async () => listMcpServers(db).map(mcpView))

  app.post('/api/settings/mcp-servers', async (request: any, reply: any) => {
    const body = bodyOf(request)
    try {
      const server = createMcpServer(db, {
        name: required(body, 'name'),
        ...(body.description !== undefined
          ? { description: body.description as string | null }
          : {}),
        command: body.command !== undefined ? String(body.command) : '',
        ...(body.args !== undefined ? { args: body.args as string[] } : {}),
        ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
        ...(body.approval_mode !== undefined
          ? { approvalMode: body.approval_mode as string | null }
          : {}),
        ...(body.allowed_tools !== undefined
          ? { allowedTools: body.allowed_tools as string[] }
          : {}),
        ...(body.trust_readonly_annotations !== undefined
          ? { trustReadonlyAnnotations: Boolean(body.trust_readonly_annotations) }
          : {}),
        ...(body.timeout_seconds !== undefined
          ? { timeoutSeconds: Number(body.timeout_seconds) }
          : {}),
        ...(body.workspace_id !== undefined
          ? { workspaceId: body.workspace_id as string | null }
          : {}),
      })
      reply.code(201)
      return mcpView(server)
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(409, error instanceof Error ? error.message : String(error))
    }
  })

  app.put('/api/settings/mcp-servers/:serverId', async (request: any) => {
    const body = bodyOf(request)
    const server = updateMcpServer(db, String(request.params.serverId), {
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.description !== undefined ? { description: body.description as string | null } : {}),
      ...(body.command !== undefined ? { command: String(body.command) } : {}),
      ...(body.args !== undefined ? { args: body.args as string[] } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
      ...(body.approval_mode !== undefined
        ? { approvalMode: body.approval_mode as string | null }
        : {}),
      ...(body.allowed_tools !== undefined ? { allowedTools: body.allowed_tools as string[] } : {}),
      ...(body.timeout_seconds !== undefined
        ? { timeoutSeconds: Number(body.timeout_seconds) }
        : {}),
    })
    if (!server) throw new HttpError(404, 'MCP 服务不存在')
    return mcpView(server)
  })

  app.delete('/api/settings/mcp-servers/:serverId', async (request: any) => {
    const id = String(request.params.serverId)
    if (!deleteMcpServer(db, id)) throw new HttpError(404, 'MCP 服务不存在')
    return { id, deleted: true }
  })
}
