import {
  acknowledgeAlert,
  createAlertRule,
  createChange,
  createDataSource,
  createRule,
  createSource,
  deleteAlertRule,
  deleteChange,
  deleteDataSource,
  deleteRule,
  deleteSource,
  resolveAlert,
  transitionChange,
  updateAlertRule,
  updateChange,
  updateDataSource,
  updateRule,
  updateSource,
  type AlertRuleInput,
  type AlertRuleRow,
  type AlertRow,
  type ChangeRow,
  type CheckRuleInput,
  type CheckRuleRow,
  type CreateChangeInput,
  type DataSourceInput,
  type DataSourceRow,
  type MonitorSourceInput,
  type MonitorSourceRow,
  type OpsDatabase,
} from '@ops-agent/core-db'

export type ChangePatch = Partial<ChangeRow>
export type DataSourcePatch = Partial<DataSourceInput> & {
  lastStatus?: string | null
  lastError?: string | null
}
export type CheckRulePatch = Partial<CheckRuleInput>
export type MonitorSourcePatch = Partial<MonitorSourceInput> & {
  lastStatus?: string | null
  lastError?: string | null
}
export type AlertRulePatch = Partial<AlertRuleInput>

/**
 * 变更状态机：允许的来源状态与 server/routes/ops-changes.ts 保持一致。
 */
export interface ChangeTransition {
  from: string[]
  to: string
}

export const CHANGE_TRANSITIONS: Record<
  'submit' | 'cancel' | 'execute' | 'rollback',
  ChangeTransition
> = {
  submit: { from: ['draft'], to: 'submitted' },
  cancel: {
    from: ['draft', 'submitted', 'approved', 'executing', 'executing_unknown'],
    to: 'cancelled',
  },
  execute: { from: ['submitted', 'approved'], to: 'executing' },
  rollback: {
    from: ['executed', 'succeeded', 'failed', 'rollback_required', 'executing_unknown'],
    to: 'rolling_back',
  },
}

export interface WriteOpsChangesService {
  create(input: CreateChangeInput): ChangeRow
  update(id: string, patch: ChangePatch): ChangeRow | null
  remove(id: string): boolean
  submit(id: string, patch?: ChangePatch): ChangeRow | null
  cancel(id: string, patch?: ChangePatch): ChangeRow | null
  execute(id: string, patch?: ChangePatch): ChangeRow | null
  rollback(id: string, patch?: ChangePatch): ChangeRow | null
}

export interface WriteOpsDataSourcesService {
  create(input: DataSourceInput): DataSourceRow
  update(id: string, patch: DataSourcePatch): DataSourceRow | null
  remove(id: string): boolean
}

export interface WriteOpsChecksService {
  createRule(input: CheckRuleInput): CheckRuleRow
  updateRule(id: string, patch: CheckRulePatch): CheckRuleRow | null
  removeRule(id: string): boolean
}

export interface WriteOpsMonitoringService {
  createSource(input: MonitorSourceInput): MonitorSourceRow
  updateSource(id: string, patch: MonitorSourcePatch): MonitorSourceRow | null
  removeSource(id: string): boolean
  createAlertRule(input: AlertRuleInput): AlertRuleRow
  updateAlertRule(id: string, patch: AlertRulePatch): AlertRuleRow | null
  removeAlertRule(id: string): boolean
}

export interface WriteOpsAlertsService {
  acknowledge(id: string): AlertRow | null
  resolve(id: string): AlertRow | null
}

export interface WriteOpsService {
  changes: WriteOpsChangesService
  dataSources: WriteOpsDataSourcesService
  checks: WriteOpsChecksService
  monitoring: WriteOpsMonitoringService
  alerts: WriteOpsAlertsService
}

/**
 * 写服务：把仓储层写函数收敛成按领域分组的统一入口，供 RPC / 路由复用。
 * 只做转发与状态机约束，不直连数据库查询。
 */
export function createWriteOpsService(db: OpsDatabase): WriteOpsService {
  return {
    changes: {
      create(input) {
        return createChange(db, input)
      },
      update(id, patch) {
        return updateChange(db, id, patch)
      },
      remove(id) {
        return deleteChange(db, id)
      },
      submit(id, patch = {}) {
        return transitionChange(db, id, CHANGE_TRANSITIONS.submit.from, 'submitted', patch)
      },
      cancel(id, patch = {}) {
        return transitionChange(db, id, CHANGE_TRANSITIONS.cancel.from, 'cancelled', patch)
      },
      execute(id, patch = {}) {
        return transitionChange(db, id, CHANGE_TRANSITIONS.execute.from, 'executing', patch)
      },
      rollback(id, patch = {}) {
        return transitionChange(db, id, CHANGE_TRANSITIONS.rollback.from, 'rolling_back', patch)
      },
    },
    dataSources: {
      create(input) {
        return createDataSource(db, input)
      },
      update(id, patch) {
        return updateDataSource(db, id, patch)
      },
      remove(id) {
        return deleteDataSource(db, id)
      },
    },
    checks: {
      createRule(input) {
        return createRule(db, input)
      },
      updateRule(id, patch) {
        return updateRule(db, id, patch)
      },
      removeRule(id) {
        return deleteRule(db, id)
      },
    },
    monitoring: {
      createSource(input) {
        return createSource(db, input)
      },
      updateSource(id, patch) {
        return updateSource(db, id, patch)
      },
      removeSource(id) {
        return deleteSource(db, id)
      },
      createAlertRule(input) {
        return createAlertRule(db, input)
      },
      updateAlertRule(id, patch) {
        return updateAlertRule(db, id, patch)
      },
      removeAlertRule(id) {
        return deleteAlertRule(db, id)
      },
    },
    alerts: {
      acknowledge(id) {
        return acknowledgeAlert(db, id)
      },
      resolve(id) {
        return resolveAlert(db, id)
      },
    },
  }
}
