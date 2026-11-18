import type { OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
import { createDataSource, deleteDataSource, updateDataSource } from '@ops-agent/core-db'

// core-app 包入口本轮只读，服务按源码路径引入。
import { createOpsDataSourcesService, dataSourceView } from '../../../core-app/src/services/ops-data-sources'
import { HttpError } from '../views'

type Body = Record<string, unknown>
const bodyOf = (request: any): Body => (request.body ?? {}) as Body

function required(body: Body, key: string): string {
  const value = String(body[key] ?? '').trim()
  if (!value) throw new HttpError(422, `${key} 不能为空`)
  return value
}

export function registerDataSourcesRoutes(app: FastifyInstance, db: OpsDatabase): void {
  const dataSourcesService = createOpsDataSourcesService(db)

  app.get('/api/ops/data-sources', async (request: any) => {
    const workspaceId =
      typeof request.query?.workspace_id === 'string' ? request.query.workspace_id : undefined
    return dataSourcesService.list(workspaceId).map(dataSourceView)
  })

  app.post('/api/ops/data-sources', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const source = createDataSource(db, {
      name: required(body, 'name'),
      workspaceId: required(body, 'workspace_id'),
      ...(body.kind !== undefined ? { kind: body.kind as string | null } : {}),
      ...(body.endpoint !== undefined ? { endpoint: body.endpoint as string | null } : {}),
      ...(body.port !== undefined ? { port: body.port as number | null } : {}),
      ...(body.database !== undefined ? { database: body.database as string | null } : {}),
      ...(body.username !== undefined ? { username: body.username as string | null } : {}),
      ...(body.password_ciphertext !== undefined
        ? { passwordCiphertext: body.password_ciphertext as string | null }
        : {}),
      ...(body.options !== undefined ? { options: body.options as Record<string, unknown> } : {}),
      ...(body.server_id !== undefined ? { serverId: body.server_id as string | null } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
      ...(body.read_only !== undefined ? { readOnly: Boolean(body.read_only) } : {}),
    })
    reply.code(201)
    return dataSourceView(source)
  })

  app.get('/api/ops/data-sources/:sourceId', async (request: any) => {
    const source = dataSourcesService.get(String(request.params.sourceId))
    if (!source) throw new HttpError(404, '数据源不存在')
    return dataSourceView(source)
  })

  app.patch('/api/ops/data-sources/:sourceId', async (request: any) => {
    const body = bodyOf(request)
    const source = updateDataSource(db, String(request.params.sourceId), {
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.kind !== undefined ? { kind: body.kind as string | null } : {}),
      ...(body.endpoint !== undefined ? { endpoint: body.endpoint as string | null } : {}),
      ...(body.port !== undefined ? { port: body.port as number | null } : {}),
      ...(body.database !== undefined ? { database: body.database as string | null } : {}),
      ...(body.username !== undefined ? { username: body.username as string | null } : {}),
      ...(body.password_ciphertext !== undefined
        ? { passwordCiphertext: body.password_ciphertext as string | null }
        : {}),
      ...(body.options !== undefined ? { options: body.options as Record<string, unknown> } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
      ...(body.read_only !== undefined ? { readOnly: Boolean(body.read_only) } : {}),
    })
    if (!source) throw new HttpError(404, '数据源不存在')
    return dataSourceView(source)
  })

  app.delete('/api/ops/data-sources/:sourceId', async (request: any) => {
    const id = String(request.params.sourceId)
    if (!deleteDataSource(db, id)) throw new HttpError(404, '数据源不存在')
    return { id, deleted: true }
  })

  app.get('/api/ops/data-sources/:sourceId/executions', async (request: any) => {
    const id = String(request.params.sourceId)
    if (!dataSourcesService.get(id)) throw new HttpError(404, '数据源不存在')
    return dataSourcesService.executions(id)
  })
}
