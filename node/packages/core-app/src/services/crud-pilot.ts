import {
  alertEscalationRules,
  createEscalationRule,
  createException,
  deleteEscalationRule,
  deleteException,
  listEscalationRules,
  listExceptions,
  listConnectionGroupInfos,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import { createCrudService, createReadService } from './crud-factory'

function escalationView(row: any) {
  return {
    id: row.id,
    name: row.name,
    workspace_id: row.workspaceId ?? null,
    after_minutes: row.afterMinutes,
    channel_ids: row.channelIds ?? [],
    enabled: row.enabled,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function exceptionView(row: any) {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    server_id: row.serverId,
    rule_id: row.ruleId,
    fingerprint: row.fingerprint,
    reason: row.reason,
    created_by: row.createdBy,
    expires_at: row.expiresAt ?? null,
    created_at: row.createdAt,
  }
}

/** CrudSpec pilot：只覆盖同构 CRUD，不碰 manual/stream/binary。 */
export function createCrudPilotServices(db: OpsDatabase) {
  const alertEscalations = createCrudService({
    repository: {
      list: () => listEscalationRules(db),
      create: (input: any) =>
        createEscalationRule(db, {
          name: String(input.name ?? ''),
          workspaceId: input.workspace_id ?? null,
          afterMinutes: Number(input.after_minutes ?? 0),
          channelIds: input.channel_ids ?? [],
          enabled: input.enabled,
        }),
      update: (id: string, input: any) => {
        const existing = listEscalationRules(db).find((row) => row.id === id)
        if (!existing) return null
        db.update(alertEscalationRules)
          .set({
            ...(input.name !== undefined ? { name: String(input.name) } : {}),
            ...(input.after_minutes !== undefined
              ? { afterMinutes: Number(input.after_minutes) }
              : {}),
            ...(input.channel_ids !== undefined ? { channelIds: input.channel_ids } : {}),
            ...(input.enabled !== undefined ? { enabled: Boolean(input.enabled) } : {}),
            updatedAt: new Date()
              .toISOString()
              .replace('T', ' ')
              .replace(/\.\d{3}Z$/, ''),
          })
          .where(eq(alertEscalationRules.id, id))
          .run()
        return listEscalationRules(db).find((row) => row.id === id) ?? null
      },
      remove: (id: string) => deleteEscalationRule(db, id),
    },
    view: (row) => row,
    idKey: 'rule_id',
    validate: (payload) => (String(payload?.name ?? '').trim() ? null : 'name 不能为空'),
  })

  const findingExceptions = createCrudService({
    repository: {
      list: () => listExceptions(db),
      create: (input: any) =>
        createException(db, {
          workspaceId: String(input.workspace_id ?? ''),
          serverId: String(input.server_id ?? ''),
          ruleId: String(input.rule_id ?? ''),
          fingerprint: String(input.fingerprint ?? ''),
          reason: String(input.reason ?? ''),
          createdBy: String(input.created_by ?? 'user'),
          expiresAt: input.expires_at ?? null,
        }),
      remove: (id: string) => deleteException(db, id),
    },
    view: (row) => row,
    idKey: 'exception_id',
    validate: (payload) => {
      for (const key of ['workspace_id', 'server_id', 'rule_id', 'fingerprint', 'reason']) {
        if (!String(payload?.[key] ?? '').trim()) return `${key} 不能为空`
      }
      return null
    },
  })

  const connectionGroups = createReadService({
    repository: { list: () => listConnectionGroupInfos(db) },
  })

  return {
    'ops.alert-escalations': alertEscalations,
    'ops.finding-exceptions': findingExceptions,
    'settings.connection-groups': connectionGroups,
  }
}
