import type { OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
import {
  createAgent,
  deleteAgent,
  getAgent,
  listAgentVersions,
  listAgents,
  publishAgent,
  updateAgent,
} from '@ops-agent/core-db'
import { agentVersionView, agentView, createMiscReadService } from '@ops-agent/core-app'

import { HttpError, iso } from '../views'

type Body = Record<string, unknown>
const bodyOf = (request: any): Body => (request.body ?? {}) as Body

function required(body: Body, key: string): string {
  const value = String(body[key] ?? '').trim()
  if (!value) throw new HttpError(422, `${key} 不能为空`)
  return value
}

export function registerAgentsRoutes(app: FastifyInstance, db: OpsDatabase): void {
  app.get('/api/agents', async () => listAgents(db).map(agentView))

  app.post('/api/agents', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const agent = createAgent(db, {
      name: required(body, 'name'),
      ...(body.description !== undefined ? { description: body.description as string | null } : {}),
      ...(body.draft_config !== undefined
        ? { draftConfig: body.draft_config as Record<string, unknown> }
        : {}),
    })
    reply.code(201)
    return agentView(agent)
  })

  app.put('/api/agents/:agentId', async (request: any) => {
    const body = bodyOf(request)
    const agent = updateAgent(db, String(request.params.agentId), {
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.description !== undefined ? { description: body.description as string | null } : {}),
      ...(body.draft_config !== undefined
        ? { draftConfig: body.draft_config as Record<string, unknown> }
        : {}),
    })
    if (!agent) throw new HttpError(404, '智能体不存在')
    return agentView(agent)
  })

  app.delete('/api/agents/:agentId', async (request: any) => {
    const id = String(request.params.agentId)
    if (!deleteAgent(db, id)) throw new HttpError(404, '智能体不存在')
    return { id, deleted: true }
  })

  app.post('/api/agents/:agentId/publish', async (request: any, reply: any) => {
    const version = publishAgent(db, String(request.params.agentId))
    if (!version) throw new HttpError(404, '智能体不存在')
    reply.code(201)
    return agentVersionView(version)
  })

  app.get('/api/agents/:agentId/versions', async (request: any) => {
    const id = String(request.params.agentId)
    if (!getAgent(db, id)) throw new HttpError(404, '智能体不存在')
    return listAgentVersions(db, id).map(agentVersionView)
  })

  app.get('/api/evaluations', async () => createMiscReadService(db).evaluations.list())

  app.get('/api/evaluations/:evalRunId', async (request: any) => {
    const id = String(request.params.evalRunId)
    const run = createMiscReadService(db).evaluations.get(id)
    return { ...run, created_at: iso((run as any).createdAt) }
  })

  app.get('/api/extensions', async () => createMiscReadService(db).extensions.list())
}
