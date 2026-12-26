import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createApproval,
  createChange,
  createRemediationPolicy,
  createRun,
  createSession,
  createWorkspace,
  getChange,
  getRemediationPolicy,
  listChangeSteps,
  openDatabase,
  readSchemaFile,
  recoverInterruptedChanges,
  transitionChange,
  updateChange,
  updateChangeStep,
  type AlertRow,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { executeChangePlan, executeChangeRollbackPlan } from '../src/services/ops-change-executor'
import { triggerAutoRemediationForAlert } from '../src/services/ops-remediation-runner'
import type { RemoteToolExecutor } from '../src/services/remote-executor'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setupDb() {
  const dir = mkdtempSync(join(tmpdir(), 'ops-change-exec-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const db: OpsDatabase = handle.db
  const workspace = createWorkspace(db, { name: '生产项目', folders: [] })
  return { db, workspace }
}

function mockExecutor(
  handler: (tool: string, args: Record<string, unknown>) => { ok: boolean; content: string },
): {
  executor: RemoteToolExecutor
  calls: Array<{ tool: string; args: Record<string, unknown> }>
} {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
  const executor: RemoteToolExecutor = {
    backupFor: async () => ({}) as never,
    resolveServer: () => null,
    exec: async () => ({ stdout: '', stderr: '', code: 0 }),
    run: async (tool, args) => {
      calls.push({ tool, args })
      return handler(tool, args)
    },
    close: async () => {},
  }
  return { executor, calls }
}

function sampleAlert(workspaceId: string, overrides: Partial<AlertRow> = {}): AlertRow {
  return {
    id: 'alert-1',
    workspaceId,
    serverId: 'web-1',
    ruleId: 'rule-cpu',
    metric: 'service_down',
    dimensions: {},
    fingerprint: 'fp-1',
    severity: 'critical',
    value: 1,
    threshold: 0,
    conditionState: 'firing',
    workflowState: 'open',
    firstFiredAt: '2026-11-24 10:00:00',
    lastFiredAt: '2026-11-24 10:00:00',
    resolvedAt: null,
    acknowledgedAt: null,
    acknowledgedBy: null,
    lastNotifiedAt: null,
    notificationCount: 0,
    escalationLevel: 0,
    lastEscalatedAt: null,
    createdAt: '2026-11-24 10:00:00',
    updatedAt: '2026-11-24 10:00:00',
    ...overrides,
  } as AlertRow
}

describe('ops-change-executor', () => {
  it('executes forward and verify steps in order and redacts secrets', async () => {
    const { db, workspace } = setupDb()
    const change = createChange(db, {
      workspaceId: workspace.id,
      title: '重启 Nginx 并核验',
      status: 'approved',
      steps: [
        {
          kind: 'forward',
          toolName: 'restart_service',
          arguments: { service: 'nginx' },
          host: 'web-1',
          summary: '重启 nginx',
        },
        {
          kind: 'verify',
          toolName: 'check_service_status',
          arguments: { service: 'nginx' },
          host: 'web-1',
          summary: '核验 nginx',
          readOnly: true,
        },
      ],
    })

    const { executor, calls } = mockExecutor((tool) => ({
      ok: true,
      content: tool === 'restart_service' ? 'restarted DB_PASSWORD=SuperSecret123' : 'active (running)',
    }))

    const done = await executeChangePlan(db, executor, change.id)
    expect(done.status).toBe('succeeded')
    expect(calls).toEqual([
      { tool: 'restart_service', args: { service: 'nginx', host: 'web-1' } },
      { tool: 'check_service_status', args: { service: 'nginx', host: 'web-1' } },
    ])
    const steps = listChangeSteps(db, change.id)
    expect(steps[0]?.status).toBe('succeeded')
    expect(steps[0]?.resultContent).not.toContain('SuperSecret123')
    expect(steps[1]?.status).toBe('succeeded')
  })

  it('marks rollback_required on verify failure and runs rollback steps to rollback_verified', async () => {
    const { db, workspace } = setupDb()
    const change = createChange(db, {
      workspaceId: workspace.id,
      title: '写配置并核验',
      status: 'approved',
      steps: [
        { kind: 'forward', toolName: 'remote_file_write', arguments: { host: 'web-1', path: '/etc/a.conf', content: 'v2' }, summary: '写入新配置' },
        { kind: 'verify', toolName: 'check_service_status', arguments: { host: 'web-1', service: 'app' }, summary: '核验服务', readOnly: true },
        { kind: 'rollback', toolName: 'file_backup_restore', arguments: { host: 'web-1', backup_id: 'b-1' }, summary: '恢复备份' },
      ],
    })
    const { executor, calls } = mockExecutor((tool) =>
      tool === 'check_service_status'
        ? { ok: false, content: 'inactive (dead)' }
        : { ok: true, content: 'ok' },
    )

    const failed = await executeChangePlan(db, executor, change.id)
    expect(failed.status).toBe('rollback_required')

    transitionChange(db, change.id, ['rollback_required'], 'rolling_back')
    const rolled = await executeChangeRollbackPlan(db, executor, change.id)
    expect(rolled.status).toBe('rollback_verified')
    expect(calls.map((c) => c.tool)).toEqual([
      'remote_file_write',
      'check_service_status',
      'file_backup_restore',
    ])
  })

  it('blocks catastrophic shell commands before execution', async () => {
    const { db, workspace } = setupDb()
    const change = createChange(db, {
      workspaceId: workspace.id,
      title: '危险脚本',
      status: 'approved',
      steps: [
        { kind: 'forward', toolName: 'run_shell', arguments: { host: 'web-1', command: 'rm -rf /' }, summary: '删库' },
      ],
    })
    const { executor, calls } = mockExecutor(() => ({ ok: true, content: 'ok' }))
    await expect(executeChangePlan(db, executor, change.id)).rejects.toMatchObject({
      code: 'permission_denied',
    })
    expect(calls).toHaveLength(0)
  })
})

describe('ops-remediation-runner', () => {
  it('honors dryRun and awaiting_approval without touching remote hosts', async () => {
    const { db, workspace } = setupDb()
    createRemediationPolicy(db, {
      workspaceId: workspace.id,
      name: '演练策略',
      metric: 'service_down',
      toolName: 'restart_service',
      arguments: { service: 'nginx' },
      dryRun: true,
      autoApprove: true,
    })
    createRemediationPolicy(db, {
      workspaceId: workspace.id,
      name: '人工审批策略',
      metric: 'service_down',
      toolName: 'restart_service',
      arguments: { service: 'nginx' },
      dryRun: false,
      autoApprove: false,
    })
    const { executor, calls } = mockExecutor(() => ({ ok: true, content: 'ok' }))

    const outcomes = await triggerAutoRemediationForAlert(db, executor, sampleAlert(workspace.id), {
      now: new Date('2026-11-24T10:00:00Z'),
    })
    expect(calls).toHaveLength(0)
    expect(outcomes.map((o) => o.action).sort()).toEqual(['awaiting_approval', 'dry_run'])
    for (const outcome of outcomes) {
      expect(getChange(db, outcome.changeId!)).not.toBeNull()
    }
  })

  it('executes auto-approved policy, enforces cooldown, auto-rollbacks on failure, and trips circuit breaker after 3 failures', async () => {
    const { db, workspace } = setupDb()
    const policy = createRemediationPolicy(db, {
      workspaceId: workspace.id,
      name: '自动重启并核验',
      metric: 'service_down',
      toolName: 'restart_service',
      arguments: { service: 'app' },
      verifyToolName: 'check_service_status',
      verifyArguments: { service: 'app' },
      rollbackToolName: 'run_shell',
      rollbackArguments: { command: 'systemctl start app-fallback' },
      dryRun: false,
      autoApprove: true,
      cooldownMinutes: 10,
      maxAttemptsPerHour: 10,
    })

    // 第 1 次成功
    const okExec = mockExecutor(() => ({ ok: true, content: 'ok' }))
    const first = await triggerAutoRemediationForAlert(db, okExec.executor, sampleAlert(workspace.id), {
      now: new Date('2026-11-24T10:00:00Z'),
    })
    expect(first[0]?.action).toBe('executed')
    expect(okExec.calls.map((c) => c.tool)).toEqual(['restart_service', 'check_service_status'])

    // 冷却期内被跳过
    const cooled = await triggerAutoRemediationForAlert(db, okExec.executor, sampleAlert(workspace.id), {
      now: new Date('2026-11-24T10:05:00Z'),
    })
    expect(cooled[0]?.action).toBe('skipped')

    // 连续失败 3 次（每次核验失败 → 自动触发回滚）→ 第 3 次触发熔断
    const failVerifyExec = mockExecutor((tool) =>
      tool === 'check_service_status'
        ? { ok: false, content: 'still down' }
        : { ok: true, content: 'ok' },
    )
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const res = await triggerAutoRemediationForAlert(
        db,
        failVerifyExec.executor,
        sampleAlert(workspace.id),
        { now: new Date(`2026-11-24T${10 + attempt}:00:00Z`) },
      )
      expect(res[0]?.action).toBe('rolled_back')
    }

    const tripped = getRemediationPolicy(db, policy.id)
    expect(tripped?.enabled).toBe(false)
    expect(tripped?.consecutiveFailures).toBe(3)
    expect(tripped?.disabledReason).toContain('熔断')
  })

  it('回滚强制拦截 pending 审批，且多机变更按主机金丝雀执行并仅回滚已触达主机', async () => {
    const { db, workspace } = setupDb()
    const session = createSession(db, { workspaceId: workspace.id, title: 'rollback-gate' })
    const run = createRun(db, { sessionId: session.id, question: 'rollback' })
    const pendingApproval = createApproval(db, {
      runId: run.id,
      sessionId: session.id,
      callId: 'call-rb-1',
      toolName: 'run_shell',
      arguments: { command: 'echo rb' },
      summary: 'rollback',
    })

    const guarded = createChange(db, {
      workspaceId: workspace.id,
      title: '待审批回滚保护',
      status: 'awaiting_rollback_approval',
      steps: [
        {
          kind: 'rollback',
          toolName: 'run_shell',
          arguments: { command: 'echo rb' },
          summary: '回滚',
          host: 'h1',
        },
      ],
    })
    const rbStep = listChangeSteps(db, guarded.id)[0]!
    updateChangeStep(db, rbStep.id, { approvalId: pendingApproval.id })
    const noopExec = mockExecutor(() => ({ ok: true, content: 'ok' }))
    await expect(
      executeChangeRollbackPlan(db, noopExec.executor, guarded.id),
    ).rejects.toThrow(/等待审批/)
    expect(noopExec.calls).toHaveLength(0)

    // 多机批量变更：h1 forward -> h1 verify -> h2 forward (失败) -> 不触达 h3；回滚只回滚 h1/h2，跳过 h3
    const batch = createChange(db, {
      workspaceId: workspace.id,
      title: '三机金丝雀发布',
      status: 'approved',
      steps: [
        { kind: 'forward', toolName: 'run_shell', arguments: { command: 'deploy h1' }, summary: 'f-h1', host: 'h1' },
        { kind: 'forward', toolName: 'run_shell', arguments: { command: 'deploy h2' }, summary: 'f-h2', host: 'h2' },
        { kind: 'forward', toolName: 'run_shell', arguments: { command: 'deploy h3' }, summary: 'f-h3', host: 'h3' },
        { kind: 'verify', toolName: 'run_shell', arguments: { command: 'check h1' }, summary: 'v-h1', host: 'h1' },
        { kind: 'verify', toolName: 'run_shell', arguments: { command: 'check h2' }, summary: 'v-h2', host: 'h2' },
        { kind: 'verify', toolName: 'run_shell', arguments: { command: 'check h3' }, summary: 'v-h3', host: 'h3' },
        { kind: 'rollback', toolName: 'run_shell', arguments: { command: 'rb h1' }, summary: 'rb-h1', host: 'h1' },
        { kind: 'rollback', toolName: 'run_shell', arguments: { command: 'rb h2' }, summary: 'rb-h2', host: 'h2' },
        { kind: 'rollback', toolName: 'run_shell', arguments: { command: 'rb h3' }, summary: 'rb-h3', host: 'h3' },
      ],
    })
    const batchExec = mockExecutor((_tool, args) => {
      const cmd = String(args.command ?? '')
      if (cmd === 'deploy h2') return { ok: false, content: 'h2 failed' }
      return { ok: true, content: 'ok' }
    })
    const failed = await executeChangePlan(db, batchExec.executor, batch.id)
    expect(failed.status).toBe('rollback_required')
    expect(batchExec.calls.map((c) => c.args.command)).toEqual([
      'deploy h1',
      'check h1',
      'deploy h2',
    ])

    updateChange(db, batch.id, { status: 'rolling_back' })
    const rbExec = mockExecutor(() => ({ ok: true, content: 'rolled back' }))
    const rolled = await executeChangeRollbackPlan(db, rbExec.executor, batch.id)
    expect(rolled.status).toBe('rollback_verified')
    expect(rbExec.calls.map((c) => c.args.command)).toEqual(['rb h1', 'rb h2'])
  })

  it('执行中途取消不覆写为 succeeded，且重启恢复能解救卡死变更', async () => {
    const { db, workspace } = setupDb()
    const change = createChange(db, {
      workspaceId: workspace.id,
      title: '中途取消测试',
      status: 'approved',
      steps: [
        { kind: 'forward', toolName: 'run_shell', arguments: { command: 'step1' }, summary: 's1', host: 'h1' },
        { kind: 'forward', toolName: 'run_shell', arguments: { command: 'step2' }, summary: 's2', host: 'h1' },
      ],
    })
    const cancelExec = mockExecutor((_tool, args) => {
      if (args.command === 'step1') {
        updateChange(db, change.id, { status: 'cancelled' })
      }
      return { ok: true, content: 'ok' }
    })
    const done = await executeChangePlan(db, cancelExec.executor, change.id)
    expect(done.status).toBe('cancelled')
    expect(cancelExec.calls.map((c) => c.args.command)).toEqual(['step1'])

    // 模拟崩溃卡死在 executing
    const stuck = createChange(db, {
      workspaceId: workspace.id,
      title: '崩溃卡死变更',
      status: 'executing',
      steps: [
        { kind: 'forward', toolName: 'run_shell', arguments: { command: 'echo 1' }, summary: 's1', host: 'h1', status: 'running' },
      ],
    })
    expect(recoverInterruptedChanges(db)).toBe(1)
    expect(getChange(db, stuck.id)?.status).toBe('executing_unknown')
    expect(listChangeSteps(db, stuck.id)[0]?.status).toBe('pending')
  })
})
