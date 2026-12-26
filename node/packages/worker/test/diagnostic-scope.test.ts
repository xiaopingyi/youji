import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applySchema,
  cancelRun,
  createApproval,
  createRun,
  createServerTarget,
  createSession,
  decideApproval,
  finishRun,
  loadExtensionPayload,
  saveExtensionPayload,
  markApprovalExecuted,
  openDatabase,
  readSchemaFile,
  updateServerTarget,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import {
  DIAGNOSTIC_SCOPE_NAMESPACE,
  DIAGNOSTIC_SCOPE_TOOL,
  authorizeDiagnosticScope,
  diagnosticHostAllowed,
  diagnosticHostIdentityDigest,
  readDiagnosticScope,
} from '../src/diagnostic-scope'
import { opsApprovalReviewer } from '../src/ops-hooks'
import { taskHandlers } from '../src/tools/task'
import type { ToolDeps } from '../src/tools/types'

const handles: DatabaseHandle[] = []
const args = { hosts: ['b'], cloud_profiles: ['prod'], reason: '只读比较网络状态' }
function setup() {
  const handle = openDatabase(':memory:')
  handles.push(handle)
  applySchema(
    handle.sqlite,
    readSchemaFile(fileURLToPath(new URL('../../../../contracts/schema.sql', import.meta.url))),
  )
  const db = handle.db
  const session = createSession(db, { title: 'diagnostic', projectAliases: ['a'] })
  const run = createRun(db, { sessionId: session.id, question: '检查网络' })
  const a = createServerTarget(db, { alias: 'a', name: 'a', address: '10.0.0.1' })
  const b = createServerTarget(db, {
    alias: 'b',
    name: 'b',
    address: '10.0.0.2',
    identityFile: '/private/id_ed25519',
    passwordCiphertext: 'cipher-secret',
  })
  return { db, run, session, a, b }
}
function approval(db: OpsDatabase, runId: string, arguments_: Record<string, unknown> = args) {
  const row = createApproval(db, {
    runId,
    callId: randomUUID(),
    toolName: DIAGNOSTIC_SCOPE_TOOL.name,
    arguments: arguments_,
    summary: '只读诊断范围',
  })
  decideApproval(db, row.id, { decision: 'approved', decidedBy: 'test-user' })
  return row
}
afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
})

