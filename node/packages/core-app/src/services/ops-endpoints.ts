import { desc, eq } from 'drizzle-orm'

import { createEndpointWithToken, issueToken } from '@ops-agent/core-agent'
import {
  alertEscalationRules,
  cleanupPlan,
  createEscalationRule,
  deleteEndpoint,
  deleteEscalationRule,
  fileBackups,
  fileOperations,
  getBackup,
  getEndpoint,
  getJob,
  listEndpoints,
  listEscalationRules,
  listJobs,
  sqliteNow,
  updateEndpoint,
  type AgentEndpointRow,
  type AgentJobRow,
  type CleanupPlanEntry,
  type EscalationInput,
  type EscalationRuleRow,
  type FileBackupRow,
  type OpsDatabase,
} from '@ops-agent/core-db'

export interface OpsEndpointCreateInput {
  workspaceId: string
  name: string
  serverAlias: string
  ttlHours?: number | null
}

export interface OpsEndpointUpdateInput {
  name?: string
  serverAlias?: string
  status?: string
  enabled?: boolean
}

export interface OpsEndpointRotateOptions {
  ttlHours?: number | null
}

export interface OpsEnrollmentResult {
  endpoint: AgentEndpointRow
  /** 一次性注册令牌，明文只在这里出现一次。 */
  enrollmentToken: string
}

export interface OpsEndpointListFilter {
  workspaceId?: string
}

export interface OpsJobListFilter {
  endpointId?: string
  status?: string
  limit?: number
}

export interface OpsEscalationUpdateInput {
  name?: string
  workspaceId?: string | null
  afterMinutes?: number
  channelIds?: string[] | null
  enabled?: boolean | null
}

export interface OpsCleanupPlanOptions {
  keepVersions?: number
  olderThanDays?: number
  workspaceId?: string
  serverId?: string
}

/** 清理候选：备份行字段 + 命中的清理原因。 */
export type OpsBackupCleanupEntry = FileBackupRow & { reason: CleanupPlanEntry['reason'] }

export interface OpsBackupDiff {
  backupId: string
  workspaceId: string
  serverId: string
  sourcePath: string
  backupPath: string
  version: number
  sizeBytes: number
  sha256: string
  status: string
  pinned: boolean
  createdAt: string
  /** 暂无 diff 引擎，返回关联文件操作记录的变更前后哈希。 */
  beforeHash: string | null
  afterHash: string | null
  changed: boolean
}

export interface OpsEndpointsService {
  endpoints: {
    list(filter?: OpsEndpointListFilter): AgentEndpointRow[]
    get(endpointId: string): AgentEndpointRow | null
    create(input: OpsEndpointCreateInput): OpsEnrollmentResult
    update(endpointId: string, patch: OpsEndpointUpdateInput): AgentEndpointRow | null
    remove(endpointId: string): boolean
    rotate(endpointId: string, options?: OpsEndpointRotateOptions): OpsEnrollmentResult | null
    jobs(endpointId: string, filter?: Omit<OpsJobListFilter, 'endpointId'>): AgentJobRow[]
  }
  alertEscalations: {
    list(): EscalationRuleRow[]
    create(input: EscalationInput): EscalationRuleRow
    update(ruleId: string, patch: OpsEscalationUpdateInput): EscalationRuleRow | null
    remove(ruleId: string): boolean
  }
  backups: {
    cleanupPlan(options?: OpsCleanupPlanOptions): OpsBackupCleanupEntry[]
    diff(backupId: string): OpsBackupDiff | null
    pin(backupId: string): FileBackupRow | null
  }
  jobs: {
    list(filter?: OpsJobListFilter): AgentJobRow[]
    get(jobId: string): AgentJobRow | null
  }
}

function enrollmentExpiry(ttlHours?: number | null): string | null {
  if (ttlHours === null) return null
  const hours = Math.max(1, Math.min(ttlHours ?? 24, 720))
  return new Date(Date.now() + hours * 3_600_000)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
}

function tokenIsAlive(endpoint: AgentEndpointRow): boolean {
  if (!endpoint.tokenHash || !endpoint.tokenExpiresAt) return false
  return endpoint.tokenExpiresAt > sqliteNow()
}

/**
 * 运维接入 Domain Service：Agent 端点、告警升级、备份维护与任务查询。
 *
 * 行字段与仓储保持一致；端点令牌只在创建/轮换时以明文返回一次。
 */
