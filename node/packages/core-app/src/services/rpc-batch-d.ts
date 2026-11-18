import {
  alertRules,
  checkRules,
  createAlertRule,
  createRule,
  getRule,
  getWorkspace,
  sqliteNow,
  updateRule,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'
import { and, eq, isNull } from 'drizzle-orm'

import builtinRules from '../../../../../contracts/builtin-rules.json'
import checkCategories from '../../../../../contracts/check-categories.json'

/**
 * 运维规则导出/导入/重置（RPC Goal R2）。
 *
 * 语义对齐 backend/src/ops_agent/api_routers/ops.py：
 * - export：按 workspace 过滤后返回字段化规则数组；
 * - import：可选 replace 先删非内置规则，再逐条校验并写入（builtin=false）；
 * - reset：删除该 workspace 的非内置规则，并恢复内置规则（保留用户启停状态）。
 */

type RuleInput = Record<string, unknown>

interface CheckDefault {
  id: string
  name: string
  category: string
  severity: string
  check_type: string
  params: Record<string, unknown>
  description?: string | null
  remediation?: string | null
  enabled: boolean
  heavy: boolean
}

interface AlertDefault {
  name: string
  metric: string
  comparator: string
  threshold: number
  recovery_threshold: number
  consecutive: number
  severity: string
}

const DEFAULTS = builtinRules as unknown as {
  check_rules: CheckDefault[]
  alert_rules: AlertDefault[]
}

const COMPARATORS = new Set(['>', '>=', '<', '<='])

function requireWorkspace(db: OpsDatabase, workspaceId: string): string {
  if (!getWorkspace(db, workspaceId)) throw new RpcError('not_found', '工作区不存在')
  return workspaceId
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function optionalWorkspace(db: OpsDatabase, payload: RuleInput): string | null {
  const raw = payload.workspace_id
  if (raw === undefined || raw === null || raw === '') return null
  return requireWorkspace(db, String(raw))
}

export function checkRuleView(row: typeof checkRules.$inferSelect) {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    server_id: row.serverId,
    name: row.name,
    category: row.category,
    category_title: (checkCategories as Record<string, string>)[row.category] ?? row.category,
    severity: row.severity,
    check_type: row.checkType,
    params: row.params ?? {},
    description: row.description,
    remediation: row.remediation,
    enabled: Boolean(row.enabled),
    builtin: Boolean(row.builtin),
    heavy: Boolean(row.heavy),
    created_at: row.createdAt ?? null,
    updated_at: row.updatedAt ?? null,
  }
}

export function alertRuleView(row: typeof alertRules.$inferSelect) {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    server_id: row.serverId,
    path_glob: row.pathGlob,
    name: row.name,
    metric: row.metric,
    comparator: row.comparator,
    threshold: row.threshold,
    recovery_threshold: row.recoveryThreshold,
    consecutive: row.consecutive,
    severity: row.severity,
    enabled: Boolean(row.enabled),
    builtin: Boolean(row.builtin),
    created_at: row.createdAt ?? null,
    updated_at: row.updatedAt ?? null,
  }
}

function validateCheckRule(payload: RuleInput): void {
  if (!text(payload.name)) throw new RpcError('invalid_argument', '规则名称不能为空')
  if (!text(payload.check_type)) throw new RpcError('invalid_argument', 'check_type 不能为空')
  const params = payload.params
  if (params !== undefined && params !== null && typeof params !== 'object') {
    throw new RpcError('invalid_argument', 'params 必须是对象')
  }
}

function validateAlertRule(payload: RuleInput): void {
  if (!text(payload.name)) throw new RpcError('invalid_argument', '规则名称不能为空')
  if (!text(payload.metric)) throw new RpcError('invalid_argument', 'metric 不能为空')
  const comparator = payload.comparator === undefined ? '>' : String(payload.comparator)
  if (!COMPARATORS.has(comparator)) {
    throw new RpcError('invalid_argument', 'comparator 只能是 > >= < <=')
  }
  const threshold = payload.threshold === undefined ? 0 : Number(payload.threshold)
  if (!Number.isFinite(threshold)) throw new RpcError('invalid_argument', 'threshold 必须是数字')
}

function removeScopedRules(
  db: OpsDatabase,
  table: 'check' | 'alert',
  workspaceId: string | null,
): number {
  const target = table === 'check' ? checkRules : alertRules
  const conditions = [eq(target.builtin, false)]
  conditions.push(
    workspaceId === null ? isNull(target.workspaceId) : eq(target.workspaceId, workspaceId),
  )
  return db
    .delete(target)
    .where(and(...conditions))
    .run().changes
}