describe('run diagnostic scope', () => {
  it('工具明确声明需审批且不授权服务器写操作', () => {
    expect(DIAGNOSTIC_SCOPE_TOOL).toMatchObject({
      name: 'authorize_diagnostic_scope',
      always_ask: true,
      read_only: false,
    })
    expect(DIAGNOSTIC_SCOPE_TOOL.description).toContain('不授权任何服务器写操作')
  })

  it('没有批准记录或参数不绑定时不能通过 handler 写入范围', async () => {
    const { db, run } = setup()
    const handler = taskHandlers({ db } as ToolDeps)[DIAGNOSTIC_SCOPE_TOOL.name]!
    expect(
      (await handler(DIAGNOSTIC_SCOPE_TOOL, args, { runId: run.id, approvalId: null, mcp: null }))
        .isError,
    ).toBe(true)
    const pending = createApproval(db, {
      runId: run.id,
      callId: 'pending',
      toolName: DIAGNOSTIC_SCOPE_TOOL.name,
      arguments: args,
      summary: 'pending',
    })
    expect(authorizeDiagnosticScope(db, run.id, pending.id, args).isError).toBe(true)
    decideApproval(db, pending.id, { decision: 'rejected', decidedBy: 'test' })
    expect(authorizeDiagnosticScope(db, run.id, pending.id, args).isError).toBe(true)
    const allowed = approval(db, run.id)
    expect(
      authorizeDiagnosticScope(db, run.id, allowed.id, { ...args, hosts: ['a'] }).isError,
    ).toBe(true)
    expect(
      authorizeDiagnosticScope(db, run.id, allowed.id, { ...args, reason: '修改原因' }).isError,
    ).toBe(true)
    const next = createRun(db, { sessionId: run.sessionId, question: '另一运行' })
    expect(authorizeDiagnosticScope(db, next.id, allowed.id, args).isError).toBe(true)
    const otherTool = createApproval(db, {
      runId: run.id,
      callId: 'wrong-tool',
      toolName: 'update_plan',
      arguments: args,
      summary: 'wrong',
    })
    decideApproval(db, otherTool.id, { decision: 'approved', decidedBy: 'test' })
    expect(authorizeDiagnosticScope(db, run.id, otherTool.id, args).isError).toBe(true)
    expect(readDiagnosticScope(db, run.id)).toEqual({ hosts: [], cloud_profiles: [] })
  })

  it('all_hosts 一次覆盖全部已启用服务器，禁用主机不进入范围', () => {
    const { db, run } = setup()
    createServerTarget(db, { alias: 'c', name: 'c', address: '10.0.0.3' })
    const disabled = createServerTarget(db, {
      alias: 'd',
      name: 'd',
      address: '10.0.0.4',
    })
    updateServerTarget(db, disabled.id, { enabled: false })
    const allArgs = {
      hosts: [],
      cloud_profiles: [],
      all_hosts: true,
      reason: '一次覆盖全部只读主机',
    }
    const row = approval(db, run.id, allArgs)
    expect(authorizeDiagnosticScope(db, run.id, row.id, allArgs).isError).not.toBe(true)
    const scope = readDiagnosticScope(db, run.id)
    expect(scope.hosts.map((host) => host.alias).sort()).toEqual(['a', 'b', 'c'])
    expect(diagnosticHostAllowed(db, run.id, 'a')).toBe(true)
    expect(diagnosticHostAllowed(db, run.id, 'c')).toBe(true)
    expect(diagnosticHostAllowed(db, run.id, 'd')).toBe(false)
  })

  it('审批摘要把跨范围调用标记为只读范围扩展', async () => {
    const { db, run, session } = setup()
    const review = await opsApprovalReviewer({
      db,
      sessionId: session.id,
      runId: run.id,
      model: null,
      modelName: 'test',
      pending: {
        toolName: 'run_command',
        arguments: { host: 'b', command: 'uptime' },
        code: 'host_outside_selection',
        reason: '需要访问 b',
        callId: 'call-b',
      },
    } as never)
    expect(review.summary).toContain('本运行只读范围扩展：b')
    expect(review.summary).toContain('不含写操作')
    expect(review.eventFields).toMatchObject({
      diagnostic_scope: true,
      diagnostic_scope_extension: true,
      risk_level: 'low',
    })
  })

  it('已在只读范围的主机被未证明命令命中时不再显示为范围扩展', async () => {
    const { db, run, session } = setup()
    const scopeArgs = { hosts: ['b'], cloud_profiles: [], reason: '只读范围' }
    const row = approval(db, run.id, scopeArgs)
    expect(authorizeDiagnosticScope(db, run.id, row.id, scopeArgs).isError).not.toBe(true)
    const review = await opsApprovalReviewer({
      db,
      sessionId: session.id,
      runId: run.id,
      model: null,
      modelName: 'test',
      pending: {
        toolName: 'run_shell',
        arguments: { host: 'b', command: 'bash -c true' },
        code: 'host_outside_selection',
        reason: '需要访问 b',
        callId: 'call-b',
      },
    } as never)
    expect(review.summary).toContain('已在本运行只读范围')
    expect(review.eventFields?.diagnostic_scope_extension).toBeUndefined()
  })

  it('all_hosts 的审批摘要列出全部已启用服务器', async () => {
    const { db, run, session } = setup()
    const review = await opsApprovalReviewer({
      db,
      sessionId: session.id,
      runId: run.id,
      model: null,
      modelName: 'test',
      pending: {
        toolName: DIAGNOSTIC_SCOPE_TOOL.name,
        arguments: {
          hosts: [],
          cloud_profiles: [],
          all_hosts: true,
          reason: '一次覆盖全部只读主机',
        },
        code: 'scope_approval',
        reason: '只读范围审批',
        callId: 'call-scope',
      },
    } as never)
    expect(review.summary).toContain('本任务只读诊断范围：a、b')
    expect(review.summary).toContain('全部已启用服务器')
    expect(review.eventFields).toMatchObject({
      diagnostic_scope: true,
      risk_label: '全部只读范围',
    })
  })

  it('approved/executed 可经 handler 授权并重复复用，仅保存摘要不保存凭据', async () => {
    const { db, run, b } = setup()
    const row = approval(db, run.id)
    const handler = taskHandlers({ db } as ToolDeps)[DIAGNOSTIC_SCOPE_TOOL.name]!
    expect(
      (await handler(DIAGNOSTIC_SCOPE_TOOL, args, { runId: run.id, approvalId: row.id, mcp: null }))
        .isError,
    ).not.toBe(true)
    markApprovalExecuted(db, row.id)
    expect(authorizeDiagnosticScope(db, run.id, row.id, args).isError).not.toBe(true)
    const scope = readDiagnosticScope(db, run.id)
    expect(scope.hosts).toHaveLength(1)
    expect(scope.cloud_profiles).toEqual(['prod'])
    expect(diagnosticHostAllowed(db, run.id, b.alias)).toBe(true)
    expect(diagnosticHostAllowed(db, run.id, b.id)).toBe(true)
    expect(diagnosticHostAllowed(db, run.id, b.address!)).toBe(true)
    const stored = JSON.stringify(
      loadExtensionPayload(db, 'runs', run.id, DIAGNOSTIC_SCOPE_NAMESPACE),
    )
    expect(stored).not.toContain('cipher-secret')
    expect(stored).not.toContain('/private/id_ed25519')
    expect(stored).toContain('"read_only":true')
  })

  it.each([
    { hosts: [], cloud_profiles: [] },
    { hosts: ['missing'], cloud_profiles: [] },
    { hosts: ['10.0.0.2'], cloud_profiles: [] },
    { hosts: ['b', 'b'], cloud_profiles: [] },
    { hosts: ['b'], cloud_profiles: ['1', '2', '3', '4', '5', '6'] },
    { hosts: ['1', '2', '3', '4', '5', '6'], cloud_profiles: [] },
    { hosts: [42], cloud_profiles: [] },
    { hosts: ['b'], cloud_profiles: [''] },
    { hosts: ['b'], cloud_profiles: [], reason: '' },
    { hosts: ['b'], cloud_profiles: [], raw_key: true },
  ])('非法范围整体拒绝且不写入：%j', (invalid) => {
    const { db, run } = setup()
    const input = { reason: '检查', ...invalid }
    const row = approval(db, run.id, input)
    expect(authorizeDiagnosticScope(db, run.id, row.id, input).isError).toBe(true)
    expect(readDiagnosticScope(db, run.id).hosts).toEqual([])
  })

  it('hosts 或 profiles 可单独授权，重复批准合并本运行范围', () => {
    const { db, run } = setup()
    for (const input of [
      { hosts: [], cloud_profiles: ['prod'], reason: '云查询' },
      { hosts: ['b'], cloud_profiles: [], reason: '来源' },
    ]) {
      const row = approval(db, run.id, input)
      expect(authorizeDiagnosticScope(db, run.id, row.id, input).isError).not.toBe(true)
    }
    expect(readDiagnosticScope(db, run.id)).toMatchObject({
      hosts: [{ alias: 'b' }],
      cloud_profiles: ['prod'],
    })
  })

  it.each([
    { address: '10.0.0.3' },
    { sshPort: 2222 },
    { sshUser: 'root' },
    { identityFile: '/private/new-key' },
    { alias: 'renamed' },
    { authMethod: 'password' },
    { enabled: false },
  ])('服务器身份变更失效：%j', (patch) => {
    const { db, run, b } = setup()
    const row = approval(db, run.id)
    authorizeDiagnosticScope(db, run.id, row.id, args)
    updateServerTarget(db, b.id, patch)
    expect(diagnosticHostAllowed(db, run.id, 'b')).toBe(false)
    expect(readDiagnosticScope(db, run.id).hosts).toEqual([])
    expect(authorizeDiagnosticScope(db, run.id, row.id, args).isError).toBe(true)
  })

  it('跳板配置摘要变化也使目标授权失效，展示名变化不影响身份', () => {
    const { db, run, a, b } = setup()
    updateServerTarget(db, b.id, { jumpTargetId: a.id })
    const row = approval(db, run.id)
    authorizeDiagnosticScope(db, run.id, row.id, args)
    updateServerTarget(db, b.id, { name: '新展示名' })
    expect(diagnosticHostAllowed(db, run.id, 'b')).toBe(true)
    updateServerTarget(db, a.id, { sshPort: 2022 })
    expect(diagnosticHostAllowed(db, run.id, 'b')).toBe(false)
    expect(diagnosticHostIdentityDigest(b)).toMatch(/^[a-f0-9]{64}$/)
  })

  it.each(['succeeded', 'failed'])('终态 %s 不再提供运行授权', (status) => {
    const { db, run } = setup()
    const row = approval(db, run.id)
    authorizeDiagnosticScope(db, run.id, row.id, args)
    finishRun(db, run.id, { status })
    expect(readDiagnosticScope(db, run.id)).toEqual({ hosts: [], cloud_profiles: [] })
    expect(authorizeDiagnosticScope(db, run.id, row.id, args).isError).toBe(true)
  })

  it('子运行不会读取自身扩展中的扩写范围', () => {
    const { db, run, a, session } = setup()
    const row = approval(db, run.id)
    authorizeDiagnosticScope(db, run.id, row.id, args)
    const child = createRun(db, { sessionId: session.id, question: '子任务', parentRunId: run.id })
    saveExtensionPayload(db, 'runs', child.id, DIAGNOSTIC_SCOPE_NAMESPACE, {
      read_only: true,
      hosts: [{ id: a.id, alias: a.alias, identityDigest: diagnosticHostIdentityDigest(a) }],
      cloud_profiles: ['admin'],
    })
    expect(readDiagnosticScope(db, child.id).hosts.map((item) => item.alias)).toEqual(['b'])
    expect(readDiagnosticScope(db, child.id).cloud_profiles).toEqual(['prod'])
  })

  it('同会话新运行不继承；子运行向上读取但不能扩写；取消立即失效', () => {
    const { db, run, session } = setup()
    const row = approval(db, run.id)
    authorizeDiagnosticScope(db, run.id, row.id, args)
    const next = createRun(db, { sessionId: session.id, question: '新的诊断' })
    expect(readDiagnosticScope(db, next.id)).toEqual({ hosts: [], cloud_profiles: [] })
    const child = createRun(db, {
      sessionId: session.id,
      question: '子任务',
      parentRunId: run.id,
      readOnly: true,
    })
    const grandchild = createRun(db, {
      sessionId: session.id,
      question: '孙任务',
      parentRunId: child.id,
      readOnly: true,
    })
    expect(diagnosticHostAllowed(db, grandchild.id, 'b')).toBe(true)
    const childApproval = approval(db, child.id)
    expect(authorizeDiagnosticScope(db, child.id, childApproval.id, args).isError).toBe(true)
    expect(loadExtensionPayload(db, 'runs', child.id, DIAGNOSTIC_SCOPE_NAMESPACE)).toEqual({})
    cancelRun(db, run.id)
    expect(readDiagnosticScope(db, run.id).hosts).toEqual([])
    expect(readDiagnosticScope(db, grandchild.id).cloud_profiles).toEqual([])
    expect(authorizeDiagnosticScope(db, run.id, row.id, args).isError).toBe(true)
  })
})
