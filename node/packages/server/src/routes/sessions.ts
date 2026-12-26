import { getAppSettings, type OpsDatabase, type SessionRow, type UpdateSessionPatch } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'

import {
  createSessionService,
  createWriteSessionService,
  type SessionService,
} from '@ops-agent/core-app'

import { HttpError, attachmentViews, iso, messageViews } from '../views'

const permissionMode = z.enum(['full', 'auto', 'always_ask'])

const createSessionBody = z.object({
  title: z.string().max(200).nullish(),
  model_provider_id: z.string().nullish(),
  model_entry_id: z.string().nullish(),
  workspace_id: z.string().nullish(),
  project_alias: z.string().nullish(),
  project_aliases: z.array(z.string()).max(64).optional(),
  permission_mode: permissionMode.optional(),
  plan_approval: z.boolean().default(false),
  goal_mode: z.boolean().default(false),
  goal_max_rounds: z.number().int().min(1).max(100).default(10),
  share_memory: z.boolean().default(true),
})

const updateSessionBody = z.object({
  title: z.string().max(200).nullish(),
  pinned: z.boolean().nullish(),
  model_provider_id: z.string().nullish(),
  model_entry_id: z.string().nullish(),
  workspace_id: z.string().nullish(),
  project_alias: z.string().nullish(),
  project_aliases: z.array(z.string()).max(64).nullish(),
  permission_mode: permissionMode.nullish(),
  plan_approval: z.boolean().nullish(),
  goal_mode: z.boolean().nullish(),
  goal_max_rounds: z.number().int().min(1).max(100).nullish(),
  share_memory: z.boolean().nullish(),
  skill_item_ids: z.array(z.string()).nullish(),
  mcp_server_ids: z.array(z.string()).nullish(),
})

export function sessionView(row: SessionRow): Record<string, unknown> {
  return {
    id: row.id,
    title: row.title,
    model_provider_id: row.modelProviderId,
    model_entry_id: row.modelEntryId,
    workspace_id: row.workspaceId,
    project_alias: row.projectAlias ?? null,
    project_aliases: row.projectAliases ?? [],
    skill_item_ids: row.skillItemIds ?? [],
    mcp_server_ids: row.mcpServerIds ?? null,
    permission_mode: row.permissionMode || 'auto',
    plan_approval: Boolean(row.planApproval),
    goal_mode: Boolean(row.goalMode),
    goal_max_rounds: row.goalMaxRounds || 10,
    share_memory: Boolean(row.shareMemory),
    pinned: Boolean(row.pinned),
    unread: Boolean(row.unread),
    last_run_status: row.lastRunStatus,
    last_run_at: iso(row.lastRunAt),
    created_at: iso(row.createdAt),
  }
}

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value ?? {})
  if (!result.success) {
    throw new HttpError(422, result.error.issues.map((issue) => issue.message).join('; '))
  }
  return result.data
}

export function buildSessionPatch(
  sessionService: SessionService,
  raw: Record<string, unknown>,
): UpdateSessionPatch {
  const body = parse(updateSessionBody, raw)
  const updates: UpdateSessionPatch = {}
  if ('title' in raw) {
    const title = (body.title ?? '').trim()
    if (!title) throw new HttpError(400, '会话标题不能为空')
    updates.title = title
  }
  if ('pinned' in raw) updates.pinned = Boolean(body.pinned)
  if ('model_entry_id' in raw) {
    if (!body.model_entry_id) {
      updates.modelEntryId = null
      updates.modelProviderId = null
    } else {
      const entry = sessionService.providerModel(body.model_entry_id)
      if (!entry) throw new HttpError(400, '所选模型不存在')
      updates.modelEntryId = body.model_entry_id
      updates.modelProviderId = entry.providerId
    }
  } else if ('model_provider_id' in raw) {
    updates.modelProviderId = body.model_provider_id ?? null
    updates.modelEntryId = null
  }
  if ('workspace_id' in raw) {
    if (body.workspace_id && !sessionService.workspace(body.workspace_id)) {
      throw new HttpError(400, '工作区不存在')
    }
    updates.workspaceId = body.workspace_id ?? null
  }
  if ('project_alias' in raw) updates.projectAlias = body.project_alias ?? null
  if ('project_aliases' in raw) updates.projectAliases = body.project_aliases ?? []
  if ('skill_item_ids' in raw) updates.skillItemIds = body.skill_item_ids ?? []
  if ('mcp_server_ids' in raw) updates.mcpServerIds = body.mcp_server_ids ?? null
  if (body.permission_mode) updates.permissionMode = body.permission_mode
  if ('plan_approval' in raw) updates.planApproval = Boolean(body.plan_approval)
  if ('goal_mode' in raw) updates.goalMode = Boolean(body.goal_mode)
  if ('goal_max_rounds' in raw) updates.goalMaxRounds = Number(body.goal_max_rounds ?? 10)
  if ('share_memory' in raw) updates.shareMemory = Boolean(body.share_memory)
  return updates
}