export function createOpsEndpointsService(db: OpsDatabase): OpsEndpointsService {
  return {
    endpoints: {
      list(filter = {}) {
        return listEndpoints(db, filter.workspaceId ? { workspaceId: filter.workspaceId } : {})
      },
      get(endpointId) {
        return getEndpoint(db, endpointId)
      },
      create(input) {
        const { endpoint, token } = createEndpointWithToken(db, {
          workspaceId: input.workspaceId,
          name: input.name,
          serverAlias: input.serverAlias,
          ttlHours: input.ttlHours,
        })
        return { endpoint, enrollmentToken: token }
      },
      update(endpointId, patch) {
        const existing = getEndpoint(db, endpointId)
        if (!existing) return null

        const values: Partial<AgentEndpointRow> = {}
        if (patch.name !== undefined) values.name = patch.name
        if (patch.serverAlias !== undefined) values.serverAlias = patch.serverAlias
        if (patch.enabled !== undefined) {
          values.status = patch.enabled
            ? tokenIsAlive(existing)
              ? 'active'
              : 'pending'
            : 'disabled'
        } else if (patch.status !== undefined) {
          values.status = patch.status
        }
        if (Object.keys(values).length === 0) return existing
        return updateEndpoint(db, endpointId, values)
      },
      remove(endpointId) {
        return deleteEndpoint(db, endpointId)
      },
      rotate(endpointId, options = {}) {
        if (!getEndpoint(db, endpointId)) return null
        const { token, hash, prefix } = issueToken()
        const endpoint = updateEndpoint(db, endpointId, {
          status: 'pending',
          tokenHash: null,
          tokenPrefix: null,
          tokenExpiresAt: null,
          enrollmentHash: hash,
          enrollmentPrefix: prefix,
          enrollmentExpiresAt: enrollmentExpiry(options.ttlHours),
          enrolledAt: null,
        })
        return endpoint ? { endpoint, enrollmentToken: token } : null
      },
      jobs(endpointId, filter = {}) {
        return listJobs(db, {
          endpointId,
          ...(filter.status !== undefined ? { status: filter.status } : {}),
          ...(filter.limit !== undefined ? { limit: filter.limit } : {}),
        })
      },
    },
    alertEscalations: {
      list() {
        return listEscalationRules(db)
      },
      create(input) {
        return createEscalationRule(db, input)
      },
      update(ruleId, patch) {
        const existing = db
          .select()
          .from(alertEscalationRules)
          .where(eq(alertEscalationRules.id, ruleId))
          .get() as EscalationRuleRow | undefined
        if (!existing) return null

        const values: Partial<typeof alertEscalationRules.$inferInsert> = {
          updatedAt: sqliteNow(),
        }
        if (patch.name !== undefined) values.name = patch.name
        if (patch.workspaceId !== undefined) values.workspaceId = patch.workspaceId
        if (patch.afterMinutes !== undefined) values.afterMinutes = patch.afterMinutes
        if (patch.channelIds !== undefined) values.channelIds = patch.channelIds ?? []
        if (patch.enabled !== undefined) values.enabled = Boolean(patch.enabled)

        db.update(alertEscalationRules).set(values).where(eq(alertEscalationRules.id, ruleId)).run()
        return (
          (db
            .select()
            .from(alertEscalationRules)
            .where(eq(alertEscalationRules.id, ruleId))
            .get() as EscalationRuleRow | undefined) ?? null
        )
      },
      remove(ruleId) {
        return deleteEscalationRule(db, ruleId)
      },
    },
    backups: {
      cleanupPlan(options = {}) {
        return cleanupPlan(db, options).map((entry) => ({
          ...entry.backup,
          reason: entry.reason,
        }))
      },
      diff(backupId) {
        const backup = getBackup(db, backupId)
        if (!backup) return null
        const operation = db
          .select()
          .from(fileOperations)
          .where(eq(fileOperations.backupId, backupId))
          .orderBy(desc(fileOperations.createdAt))
          .get() as typeof fileOperations.$inferSelect | undefined
        const beforeHash = operation?.beforeHash ?? null
        const afterHash = operation?.afterHash ?? null
        return {
          backupId: backup.id,
          workspaceId: backup.workspaceId,
          serverId: backup.serverId,
          sourcePath: backup.sourcePath,
          backupPath: backup.backupPath,
          version: backup.version,
          sizeBytes: backup.sizeBytes,
          sha256: backup.sha256,
          status: backup.status,
          pinned: backup.pinned,
          createdAt: backup.createdAt,
          beforeHash,
          afterHash,
          changed: beforeHash !== afterHash,
        }
      },
      pin(backupId) {
        if (!getBackup(db, backupId)) return null
        db.update(fileBackups)
          .set({ pinned: true, status: 'pinned' })
          .where(eq(fileBackups.id, backupId))
          .run()
        return getBackup(db, backupId)
      },
    },
    jobs: {
      list(filter = {}) {
        return listJobs(db, filter)
      },
      get(jobId) {
        return getJob(db, jobId)
      },
    },
  }
}
