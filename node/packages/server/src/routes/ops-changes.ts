import type { OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
import {
  addChangeStep,
  createChange,
  deleteChange,
  getChange,
  listChangeSteps,
  transitionChange,
  updateChange,
} from '@ops-agent/core-db'

// core-app 包入口本轮只读，服务按源码路径引入。
import {
  createOpsChangesService,
  executeChangePlan,
  executeChangeRollbackPlan,
  type RemoteToolExecutor,
} from '@ops-agent/core-app'
import { httpStatusForRpc, RpcError } from '@ops-agent/rpc'
import { HttpError } from '../views'

type Body = Record<string, unknown>
const bodyOf = (request: any): Body => (request.body ?? {}) as Body

function required(body: Body, key: string): string {
  const value = String(body[key] ?? '').trim()
  if (!value) throw new HttpError(422, `${key} 不能为空`)
  return value
}

function mapSteps(raw: unknown) {
  if (!Array.isArray(raw)) return []
  return raw.map((step: any) => ({
    ...(step.kind !== undefined ? { kind: String(step.kind) } : {}),
    toolName: String(step.tool_name ?? step.toolName ?? ''),
    summary: String(step.summary ?? ''),
    ...(step.arguments !== undefined
      ? { arguments: step.arguments as Record<string, unknown> }
      : {}),
    ...(step.host !== undefined ? { host: step.host as string | null } : {}),
    ...(step.read_only !== undefined ? { readOnly: Boolean(step.read_only) } : {}),
  }))
}

function doTransition(db: OpsDatabase, id: string, from: string[], to: string) {
  try {
    return transitionChange(db, id, from, to)
  } catch (error) {
    throw new HttpError(409, error instanceof Error ? error.message : String(error))
  }
}

export function changeView(db: OpsDatabase, row: any) {
  return { ...row, steps: listChangeSteps(db, row.id) }
}

export function registerOpsChangesRoutes(
  app: FastifyInstance,
  db: OpsDatabase,
  remoteExecutor?: RemoteToolExecutor,
): void {
  const changesService = createOpsChangesService(db)

  app.get('/api/ops/changes', async (request: any) => {
    const workspaceId =
      typeof request.query?.workspace_id === 'string' ? request.query.workspace_id : undefined
    const status = typeof request.query?.status === 'string' ? request.query.status : undefined
    return changesService
      .list({
        ...(workspaceId ? { workspaceId } : {}),
        ...(status ? { status } : {}),
      })
      .map((row) => changeView(db, row))
  })

  app.post('/api/ops/changes', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const change = createChange(db, {
      workspaceId: required(body, 'workspace_id'),
      title: required(body, 'title'),
      ...(body.summary !== undefined ? { summary: body.summary as string | null } : {}),
      ...(body.source !== undefined ? { source: body.source as string | null } : {}),
      ...(body.risk_level !== undefined ? { riskLevel: String(body.risk_level) } : {}),
      ...(body.impact !== undefined ? { impact: body.impact as string | null } : {}),
      ...(body.created_by !== undefined ? { createdBy: body.created_by as string | null } : {}),
      ...(Array.isArray(body.steps) ? { steps: mapSteps(body.steps) } : {}),
    })
    reply.code(201)
    return changeView(db, change)
  })

  app.post('/api/ops/changes/batch', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const items = Array.isArray(body.items) ? body.items : []
    if (items.length === 0) throw new HttpError(422, 'items 不能为空')
    const created = items.map((item: any) =>
      createChange(db, {
        workspaceId: required(item, 'workspace_id'),
        title: required(item, 'title'),
        source: item.source ?? 'batch',
        steps: mapSteps(item.steps),
      }),
    )
    reply.code(201)
    return created.map((row) => changeView(db, row))
  })

  app.get('/api/ops/changes/:changeId', async (request: any) => {
    const change = changesService.get(String(request.params.changeId))
    if (!change) throw new HttpError(404, '变更不存在')
    return changeView(db, change)
  })

  app.patch('/api/ops/changes/:changeId', async (request: any) => {
    const body = bodyOf(request)
    const change = updateChange(db, String(request.params.changeId), {
      ...(body.title !== undefined ? { title: String(body.title) } : {}),
      ...(body.summary !== undefined ? { summary: body.summary as string | null } : {}),
      ...(body.impact !== undefined ? { impact: body.impact as string | null } : {}),
      ...(body.risk_level !== undefined ? { riskLevel: String(body.risk_level) } : {}),
    })
    if (!change) throw new HttpError(404, '变更不存在')
    return changeView(db, change)
  })

  app.delete('/api/ops/changes/:changeId', async (request: any) => {
    const id = String(request.params.changeId)
    if (!deleteChange(db, id)) throw new HttpError(404, '变更不存在')
    return { id, deleted: true }
  })

  app.post('/api/ops/changes/:changeId/steps', async (request: any, reply: any) => {
    const changeId = String(request.params.changeId)
    if (!getChange(db, changeId)) throw new HttpError(404, '变更不存在')
    const body = bodyOf(request)
    const step = addChangeStep(db, changeId, {
      toolName: required(body, 'tool_name'),
      summary: required(body, 'summary'),
      ...(body.kind !== undefined ? { kind: body.kind as string } : {}),
      ...(body.arguments !== undefined
        ? { arguments: body.arguments as Record<string, unknown> }
        : {}),
      ...(body.host !== undefined ? { host: body.host as string | null } : {}),
      ...(body.read_only !== undefined ? { readOnly: Boolean(body.read_only) } : {}),
    })
    reply.code(201)
    return step
  })

  app.post('/api/ops/changes/:changeId/submit', async (request: any) => {
    const change = doTransition(db, String(request.params.changeId), ['draft'], 'submitted')
    if (!change) throw new HttpError(404, '变更不存在')
    return changeView(db, change)
  })

  app.post('/api/ops/changes/:changeId/cancel', async (request: any) => {
    const change = doTransition(
      db,
      String(request.params.changeId),
      ['draft', 'submitted', 'approved', 'executing', 'executing_unknown'],
      'cancelled',
    )
    if (!change) throw new HttpError(404, '变更不存在')
    return changeView(db, change)
  })

  app.post('/api/ops/changes/:changeId/execute', async (request: any) => {
    try {
      const change = await executeChangePlan(db, remoteExecutor, String(request.params.changeId), {
        allowEmptyTransition: true,
      })
      return changeView(db, change)
    } catch (error) {
      if (error instanceof RpcError) {
        throw new HttpError(httpStatusForRpc(error.code), error.message)
      }
      throw new HttpError(409, error instanceof Error ? error.message : String(error))
    }
  })

  app.post('/api/ops/changes/:changeId/rollback', async (request: any) => {
    const change = doTransition(
      db,
      String(request.params.changeId),
      ['executed', 'succeeded', 'failed', 'rollback_required', 'executing_unknown'],
      'rolling_back',
    )
    if (!change) throw new HttpError(404, '变更不存在')
    return changeView(db, change)
  })

  app.post('/api/ops/changes/:changeId/rollback/execute', async (request: any) => {
    try {
      const change = await executeChangeRollbackPlan(
        db,
        remoteExecutor,
        String(request.params.changeId),
        { allowEmptyTransition: true },
      )
      return changeView(db, change)
    } catch (error) {
      if (error instanceof RpcError) {
        throw new HttpError(httpStatusForRpc(error.code), error.message)
      }
      throw new HttpError(409, error instanceof Error ? error.message : String(error))
    }
  })
}
