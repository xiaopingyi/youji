import { approvals, type OpsDatabase } from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { realpathSync } from 'node:fs'
import { dirname } from 'node:path'

import {
  appendRunEvent,
  getApproval,
  getRun,
  loadExtensionPayload,
  reopenApproval,
} from '@ops-agent/core-db'
import {
  createSettingsMiscService,
  decideApprovalWithEvents,
  inactiveApprovalRunReason,
} from '@ops-agent/core-app'

import { HttpError, iso } from '../views'
import { checkWrite } from '../access-control'

/** 审批是写操作：先验角色，再按该审批所属会话验独占写入权。 */
function guardApprovalWrite(request: any, db: OpsDatabase, approvalId: string): void {
  const row = db.select().from(approvals).where(eq(approvals.id, approvalId)).get()
  const sessionId = row?.sessionId ?? null
  const result = checkWrite(db, request.device, sessionId)
  if (result.allowed) return
  if (result.reason === 'lease') {
    throw new HttpError(409, result.detail ?? '该会话正由其他设备操作')
  }
  throw new HttpError(403, result.detail ?? '当前设备无权审批')
}

/** 与 Python api_models.DecisionRequest 的默认值保持一致（仅租约分钟按需求改为缺省 30）。 */
const DEFAULT_LEASE_MINUTES = 30
const MAX_LEASE_MINUTES = 60
const MIN_LEASE_MINUTES = 0
const DECIDED_BY = 'user'

type JsonRecord = Record<string, unknown>

