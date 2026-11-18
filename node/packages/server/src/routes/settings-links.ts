import { createSettingsService } from '@ops-agent/core-app'
import type { OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
import {
  createConnectionLink,
  createInteractionProfile,
  deleteConnectionLink,
  deleteInteractionProfile,
  getConnectionLink,
  getInteractionProfile,
  updateConnectionLink,
  updateInteractionProfile,
} from '@ops-agent/core-db'

import { HttpError } from '../views'

type Body = Record<string, unknown>
const bodyOf = (request: any): Body => (request.body ?? {}) as Body

function required(body: Body, key: string): string {
  const value = String(body[key] ?? '').trim()
  if (!value) throw new HttpError(422, `${key} 不能为空`)
  return value
}

export function linkView(row: any) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    group_name: row.groupName,
    target_id: row.targetId,
    node_ids: row.nodeIds,
    resource_strategy: row.resourceStrategy,
    resource_value: row.resourceValue,
    resource_pattern: row.resourcePattern,
    expected_address: row.expectedAddress,
    account_prompt: row.accountPrompt,
    password_prompt: row.passwordPrompt,
    is_default: row.isDefault,
    enabled: row.enabled,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

export function profileView(row: any) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    steps: row.steps,
    timeout_seconds: row.timeoutSeconds,
    enabled: row.enabled,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

export function registerConnectionLinkRoutes(app: FastifyInstance, db: OpsDatabase): void {
  const settings = createSettingsService(db)

  app.get('/api/settings/connections', async () => settings.connections().map(linkView))

  app.post('/api/settings/connections', async (request: any, reply: any) => {
    const body = bodyOf(request)
    try {
      const link = createConnectionLink(db, {
        name: required(body, 'name'),
        targetId: required(body, 'target_id'),
        ...(body.description !== undefined
          ? { description: body.description as string | null }
          : {}),
        ...(body.group_name !== undefined ? { groupName: body.group_name as string | null } : {}),
        ...(body.node_ids !== undefined ? { nodeIds: body.node_ids as string[] } : {}),
        ...(body.resource_strategy !== undefined
          ? { resourceStrategy: body.resource_strategy as string | null }
          : {}),
        ...(body.resource_value !== undefined
          ? { resourceValue: body.resource_value as string | null }
          : {}),
        ...(body.resource_pattern !== undefined
          ? { resourcePattern: body.resource_pattern as string | null }
          : {}),
        ...(body.expected_address !== undefined
          ? { expectedAddress: body.expected_address as string | null }
          : {}),
        ...(body.is_default !== undefined ? { isDefault: Boolean(body.is_default) } : {}),
        ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
      })
      reply.code(201)
      return linkView(link)
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(409, error instanceof Error ? error.message : String(error))
    }
  })

  app.put('/api/settings/connections/:linkId', async (request: any) => {
    const body = bodyOf(request)
    const link = updateConnectionLink(db, String(request.params.linkId), {
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.description !== undefined ? { description: body.description as string | null } : {}),
      ...(body.group_name !== undefined ? { groupName: body.group_name as string | null } : {}),
      ...(body.target_id !== undefined ? { targetId: String(body.target_id) } : {}),
      ...(body.node_ids !== undefined ? { nodeIds: body.node_ids as string[] } : {}),
      ...(body.resource_strategy !== undefined
        ? { resourceStrategy: body.resource_strategy as string | null }
        : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
    })
    if (!link) throw new HttpError(404, '连接链路不存在')
    return linkView(link)
  })

  app.delete('/api/settings/connections/:linkId', async (request: any) => {
    const id = String(request.params.linkId)
    if (!deleteConnectionLink(db, id)) throw new HttpError(404, '连接链路不存在')
    return { id, deleted: true }
  })

  app.get('/api/settings/interaction-profiles', async () =>
    settings.interactionProfiles().map(profileView),
  )

  app.post('/api/settings/interaction-profiles', async (request: any, reply: any) => {
    const body = bodyOf(request)
    try {
      const profile = createInteractionProfile(db, {
        name: required(body, 'name'),
        ...(body.description !== undefined
          ? { description: body.description as string | null }
          : {}),
        ...(body.steps !== undefined ? { steps: String(body.steps) } : {}),
        ...(body.timeout_seconds !== undefined
          ? { timeoutSeconds: Number(body.timeout_seconds) }
          : {}),
        ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
      })
      reply.code(201)
      return profileView(profile)
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(409, error instanceof Error ? error.message : String(error))
    }
  })

  app.put('/api/settings/interaction-profiles/:profileId', async (request: any) => {
    const body = bodyOf(request)
    const profile = updateInteractionProfile(db, String(request.params.profileId), {
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.description !== undefined ? { description: body.description as string | null } : {}),
      ...(body.steps !== undefined ? { steps: String(body.steps) } : {}),
      ...(body.timeout_seconds !== undefined
        ? { timeoutSeconds: Number(body.timeout_seconds) }
        : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
    })
    if (!profile) throw new HttpError(404, '交互流程不存在')
    return profileView(profile)
  })

  app.delete('/api/settings/interaction-profiles/:profileId', async (request: any) => {
    const id = String(request.params.profileId)
    if (!deleteInteractionProfile(db, id)) throw new HttpError(404, '交互流程不存在')
    return { id, deleted: true }
  })

  app.get('/api/settings/connections/:linkId', async (request: any) => {
    const link = getConnectionLink(db, String(request.params.linkId))
    if (!link) throw new HttpError(404, '连接链路不存在')
    return linkView(link)
  })

  app.get('/api/settings/interaction-profiles/:profileId', async (request: any) => {
    const profile = getInteractionProfile(db, String(request.params.profileId))
    if (!profile) throw new HttpError(404, '交互流程不存在')
    return profileView(profile)
  })
}
