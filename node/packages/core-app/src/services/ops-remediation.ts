import {
  createRemediationPolicy,
  deleteRemediationPolicy,
  getRemediationPolicy,
  listRemediationPolicies,
  resetRemediationPolicy,
  updateRemediationPolicy,
  type OpsDatabase,
  type RemediationPolicyInput,
  type RemediationPolicyRow,
} from '@ops-agent/core-db'

export interface OpsRemediationListFilter {
  workspaceId?: string
}

export type RemediationPolicyPatch = Partial<RemediationPolicyInput> & {
  disabledReason?: string | null
}

export interface OpsRemediationService {
  policies: {
    list(filter?: OpsRemediationListFilter): RemediationPolicyRow[]
    get(policyId: string): RemediationPolicyRow | null
    create(input: RemediationPolicyInput): RemediationPolicyRow
    update(policyId: string, patch: RemediationPolicyPatch): RemediationPolicyRow | null
    remove(policyId: string): boolean
    reset(policyId: string): RemediationPolicyRow | null
  }
}

/**
 * 自动修复 Policy Service：策略 CRUD 与熔断重置。
 *
 * 保留仓储的默认值与失败计数语义，不在服务层重复校验。
 */
export function createOpsRemediationService(db: OpsDatabase): OpsRemediationService {
  return {
    policies: {
      list(filter = {}) {
        return listRemediationPolicies(
          db,
          filter.workspaceId ? { workspaceId: filter.workspaceId } : {},
        )
      },
      get(policyId) {
        return getRemediationPolicy(db, policyId)
      },
      create(input) {
        return createRemediationPolicy(db, input)
      },
      update(policyId, patch) {
        return updateRemediationPolicy(db, policyId, patch)
      },
      remove(policyId) {
        return deleteRemediationPolicy(db, policyId)
      },
      reset(policyId) {
        return resetRemediationPolicy(db, policyId)
      },
    },
  }
}
