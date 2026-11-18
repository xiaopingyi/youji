import {
  createBackupRule,
  deleteBackup,
  deleteBackupRule,
  getBackup,
  getBackupRule,
  listBackups,
  listBackupRules,
  listFileOperations,
  listReservations,
  releaseReservation,
  reserveBackup,
  updateBackupRule,
  type BackupReservationRow,
  type BackupRuleRow,
  type CreateBackupRuleInput,
  type FileBackupRow,
  type FileOperationRow,
  type ListBackupRulesOptions,
  type ListBackupsOptions,
  type ListFileOperationsOptions,
  type ListReservationsOptions,
  type OpsDatabase,
  type ReserveBackupInput,
  type UpdateBackupRuleInput,
} from '@ops-agent/core-db'

export interface OpsBackupService {
  rules: {
    list(options?: ListBackupRulesOptions): BackupRuleRow[]
    get(ruleId: string): BackupRuleRow | null
    create(input: CreateBackupRuleInput): BackupRuleRow
    update(ruleId: string, patch: UpdateBackupRuleInput): BackupRuleRow | null
    remove(ruleId: string): boolean
  }
  backups: {
    list(options?: ListBackupsOptions): FileBackupRow[]
    get(backupId: string): FileBackupRow | null
    remove(backupId: string): boolean
  }
  reservations: {
    list(options?: ListReservationsOptions): BackupReservationRow[]
    create(input: ReserveBackupInput): BackupReservationRow
    release(reservationId: string): boolean
  }
  operations: {
    list(options?: ListFileOperationsOptions): FileOperationRow[]
  }
}

/**
 * 备份 Domain Service：规则、备份记录、容量预留与文件操作统一收口。
 *
 * 只做仓储编排与过滤透传，行字段与仓储保持一致，供 RPC/HTTP 复用。
 */
export function createOpsBackupService(db: OpsDatabase): OpsBackupService {
  return {
    rules: {
      list(options = {}) {
        return listBackupRules(db, options)
      },
      get(ruleId) {
        return getBackupRule(db, ruleId)
      },
      create(input) {
        return createBackupRule(db, input)
      },
      update(ruleId, patch) {
        return updateBackupRule(db, ruleId, patch)
      },
      remove(ruleId) {
        return deleteBackupRule(db, ruleId)
      },
    },
    backups: {
      list(options = {}) {
        return listBackups(db, options)
      },
      get(backupId) {
        return getBackup(db, backupId)
      },
      remove(backupId) {
        return deleteBackup(db, backupId)
      },
    },
    reservations: {
      list(options = {}) {
        return listReservations(db, options)
      },
      create(input) {
        return reserveBackup(db, input)
      },
      release(reservationId) {
        return releaseReservation(db, reservationId)
      },
    },
    operations: {
      list(options = {}) {
        return listFileOperations(db, options)
      },
    },
  }
}
