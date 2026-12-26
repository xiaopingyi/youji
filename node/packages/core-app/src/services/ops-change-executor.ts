import { randomUUID } from 'node:crypto'

import {
  acquireResourceLock,
  getApproval,
  getChange,
  listChangeSteps,
  markApprovalExecuted,
  releaseResourceLock,
  sqliteNow,
  transitionChange,
  updateChange,
  updateChangeStep,
  type ChangeRow,
  type ChangeStepRow,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { dangerousCommandReason } from '@ops-agent/core-safety'
import { RpcError } from '@ops-agent/rpc'

import { redactText } from './redaction'
import type { RemoteToolExecutor } from './remote-executor'

/**
 * 变更与回滚远端执行引擎（REST 与 RPC 共用）。
 *
 * - 并发保护：通过 ops_resource_locks 对单变更单加互斥锁，禁止双击/重试并发执行或并发双回滚。
 * - 多机金丝雀顺序：当多台主机同时具备 forward + verify 步骤时，按主机逐台「变更→核验」，
 *   避免第 1 台未验证就盲目变更后续主机。
 * - 取消感知：每步执行前与最终置 succeeded 前复查 change.status，取消后立即停手且不覆写状态。
 * - 安全回滚：强制校验 pending 审批（不允许跳过待审批回滚），仅回滚实际已触达主机，单机回滚失败
 *   不中断其余主机回滚并保留真实 stderr。
 * - 安全底线：对 run_shell / run_command 强制执行 catastrophic command 硬拒绝，输出落库前统一脱敏。
 */

const FORWARD_ALLOWED_FROM = ['submitted', 'approved', 'awaiting_approval']
const ROLLBACK_ALLOWED_FROM = ['awaiting_rollback_approval', 'rolling_back', 'executing_unknown']
const SHELL_TOOLS = new Set(['run_shell', 'run_command'])

export interface ChangeExecutionOptions {
  /** 允许 0 步骤变更仅做状态流转（兼容历史 REST 生命周期用例）。 */
  allowEmptyTransition?: boolean
}

function isForwardStep(step: ChangeStepRow): boolean {
  return step.kind === 'forward' || step.kind === 'tool' || !step.kind
}

function isUnknownFailure(content: string): boolean {
  return /未知|超时|timed?\s*out|etimedout/i.test(content)
}

function stepArguments(step: ChangeStepRow): Record<string, unknown> {
  const args =
    step.arguments && typeof step.arguments === 'object'
      ? { ...(step.arguments as Record<string, unknown>) }
      : {}
  if (!args.host && step.host) args.host = step.host
  return args
}

function assertNotCatastrophic(step: ChangeStepRow, args: Record<string, unknown>): void {
  if (!SHELL_TOOLS.has(step.toolName)) return
  const command = String(args.command ?? '')
  if (!command) return
  const reason = dangerousCommandReason(command)
  if (reason) {
    throw new RpcError('permission_denied', `步骤「${step.summary || step.toolName}」命中灾难级命令保护：${reason}`)
  }
}

function buildExecutionPlan(
  forwardSteps: ChangeStepRow[],
  verifySteps: ChangeStepRow[],
): Array<{ phase: 'executing' | 'verifying'; step: ChangeStepRow }> {
  const forwardHosts = [...new Set(forwardSteps.map((s) => s.host).filter(Boolean) as string[])]
  const verifyHostSet = new Set(verifySteps.map((s) => s.host).filter(Boolean) as string[])
  // 多机批量变更且每台都有对应核验步骤时，按主机交错「变更 → 核验」（金丝雀顺序）
  if (forwardHosts.length > 1 && forwardHosts.some((host) => verifyHostSet.has(host))) {
    const plan: Array<{ phase: 'executing' | 'verifying'; step: ChangeStepRow }> = []
    const usedVerify = new Set<string>()
    for (const host of forwardHosts) {
      for (const step of forwardSteps.filter((s) => s.host === host)) {
        plan.push({ phase: 'executing', step })
      }
      for (const step of verifySteps.filter((s) => s.host === host)) {
        usedVerify.add(step.id)
        plan.push({ phase: 'verifying', step })
      }
    }
    for (const step of forwardSteps.filter((s) => !s.host)) {
      plan.push({ phase: 'executing', step })
    }
    for (const step of verifySteps.filter((s) => !usedVerify.has(s.id))) {
      plan.push({ phase: 'verifying', step })
    }
    return plan
  }
  return [
    ...forwardSteps.map((step) => ({ phase: 'executing' as const, step })),
    ...verifySteps.map((step) => ({ phase: 'verifying' as const, step })),
  ]
}

export async function executeChangePlan(
  db: OpsDatabase,
  executor: RemoteToolExecutor | undefined,
  changeId: string,
  options: ChangeExecutionOptions = {},
): Promise<ChangeRow> {
  const change = getChange(db, changeId)
  if (!change) throw new RpcError('not_found', '变更不存在')
  if (!FORWARD_ALLOWED_FROM.includes(change.status)) {
    throw new RpcError('conflict', `当前状态 ${change.status} 不允许执行变更`)
  }

  const allSteps = listChangeSteps(db, change.id)
  const forwardSteps = allSteps.filter(isForwardStep)
  const verifySteps = allSteps.filter((step) => step.kind === 'verify')
  const rollbackSteps = allSteps.filter((step) => step.kind === 'rollback')

  if (forwardSteps.length === 0 && verifySteps.length === 0) {
    if (options.allowEmptyTransition) {
      return transitionChange(db, change.id, FORWARD_ALLOWED_FROM, 'executing') as ChangeRow
    }
    throw new RpcError('invalid_argument', '该变更没有可执行的正向或核验步骤')
  }

  if (!executor) {
    throw new RpcError('unavailable', '变更执行需要远端工具执行链路，当前进程未启用执行器')
  }

  // 先预检灾难级命令与审批状态，避免执行到一半才发现违规。
  for (const step of [...forwardSteps, ...verifySteps]) {
    assertNotCatastrophic(step, stepArguments(step))
    if (!step.approvalId) continue
    const approval = getApproval(db, step.approvalId)
    if (!approval || approval.status === 'rejected' || approval.status === 'expired') {
      const failed = updateChange(db, change.id, {
        status: 'failed',
        error: '变更步骤审批被拒绝或已过期',
        finishedAt: sqliteNow(),
      })
      return failed as ChangeRow
    }
    if (approval.status === 'pending') {
      throw new RpcError('conflict', `步骤「${step.summary || step.toolName}」仍在等待审批`)
    }
  }

  const lockKey = `ops_change:${change.id}`
  const lockOwner = randomUUID()
  if (!acquireResourceLock(db, lockKey, lockOwner, 600)) {
    throw new RpcError('conflict', '该变更正在执行中，请勿重复提交')
  }

  try {
    try {
      transitionChange(db, change.id, FORWARD_ALLOWED_FROM, 'executing', {
        error: null,
        startedAt: change.startedAt ?? sqliteNow(),
      })
    } catch (error) {
      throw new RpcError('conflict', error instanceof Error ? error.message : String(error))
    }

    const plan = buildExecutionPlan(forwardSteps, verifySteps)
    let currentPhase: 'executing' | 'verifying' = 'executing'

    for (const { phase, step } of plan) {
      const latest = getChange(db, change.id)
      if (latest?.status === 'cancelled') {
        return latest
      }
      if (step.status === 'succeeded') continue
      if (phase === 'executing' && step.approvalId) {
        const approval = getApproval(db, step.approvalId)
        if (approval?.status === 'executed') continue
      }
      if (phase !== currentPhase) {
        currentPhase = phase
        updateChange(db, change.id, { status: phase, error: null })
      }
      const args = stepArguments(step)
      updateChangeStep(db, step.id, { status: 'running', startedAt: sqliteNow(), error: null })
      const result = await executor.run(step.toolName, args, {
        workspaceId: change.workspaceId,
        approvalId: step.approvalId ?? null,
      })
      const safeOutput = redactText(result.content).slice(0, 4000)
      updateChangeStep(db, step.id, {
        status: result.ok ? 'succeeded' : 'failed',
        resultContent: safeOutput,
        error: result.ok ? null : safeOutput.slice(0, 2000),
        finishedAt: sqliteNow(),
      })
      if (result.ok) {
        if (phase === 'executing' && step.approvalId) markApprovalExecuted(db, step.approvalId)
      } else {
        const latestAfter = getChange(db, change.id)
        if (latestAfter?.status === 'cancelled') return latestAfter
        const unknown = isUnknownFailure(result.content)
        const nextStatus = unknown
          ? 'executing_unknown'
          : rollbackSteps.length > 0
            ? 'rollback_required'
            : 'failed'
        const label = phase === 'verifying' ? '核验步骤' : '步骤'
        const failed = updateChange(db, change.id, {
          status: nextStatus,
          error: `${label}「${step.summary || step.toolName}」执行失败：${safeOutput.slice(0, 500)}`,
          finishedAt: sqliteNow(),
        })
        return failed as ChangeRow
      }
    }

    const beforeFinish = getChange(db, change.id)
    if (beforeFinish?.status === 'cancelled') {
      return beforeFinish
    }

    const succeeded = updateChange(db, change.id, {
      status: 'succeeded',
      error: null,
      finishedAt: sqliteNow(),
    })
    return succeeded as ChangeRow
  } finally {
    releaseResourceLock(db, lockKey, lockOwner)
  }
}

export async function executeChangeRollbackPlan(
  db: OpsDatabase,
  executor: RemoteToolExecutor | undefined,
  changeId: string,
  options: ChangeExecutionOptions = {},
): Promise<ChangeRow> {
  const change = getChange(db, changeId)
  if (!change) throw new RpcError('not_found', '变更不存在')
  if (!ROLLBACK_ALLOWED_FROM.includes(change.status)) {
    throw new RpcError('conflict', `当前状态不允许执行回滚：${change.status}`)
  }

  const allSteps = listChangeSteps(db, change.id)
  const forwardSteps = allSteps.filter(isForwardStep)
  const steps = allSteps.filter((step) => step.kind === 'rollback')
  if (steps.length === 0) {
    if (options.allowEmptyTransition) {
      return transitionChange(db, change.id, ROLLBACK_ALLOWED_FROM, 'rolled_back') as ChangeRow
    }
    throw new RpcError('invalid_argument', '该变更没有回滚步骤')
  }
  if (!executor) {
    throw new RpcError(
      'unavailable',
      '回滚步骤需要远端工具执行链路，当前进程未启用执行器；未执行回滚',
    )
  }

  for (const step of steps) {
    assertNotCatastrophic(step, stepArguments(step))
    if (!step.approvalId) continue
    const approval = getApproval(db, step.approvalId)
    if (!approval || approval.status === 'rejected' || approval.status === 'expired') {
      const failed = updateChange(db, change.id, {
        status: 'failed',
        error: '回滚审批被拒绝或已过期',
        finishedAt: sqliteNow(),
      })
      return failed as ChangeRow
    }
    if (approval.status === 'pending') {
      throw new RpcError('conflict', `回滚步骤「${step.summary || step.toolName}」仍在等待审批`)
    }
  }

  const lockKey = `ops_change:${change.id}`
  const lockOwner = randomUUID()
  if (!acquireResourceLock(db, lockKey, lockOwner, 600)) {
    throw new RpcError('conflict', '该变更正在执行或回滚中，请勿重复提交')
  }

  try {
    updateChange(db, change.id, { status: 'rolling_back', error: null })

    // 多机批量变更场景下，仅回滚正向阶段实际触达过的主机，跳过从未执行变更的主机。
    const forwardHosts = new Set(forwardSteps.map((s) => s.host).filter(Boolean) as string[])
    const touchedHosts = new Set(
      forwardSteps
        .filter((s) => s.status === 'succeeded' || s.status === 'failed' || s.status === 'running')
        .map((s) => s.host)
        .filter(Boolean) as string[],
    )
    const restrictToTouchedHosts = forwardHosts.size > 1 && touchedHosts.size > 0

    const distinctRollbackHosts = new Set(steps.map((s) => s.host).filter(Boolean) as string[])
    const multiHostRollback = distinctRollbackHosts.size > 1
    const failedHosts = new Set<string>()
    const errors: string[] = []
    let hasUnknown = false

    for (const step of steps) {
      if (step.status === 'succeeded') continue
      if (restrictToTouchedHosts && step.host && !touchedHosts.has(step.host)) {
        updateChangeStep(db, step.id, {
          status: 'skipped',
          resultContent: '正向变更未触达该主机，跳过回滚',
          finishedAt: sqliteNow(),
        })
        continue
      }
      if (multiHostRollback && step.host && failedHosts.has(step.host)) {
        continue
      }
      if (step.approvalId) {
        const approval = getApproval(db, step.approvalId)
        if (approval?.status === 'executed') continue
      }
      const args = stepArguments(step)
      updateChangeStep(db, step.id, { status: 'running', startedAt: sqliteNow(), error: null })
      const result = await executor.run(step.toolName, args, {
        workspaceId: change.workspaceId,
        approvalId: step.approvalId ?? null,
      })
      const safeOutput = redactText(result.content).slice(0, 4000)
      updateChangeStep(db, step.id, {
        status: result.ok ? 'succeeded' : 'failed',
        resultContent: safeOutput,
        error: result.ok ? null : safeOutput.slice(0, 2000),
        finishedAt: sqliteNow(),
      })
      if (result.ok) {
        if (step.approvalId) markApprovalExecuted(db, step.approvalId)
      } else {
        if (isUnknownFailure(result.content)) hasUnknown = true
        errors.push(`「${step.summary || step.toolName}」：${safeOutput.slice(0, 300)}`)
        if (multiHostRollback && step.host) {
          failedHosts.add(step.host)
        } else {
          // 单主机回滚步骤存在顺序依赖，遇错即停；多主机场景继续回滚其余已触达主机。
          break
        }
      }
    }

    if (errors.length > 0) {
      const failed = updateChange(db, change.id, {
        status: hasUnknown ? 'executing_unknown' : 'failed',
        error: `回滚步骤执行失败：${errors.join('；')}`.slice(0, 1000),
        finishedAt: sqliteNow(),
      })
      return failed as ChangeRow
    }

    const done = updateChange(db, change.id, {
      status: 'rollback_verified',
      error: null,
      finishedAt: sqliteNow(),
    })
    return done as ChangeRow
  } finally {
    releaseResourceLock(db, lockKey, lockOwner)
  }
}