interface DecisionBody {
  decision: 'approved' | 'rejected'
  /** undefined/null 表示走缺省值。 */
  leaseMinutes: number | null | undefined
  leaseScope: JsonRecord | null | undefined
  grantDirectory: boolean
  alwaysAllow: boolean
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyScope(value: unknown): JsonRecord | null {
  if (!isRecord(value)) return null
  return Object.keys(value).length > 0 ? value : null
}

function parseDecisionBody(body: unknown): DecisionBody {
  if (!isRecord(body)) throw new HttpError(400, '请求非法')
  const decision = body.decision
  if (decision !== 'approved' && decision !== 'rejected') {
    throw new HttpError(400, '请求非法')
  }
  const rawMinutes = body.lease_minutes
  if (rawMinutes !== undefined && rawMinutes !== null) {
    if (
      typeof rawMinutes !== 'number' ||
      !Number.isInteger(rawMinutes) ||
      rawMinutes < MIN_LEASE_MINUTES ||
      rawMinutes > MAX_LEASE_MINUTES
    ) {
      throw new HttpError(400, '请求非法')
    }
  }
  const rawScope = body.lease_scope
  if (rawScope !== undefined && rawScope !== null && !isRecord(rawScope)) {
    throw new HttpError(400, '请求非法')
  }
  return {
    decision,
    leaseMinutes: rawMinutes as number | null | undefined,
    leaseScope: rawScope as JsonRecord | null | undefined,
    grantDirectory: body.grant_directory === true,
    alwaysAllow: body.always_allow === true,
  }
}

function approvalLeaseView(row: any): JsonRecord {
  const scope = nonEmptyScope(row.leaseScope)
  if (scope === null) return { eligible: false, minutes: 0, label: '' }
  const label = String(scope.label ?? '').trim() || String(row.toolName ?? '')
  return { eligible: true, minutes: DEFAULT_LEASE_MINUTES, label }
}

/** 对齐 Python api_views._approval_dict 的字段集合。 */
export function approvalView(row: any, payload: Record<string, unknown> = {}): JsonRecord {
  return {
    id: row.id,
    run_id: row.runId,
    call_id: row.callId,
    tool_name: row.toolName,
    arguments: row.arguments ?? {},
    summary: row.summary,
    risk_review: payload.risk_review ?? null,
    risk_level: payload.risk_level ?? null,
    risk_label: payload.risk_label ?? null,
    risk_source: payload.risk_source ?? null,
    risk_guidance: payload.risk_guidance ?? null,
    dangerous: Boolean(payload.dangerous),
    tool_policy: payload.tool_policy ?? null,
    status: row.status,
    decided_by: row.decidedBy ?? null,
    lease: approvalLeaseView(row),
    created_at: iso(row.createdAt),
    expires_at: iso(row.expiresAt),
    decided_at: iso(row.decidedAt),
  }
}

function readApproval(db: OpsDatabase, approvalId: string): any {
  const row = getApproval(db, approvalId)
  if (!row) throw new HttpError(404, '审批不存在')
  return row
}

export function registerApprovalRoutes(app: FastifyInstance, db: OpsDatabase): void {
  app.post('/api/approvals/:approvalId/reopen', async (request: any) => {
    const approvalId = String(request.params.approvalId)
    const row = readApproval(db, approvalId)
    guardApprovalWrite(request, db, approvalId)
    if (row.status === 'pending') {
      return approvalView(
        row,
        loadExtensionPayload(db, 'approvals', approvalId, 'ops.approval_policy'),
      )
    }
    if (row.status !== 'expired') {
      throw new HttpError(409, '只有已过期的审批可以重新发起')
    }
    const run = getRun(db, row.runId)
    if (!run || run.status !== 'waiting_approval') {
      throw new HttpError(409, '任务已停止，请先继续任务后再重新发起审批')
    }
    const reopened = reopenApproval(db, approvalId)
    if (!reopened) throw new HttpError(409, '审批无法重新发起')
    const policy = loadExtensionPayload(db, 'approvals', approvalId, 'ops.approval_policy')
    appendRunEvent(db, row.runId, 'approval_required', {
      approval_id: reopened.id,
      call_id: reopened.callId,
      tool: reopened.toolName,
      name: reopened.toolName,
      arguments: reopened.arguments,
      summary: reopened.summary,
      dangerous: Boolean(policy.dangerous),
      risk_review: policy.risk_review ?? null,
      risk_level: policy.risk_level ?? null,
      risk_label: policy.risk_label ?? null,
      risk_source: policy.risk_source ?? null,
      risk_guidance: policy.risk_guidance ?? null,
      policy: policy.tool_policy ?? null,
      // 前端按 ISO 解析有效期；SQLite 的 "YYYY-MM-DD HH:MM:SS" 会被当成当地时间提前 8 小时过期。
      expires_at: reopened.expiresAt
        ? new Date(`${reopened.expiresAt.replace(' ', 'T')}Z`).toISOString()
        : null,
      lease: approvalLeaseView(reopened),
    })
    return approvalView(reopened, policy)
  })
  app.post('/api/approvals/:approvalId/decision', async (request: any) => {
    const body = parseDecisionBody(request.body)
    const approvalId = String(request.params.approvalId)
    guardApprovalWrite(request, db, approvalId)

    // 运行已经停止或被恢复流程接管时，批准它不会再被执行，直接拒绝避免“假装成功”。
    const inactiveReason = inactiveApprovalRunReason(db, approvalId)
    if (inactiveReason) throw new HttpError(409, inactiveReason)

    const result = decideApprovalWithEvents(db, approvalId, {
      decision: body.decision,
      decidedBy: DECIDED_BY,
      ...(body.leaseMinutes !== undefined && body.leaseMinutes !== null
        ? { leaseMinutes: body.leaseMinutes }
        : {}),
    })
    if (result.outcome === 'not_found') throw new HttpError(404, '审批不存在')
    if (result.outcome === 'expired') throw new HttpError(409, '审批已过期，需要重新发起')
    if (result.outcome === 'conflict') {
      const status = String(result.approval?.status ?? '')
      throw new HttpError(409, `审批已处于 ${status} 状态，不能重复决策`)
    }
    if (result.outcome === 'lease_not_supported') {
      throw new HttpError(409, '该操作不支持授权租约，请选择仅本次批准')
    }

    if (
      body.decision === 'approved' &&
      (body.grantDirectory || body.alwaysAllow) &&
      result.approval?.toolName?.startsWith('local_')
    ) {
      const arguments_ = isRecord(result.approval?.arguments) ? result.approval.arguments : {}
      const requested = String(arguments_.path ?? '').trim()
      if (requested) {
        const service = createSettingsMiscService(db)
        const settings = service.local.get()
        const roots = [...settings.roots]
        let directory: string
        try {
          directory = realpathSync(dirname(requested))
        } catch {
          directory = dirname(requested)
        }
        const home = process.env.HOME ?? ''
        const isSensitiveDir = settings.sensitivePaths.some((item) => {
          const expanded = item.startsWith('~/') && home ? `${home}/${item.slice(2)}` : item
          return directory === expanded || directory.startsWith(`${expanded}/`)
        })
        if (!isSensitiveDir && !roots.some((item) => item.path === directory)) {
          roots.push({ path: directory, read: true, write: false, upload: false })
          service.local.update({ roots })
        }
      }
    }

    return approvalView(
      readApproval(db, approvalId),
      loadExtensionPayload(db, 'approvals', approvalId, 'ops.approval_policy'),
    )
  })
}