function readSession(service: SessionService, id: string): SessionRow {
  const row = service.get(id)
  if (!row) throw new HttpError(404, '会话不存在')
  return row
}

export function registerSessionRoutes(app: FastifyInstance, db: OpsDatabase): void {
  const sessionService = createSessionService(db)
  const writeSessionService = createWriteSessionService(db)

  app.get('/api/sessions', async (request: any) => {
    const workspaceId =
      typeof request.query?.workspace_id === 'string' ? request.query.workspace_id : null
    const limit = Math.max(1, Math.min(Number(request.query?.limit ?? 100) || 100, 500))
    const offset = Math.max(0, Number(request.query?.offset ?? 0) || 0)
    const rows = sessionService.list({
      workspaceId,
      limit,
      offset,
    })
    return rows.map(sessionView)
  })

  app.post('/api/sessions', async (request: any, reply: any) => {
    const body = parse(createSessionBody, request.body)
    if (body.workspace_id && !sessionService.workspace(body.workspace_id)) {
      throw new HttpError(400, '工作区不存在')
    }
    let providerId = body.model_provider_id ?? null
    if (body.model_entry_id) {
      const entry = sessionService.providerModel(body.model_entry_id)
      if (!entry) throw new HttpError(400, '所选模型不存在')
      providerId = entry.providerId
    }
    const resolvedPermissionMode =
      body.permission_mode ?? getAppSettings(db).defaultPermissionMode ?? 'auto'
    const row = writeSessionService.create({
      title: body.title ?? null,
      modelProviderId: providerId,
      modelEntryId: body.model_entry_id ?? null,
      workspaceId: body.workspace_id ?? null,
      projectAlias: body.project_alias ?? null,
      projectAliases: body.project_aliases ?? [],
      permissionMode: resolvedPermissionMode,
      planApproval: body.plan_approval,
      goalMode: body.goal_mode,
      goalMaxRounds: body.goal_max_rounds,
      shareMemory: body.share_memory,
    })
    reply.code(201)
    return sessionView(row)
  })

  app.patch('/api/sessions/:sessionId', async (request: any) => {
    const id = String(request.params.sessionId)
    readSession(sessionService, id)
    const updates = buildSessionPatch(sessionService, (request.body ?? {}) as Record<string, unknown>)
    const updated = writeSessionService.update(id, updates)
    if (!updated) throw new HttpError(404, '会话不存在')
    return sessionView(updated)
  })

  app.post('/api/sessions/:sessionId/read', async (request: any) => {
    const id = String(request.params.sessionId)
    const row = writeSessionService.markRead(id)
    if (!row) throw new HttpError(404, '会话不存在')
    return sessionView(row)
  })

  app.get('/api/sessions/:sessionId/messages', async (request: any) => {
    const id = String(request.params.sessionId)
    readSession(sessionService, id)
    return messageViews(db, sessionService.messages(id), id)
  })

  app.delete('/api/sessions/:sessionId', async (request: any) => {
    const id = String(request.params.sessionId)
    readSession(sessionService, id)
    writeSessionService.remove(id)
    return { id, deleted: true }
  })
}