export function createRpcBatchDServices(
  db: OpsDatabase,
): Record<string, Record<string, (payload: any) => unknown>> {
  return {
    'ops.check-rules': {
      export(payload: RuleInput | undefined) {
        const workspaceId = optionalWorkspace(db, payload ?? {})
        const rules = workspaceId
          ? db.select().from(checkRules).where(eq(checkRules.workspaceId, workspaceId)).all()
          : db.select().from(checkRules).all()
        return { rules: rules.map(checkRuleView) }
      },
      import(payload: RuleInput | undefined) {
        const body = payload ?? {}
        const workspaceId = optionalWorkspace(db, body)
        const rules = Array.isArray(body.rules) ? (body.rules as RuleInput[]) : []
        if (!Array.isArray(body.rules)) throw new RpcError('invalid_argument', 'rules 必须是数组')
        if (Boolean(body.replace)) removeScopedRules(db, 'check', workspaceId)
        const created = rules.map((item) => {
          validateCheckRule(item)
          const scope = item.workspace_id
            ? requireWorkspace(db, String(item.workspace_id))
            : workspaceId
          return checkRuleView(
            createRule(db, {
              workspaceId: scope,
              serverId: item.server_id ? String(item.server_id) : null,
              name: text(item.name),
              category: item.category ? String(item.category) : null,
              severity: item.severity ? String(item.severity) : null,
              checkType: text(item.check_type),
              params: (item.params as Record<string, unknown> | undefined) ?? {},
              description: item.description ? String(item.description) : null,
              remediation: item.remediation ? String(item.remediation) : null,
              enabled: item.enabled === undefined ? true : Boolean(item.enabled),
              heavy: item.heavy === undefined ? false : Boolean(item.heavy),
              builtin: false,
            }),
          )
        })
        return { created: created.length, rules: created }
      },
      reset(payload: RuleInput | undefined) {
        const body = payload ?? {}
        const workspaceId = requireWorkspace(db, text(body.workspace_id))
        const deleted = removeScopedRules(db, 'check', workspaceId)
        for (const rule of DEFAULTS.check_rules) {
          const existing = getRule(db, rule.id)
          if (existing) {
            updateRule(db, rule.id, {
              name: rule.name,
              category: rule.category,
              severity: rule.severity,
              description: rule.description ?? null,
              checkType: rule.check_type,
              params: rule.params,
              remediation: rule.remediation ?? null,
              heavy: rule.heavy,
              builtin: true,
            })
            continue
          }
          db.insert(checkRules)
            .values({
              id: rule.id,
              workspaceId: null,
              serverId: null,
              name: rule.name,
              category: rule.category,
              severity: rule.severity,
              description: rule.description ?? null,
              checkType: rule.check_type,
              params: rule.params,
              remediation: rule.remediation ?? null,
              enabled: rule.enabled,
              builtin: true,
              heavy: rule.heavy,
              updatedAt: sqliteNow(),
            })
            .run()
        }
        const rules = db
          .select()
          .from(checkRules)
          .where(eq(checkRules.workspaceId, workspaceId))
          .all()
        return { deleted, rules: rules.map(checkRuleView) }
      },
    },
    'ops.alert-rules': {
      export(payload: RuleInput | undefined) {
        const workspaceId = optionalWorkspace(db, payload ?? {})
        const rules = workspaceId
          ? db.select().from(alertRules).where(eq(alertRules.workspaceId, workspaceId)).all()
          : db.select().from(alertRules).all()
        return { rules: rules.map(alertRuleView) }
      },
      import(payload: RuleInput | undefined) {
        const body = payload ?? {}
        const workspaceId = optionalWorkspace(db, body)
        if (!Array.isArray(body.rules)) throw new RpcError('invalid_argument', 'rules 必须是数组')
        if (Boolean(body.replace)) removeScopedRules(db, 'alert', workspaceId)
        const created = (body.rules as RuleInput[]).map((item) => {
          validateAlertRule(item)
          const scope = item.workspace_id
            ? requireWorkspace(db, String(item.workspace_id))
            : workspaceId
          return alertRuleView(
            createAlertRule(db, {
              workspaceId: scope,
              serverId: item.server_id ? String(item.server_id) : null,
              pathGlob: item.path_glob ? String(item.path_glob) : null,
              name: text(item.name),
              metric: text(item.metric),
              comparator: item.comparator ? String(item.comparator) : '>',
              threshold: Number(item.threshold ?? 0),
              recoveryThreshold:
                item.recovery_threshold === undefined ? null : Number(item.recovery_threshold),
              consecutive: item.consecutive === undefined ? 1 : Number(item.consecutive),
              severity: item.severity ? String(item.severity) : 'warning',
              enabled: item.enabled === undefined ? true : Boolean(item.enabled),
              builtin: false,
            }),
          )
        })
        return { created: created.length, rules: created }
      },
      reset(payload: RuleInput | undefined) {
        const body = payload ?? {}
        const workspaceId = requireWorkspace(db, text(body.workspace_id))
        const deleted = removeScopedRules(db, 'alert', workspaceId)
        const existingBuiltin = db
          .select()
          .from(alertRules)
          .where(eq(alertRules.builtin, true))
          .all()
        const names = new Set(existingBuiltin.map((row) => row.name))
        for (const rule of DEFAULTS.alert_rules) {
          if (names.has(rule.name)) continue
          createAlertRule(db, {
            workspaceId: null,
            name: rule.name,
            metric: rule.metric,
            comparator: rule.comparator,
            threshold: rule.threshold,
            recoveryThreshold: rule.recovery_threshold,
            consecutive: rule.consecutive,
            severity: rule.severity,
            enabled: true,
            builtin: true,
          })
        }
        const rules = db
          .select()
          .from(alertRules)
          .where(eq(alertRules.workspaceId, workspaceId))
          .all()
        return { deleted, rules: rules.map(alertRuleView) }
      },
    },
  }
}
