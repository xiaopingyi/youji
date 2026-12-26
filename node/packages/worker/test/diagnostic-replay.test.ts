import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applySchema,
  createApproval,
  createRun,
  createServerTarget,
  createSession,
  decideApproval,
  getApproval,
  getRun,
  listApprovals,
  listRunEvents,
  loadExtensionPayload,
  openDatabase,
  readSchemaFile,
  saveExtensionPayload,
  updateServerTarget,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import type { ChatRequest, ChatResponse, ToolExecution } from '@ops-agent/core-agent'
import { REMOTE_AGENT_TOOLS } from '@ops-agent/core-app'
import type { ToolHandler } from '../src/tools/types'
import {
  DIAGNOSTIC_SCOPE_NAMESPACE,
  diagnosticHostIdentityDigest,
  authorizeDiagnosticScope,
} from '../src/diagnostic-scope'
import { DIAGNOSTIC_TOOLS } from '../src/tools/diagnostics'
import { buildRunRuntime } from '../src/runtime'
import { createDiagnosticRuntime } from '../src/diagnostic-runtime'

vi.mock('../src/host-scope', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/host-scope')>()
  return {
    ...original,
    sshConfigAddress: (alias: string) => (alias === 'xinjiapo-ssh' ? '192.0.2.1' : undefined),
  }
})

const diagnostics = vi.hoisted(() => ({
  digest: vi.fn<() => Promise<string>>(),
  execute: vi.fn<ToolHandler>(),
}))

vi.mock('../src/tools/diagnostics', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/tools/diagnostics')>()
  return {
    ...original,
    diagnosticConfigDigest: diagnostics.digest,
    diagnosticHandlers: () =>
      Object.fromEntries(original.DIAGNOSTIC_TOOLS.map((tool) => [tool.name, diagnostics.execute])),
  }
})

const handles: DatabaseHandle[] = []
let callSequence = 0

beforeEach(() => {
  callSequence = 0
  diagnostics.digest.mockReset().mockResolvedValue('isolated-config')
  diagnostics.execute.mockReset().mockImplementation(async (_tool, args) => ({
    content: JSON.stringify({
      executed: true,
      ok: true,
      complete: true,
      status: 'succeeded',
      source: args.source_host ?? 'local',
      target: args.target ?? args.host ?? args.profile,
      data: { simulated: true },
      observed_at: '2026-11-20T00:00:00Z',
    }),
  }))
})

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
})

function setup(
  aliases: string[],
  permissionMode = 'full',
  question = '使用OCI排查xinjiapo SSH连不上，但1panel仍可访问',
) {
  const handle = openDatabase(':memory:')
  handles.push(handle)
  applySchema(
    handle.sqlite,
    readSchemaFile(fileURLToPath(new URL('../../../../contracts/schema.sql', import.meta.url))),
  )
  const db = handle.db
  const target = createServerTarget(db, {
    alias: 'xinjiapo',
    name: 'target',
    address: '192.0.2.1',
    configAlias: 'xinjiapo-ssh',
  })
  const source = createServerTarget(db, {
    alias: 'xinjiapo2',
    name: 'source',
    address: '192.0.2.2',
  })
  const session = createSession(db, {
    title: 'SSH诊断回放',
    permissionMode,
    projectAliases: aliases,
    shareMemory: false,
  })
  const run = createRun(db, {
    sessionId: session.id,
    question,
  })
  return { db, run, target, source, sqlite: handle.sqlite }
}

function response(
  toolCalls: Array<{ name: string; arguments: Record<string, unknown> }>,
): ChatResponse {
  return {
    content: null,
    toolCalls: toolCalls.map((call) => ({ ...call, id: `c${++callSequence}-${call.name}` })),
    usage: { inputTokens: 10, outputTokens: 5 },
  }
}

function answer(content = '完成只读检查。'): ChatResponse {
  return { content, toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 } }
}

function scriptedModel(script: ChatResponse[]) {
  const requests: ChatRequest[] = []
  const chat = vi.fn(async (request: ChatRequest) => {
    requests.push(structuredClone(request))
    const next = script.shift()
    if (!next) throw new Error('模型脚本已耗尽，禁止额外规划或重试')
    return next
  })
  return { model: { chat }, requests }
}

const noSsh = () =>
  vi.fn(async () => {
    throw new Error('禁止真实SSH')
  })

const scopeRequest = () =>
  response([
    {
      name: 'authorize_diagnostic_scope',
      arguments: {
        hosts: ['xinjiapo2'],
        cloud_profiles: [],
        reason: '使用境外来源及跳板只读验证',
      },
    },
  ])

function observation(
  status: string,
  data: unknown,
  patch: Record<string, unknown> = {},
): ToolExecution {
  return {
    content: JSON.stringify({
      executed: true,
      ok: status === 'succeeded',
      complete: true,
      status,
      source: 'local',
      target: 'xinjiapo',
      data,
      ...patch,
    }),
    isError: status !== 'succeeded',
  }
}

function pathEvidence(
  runtime: ReturnType<typeof createDiagnosticRuntime>,
  runId: string,
  source = 'xinjiapo2',
) {
  runtime.after(
    runId,
    'network_probe',
    { target: 'xinjiapo', ports: [22] },
    observation(
      'timeout',
      { address: '192.0.2.1', ports: [{ port: 22, status: 'timeout' }] },
      { complete: false },
    ),
  )
  runtime.after(
    runId,
    'network_probe',
    { target: 'xinjiapo', source_host: source, ports: [22] },
    observation('succeeded', { ports: [{ port: 22, status: 'open' }] }, { source }),
  )
  runtime.after(
    runId,
    'ssh_probe',
    { host: 'xinjiapo', jump_host: source },
    observation('succeeded', { identity_marker: true }),
  )
}

function hostEvidence(runtime: ReturnType<typeof createDiagnosticRuntime>, runId: string) {
  runtime.after(
    runId,
    'run_shell',
    { host: 'xinjiapo', command: 'sudo -n ufw status verbose' },
    { content: 'Status: active\nDefault: deny (incoming)', executed: true },
  )
  runtime.after(
    runId,
    'run_command',
    { host: 'xinjiapo', command: 'systemctl status 1panel --no-pager' },
    { content: '● 1panel.service\nLoaded: loaded\nActive: active (running)' },
  )
}

function cloudEvidence(
  runtime: ReturnType<typeof createDiagnosticRuntime>,
  runId: string,
  address = '192.0.2.1',
) {
  runtime.after(
    runId,
    'cloud_read',
    { profile: 'xinjiapo', action: 'vnic', resource_id: 'ocid1.vnic.test' },
    observation(
      'succeeded',
      {
        profile: 'xinjiapo',
        action: 'vnic',
        result: { id: 'ocid1.vnic.test', 'public-ip': address },
      },
      { target: 'xinjiapo' },
    ),
  )
}

describe('persistent diagnostic convergence', () => {
  it('metadata completes before approving an unverified cloud profile even when scope is requested first', async () => {
    const { db, run } = setup(['xinjiapo', 'xinjiapo2'])
    const config = response([{ name: 'read_connection_config', arguments: {} }])
    const premature = response([
      {
        name: 'authorize_diagnostic_scope',
        arguments: {
          hosts: ['xinjiapo', 'xinjiapo2'],
          cloud_profiles: ['DEFAULT'],
          reason: '尚未核实配置',
        },
      },
    ])
    const verified = response([
      {
        name: 'authorize_diagnostic_scope',
        arguments: {
          hosts: ['xinjiapo', 'xinjiapo2'],
          cloud_profiles: ['xinjiapo'],
          reason: '按配置核实目标范围',
        },
      },
    ])
    const { model, requests } = scriptedModel([
      { ...premature, toolCalls: [...premature.toolCalls, ...config.toolCalls] },
      verified,
      answer('已核实目标配置后继续'),
    ])
    const runtime = buildRunRuntime({ db, model, exec: noSsh() })
    expect(await runtime.execute(run.id)).toMatchObject({ status: 'waiting_approval' })
    const approvals = listApprovals(db, run.id)
    expect(approvals).toHaveLength(1)
    expect(approvals[0]?.arguments).toMatchObject({ cloud_profiles: ['xinjiapo'] })
    const events = listRunEvents(db, run.id)
    expect(
      events.some(
        (event) =>
          event.kind === 'tool_result' &&
          event.payload.id === premature.toolCalls[0]!.id &&
          String(event.payload.content).includes('read_connection_config') &&
          event.payload.executed !== true,
      ),
    ).toBe(true)
    expect(
      events.some(
        (event) =>
          event.kind === 'tool_result' &&
          event.payload.name === 'read_connection_config' &&
          event.payload.executed === true,
      ),
    ).toBe(true)
    expect(requests).toHaveLength(2)
    decideApproval(db, approvals[0]!.id, {
      decision: 'approved',
      decidedBy: 'test',
      leaseMinutes: 0,
    })
    expect(await runtime.resume(approvals[0]!.id)).toMatchObject({ status: 'succeeded' })
  })

  it.each([
    'bash: line 1: tcpdump: command not found',
    'timeout: failed to run command ‘tcpdump’: No such file or directory',
    '工具执行出错：命令失败（127）：tcpdump: command not found',
  ])('normalizes masked missing commands without changing raw output: %s', (content) => {
    const { db } = setup(['xinjiapo'])
    const runtime = createDiagnosticRuntime(db)
    const result = runtime.normalizeResult(
      'run_shell',
      { host: 'xinjiapo', command: 'timeout 5 tcpdump | tail -n 20' },
      { content },
    )
    expect(result).toEqual({ content, isError: true, errorCode: 'capability_unsupported' })
  })

  it.each([
    'sudo: a password is required',
    'nft: Operation not permitted',
    'iptables v1.8.7 (nf_tables): Could not fetch rule set generation id: Permission denied (you must be root)',
    '命令失败（2）：invalid option',
    '工具执行出错：命令失败（2）：invalid option',
  ])('normalizes explicit command failures: %s', (content) => {
    const { db } = setup(['xinjiapo'])
    expect(createDiagnosticRuntime(db).normalizeResult('run_command', {}, { content })).toEqual({
      content,
      isError: true,
      errorCode: 'command_failed',
    })
  })

  it.each([
    'Nov 20 sshd: error: timeout from client',
    'timeout=10 error_count=0',
    'Nov 20 bash: tcpdump: command not found',
  ])('does not reinterpret ordinary logs: %s', (content) => {
    const { db } = setup(['xinjiapo'])
    const original = { content, isError: false }
    expect(
      createDiagnosticRuntime(db).normalizeResult(
        'run_shell',
        { command: 'journalctl -u ssh' },
        original,
      ),
    ).toBe(original)
  })

  it('bare historical command errors in logs do not poison capability caches', () => {
    const { db, run } = setup(['xinjiapo'])
    const runtime = createDiagnosticRuntime(db)
    const args = { host: 'xinjiapo', command: 'cat /var/log/app.log' }
    const result = { content: 'bash: tcpdump: command not found', isError: false }
    expect(runtime.normalizeResult('run_shell', args, result)).toBe(result)
    runtime.after(run.id, 'run_shell', args, result)
    expect(
      runtime.before(run.id, 'run_shell', { host: 'xinjiapo', command: 'tcpdump -nn port 22' }),
    ).toBeNull()
  })

  it('explicit current target takes precedence over selected source ordering', () => {
    const { db, run } = setup(['xinjiapo2', 'xinjiapo'])
    const runtime = createDiagnosticRuntime(db)
    pathEvidence(runtime, run.id)
    hostEvidence(runtime, run.id)
    cloudEvidence(runtime, run.id)
    expect(runtime.completionHint(run.id)).toContain('目标 xinjiapo）')
  })

  it('requires real target host, labelled panel and associated cloud output before closing', () => {
    const { db, run } = setup(['xinjiapo', 'xinjiapo2'])
    const runtime = createDiagnosticRuntime(db)
    pathEvidence(runtime, run.id)
    expect(runtime.completionHint(run.id)).toBeUndefined()
    runtime.after(
      run.id,
      'run_shell',
      { host: 'xinjiapo', command: 'systemctl is-active 1panel' },
      { content: 'active' },
    )
    runtime.after(
      run.id,
      'run_shell',
      { host: 'xinjiapo', command: 'systemctl status 1panel' },
      { content: '1panel.service\nLoaded: not-found\nActive: inactive (dead)' },
    )
    cloudEvidence(runtime, run.id, '192.0.2.99')
    expect(runtime.completionHint(run.id)).toBeUndefined()
    runtime.after(
      run.id,
      'run_shell',
      { host: 'xinjiapo2', command: 'ufw status' },
      { content: 'Status: active' },
    )
    expect(runtime.completionHint(run.id)).toBeUndefined()
    hostEvidence(runtime, run.id)
    expect(runtime.completionHint(run.id)).toBeUndefined()
    cloudEvidence(runtime, run.id)
    expect(runtime.completionHint(run.id)).toContain('仅总结已有证据')
    const recovered = createDiagnosticRuntime(db)
    expect(recovered.completionHint(run.id)).toContain('未知必须明确标为未知')
    expect(
      loadExtensionPayload(db, 'runs', run.id, 'ops.diagnostic_context').target_facts,
    ).toMatchObject({
      local_tcp22_negative: true,
      ssh_succeeded: true,
      firewall: true,
      panel: true,
      cloud: true,
    })
  })

  it.each(['local-open', 'source-timeout', 'source-partial'])(
    'new conflicting %s observation revokes previous closure across recovery',
    (kind) => {
      const { db, run } = setup(['xinjiapo', 'xinjiapo2'])
      let runtime = createDiagnosticRuntime(db)
      pathEvidence(runtime, run.id)
      hostEvidence(runtime, run.id)
      cloudEvidence(runtime, run.id)
      expect(runtime.completionHint(run.id)).toBeDefined()
      runtime.after(
        run.id,
        'network_probe',
        {
          target: 'xinjiapo',
          ports: [22],
          ...(kind === 'local-open' ? {} : { source_host: 'xinjiapo2' }),
        },
        observation(
          kind === 'local-open' ? 'succeeded' : kind === 'source-partial' ? 'partial' : 'timeout',
          { ports: [{ port: 22, status: kind === 'source-timeout' ? 'timeout' : 'open' }] },
          {
            source: kind === 'local-open' ? 'local' : 'xinjiapo2',
            complete: kind === 'local-open',
          },
        ),
      )
      runtime = createDiagnosticRuntime(db)
      expect(runtime.completionHint(run.id)).toBeUndefined()
      pathEvidence(runtime, run.id)
      expect(runtime.completionHint(run.id)).toBeDefined()
    },
  )

  it.each(['local-transport', 'source-transport', 'ssh-auth'])(
    'new %s failure with no port details cannot reuse closure evidence',
    (kind) => {
      const { db, run } = setup(['xinjiapo', 'xinjiapo2'])
      const runtime = createDiagnosticRuntime(db)
      pathEvidence(runtime, run.id)
      hostEvidence(runtime, run.id)
      cloudEvidence(runtime, run.id)
      expect(runtime.completionHint(run.id)).toBeDefined()
      const ssh = kind === 'ssh-auth'
      runtime.after(
        run.id,
        ssh ? 'ssh_probe' : 'network_probe',
        {
          ...(ssh
            ? { host: 'xinjiapo', jump_host: 'xinjiapo2' }
            : { target: 'xinjiapo', ports: [22] }),
          ...(kind === 'source-transport' ? { source_host: 'xinjiapo2' } : {}),
        },
        observation(ssh ? 'auth_error' : 'transport_error', null, {
          complete: false,
          source: kind === 'source-transport' ? 'xinjiapo2' : 'local',
        }),
      )
      expect(createDiagnosticRuntime(db).completionHint(run.id)).toBeUndefined()
    },
  )

  it('SSH results from a mismatched source cannot restore revoked identity evidence', () => {
    const { db, run } = setup(['xinjiapo', 'xinjiapo2'])
    const runtime = createDiagnosticRuntime(db)
    pathEvidence(runtime, run.id)
    hostEvidence(runtime, run.id)
    cloudEvidence(runtime, run.id)
    runtime.after(
      run.id,
      'ssh_probe',
      { host: 'xinjiapo', jump_host: 'xinjiapo2' },
      observation('auth_error', null, { complete: false }),
    )
    expect(runtime.completionHint(run.id)).toBeUndefined()
    runtime.after(
      run.id,
      'ssh_probe',
      { host: 'xinjiapo', jump_host: 'xinjiapo2' },
      observation('succeeded', { identity_marker: true }, { source: 'xinjiapo2' }),
    )
    expect(createDiagnosticRuntime(db).completionHint(run.id)).toBeUndefined()
    runtime.after(
      run.id,
      'ssh_probe',
      { host: 'xinjiapo', jump_host: 'xinjiapo2' },
      observation('succeeded', { identity_marker: true }),
    )
    expect(runtime.completionHint(run.id)).toBeDefined()
  })

  it('failed source updates do not revoke independent sources or unexecuted observations', () => {
    const { db, run } = setup(['xinjiapo', 'xinjiapo2'])
    const source = createServerTarget(db, {
      alias: 'other-source',
      name: 'other-source',
      address: '192.0.2.3',
    })
    const args = { hosts: [source.alias], cloud_profiles: [], reason: '来源对照' }
    const approval = createApproval(db, {
      runId: run.id,
      callId: 'source-scope',
      toolName: 'authorize_diagnostic_scope',
      arguments: args,
      summary: 'source',
    })
    decideApproval(db, approval.id, { decision: 'approved', decidedBy: 'test' })
    expect(authorizeDiagnosticScope(db, run.id, approval.id, args).isError).not.toBe(true)
    const runtime = createDiagnosticRuntime(db)
    pathEvidence(runtime, run.id)
    pathEvidence(runtime, run.id, source.alias)
    hostEvidence(runtime, run.id)
    cloudEvidence(runtime, run.id)
    runtime.after(
      run.id,
      'network_probe',
      { target: 'xinjiapo', ports: [22], source_host: 'xinjiapo2' },
      observation(
        'timeout',
        { ports: [{ port: 22, status: 'timeout' }] },
        { source: 'xinjiapo2', complete: false },
      ),
    )
    expect(runtime.completionHint(run.id)).toBeDefined()
    runtime.after(
      run.id,
      'network_probe',
      { target: 'xinjiapo', ports: [22], source_host: source.alias },
      observation(
        'timeout',
        { ports: [{ port: 22, status: 'timeout' }] },
        { source: source.alias, executed: false, complete: false },
      ),
    )
    expect(runtime.completionHint(run.id)).toBeDefined()
    runtime.after(
      run.id,
      'network_probe',
      { target: 'xinjiapo', ports: [22], source_host: source.alias },
      observation(
        'timeout',
        { ports: [{ port: 22, status: 'timeout' }] },
        { source: source.alias, complete: false },
      ),
    )
    expect(runtime.completionHint(run.id)).toBeUndefined()
  })

  it.each(['unconfigured', 'xinjiapo', 'xinjiapo2'])(
    'wrong or unauthorized source %s cannot satisfy path comparison',
    (source) => {
      const { db, run } = setup(['xinjiapo'])
      const runtime = createDiagnosticRuntime(db)
      pathEvidence(runtime, run.id, source)
      hostEvidence(runtime, run.id)
      cloudEvidence(runtime, run.id)
      expect(runtime.completionHint(run.id)).toBeUndefined()
    },
  )

  it('rejects output with a different source/target and partial or unexecuted host facts', () => {
    const { db, run } = setup(['xinjiapo', 'xinjiapo2'])
    const runtime = createDiagnosticRuntime(db)
    runtime.after(
      run.id,
      'network_probe',
      { target: 'xinjiapo', ports: [22] },
      observation('timeout', { ports: [{ port: 22, status: 'timeout' }] }),
    )
    runtime.after(
      run.id,
      'network_probe',
      { target: 'xinjiapo', source_host: 'xinjiapo2', ports: [22] },
      observation('succeeded', { ports: [{ port: 22, status: 'open' }] }, { source: 'xinjiapo' }),
    )
    runtime.after(
      run.id,
      'network_probe',
      { target: 'xinjiapo', source_host: 'xinjiapo2', ports: [22] },
      observation(
        'succeeded',
        { ports: [{ port: 22, status: 'open' }] },
        { source: 'xinjiapo2', target: 'xinjiapo2' },
      ),
    )
    hostEvidence(runtime, run.id)
    cloudEvidence(runtime, run.id)
    expect(runtime.completionHint(run.id)).toBeUndefined()
    pathEvidence(runtime, run.id)
    const second = setup(['xinjiapo', 'xinjiapo2'])
    const other = createDiagnosticRuntime(second.db)
    pathEvidence(other, second.run.id)
    other.after(
      second.run.id,
      'run_shell',
      { host: 'xinjiapo', command: 'ufw status' },
      { content: '{"executed":true,"complete":false,"stdout":"Status: active"}' },
    )
    other.after(
      second.run.id,
      'run_shell',
      { host: 'xinjiapo', command: 'ufw status' },
      { content: 'Status: active', executed: false },
    )
    other.after(
      second.run.id,
      'run_shell',
      { host: 'xinjiapo', command: 'ufw status' },
      { content: 'null' },
    )
    expect(other.completionHint(second.run.id)).toBeUndefined()
    expect(
      loadExtensionPayload(second.db, 'runs', second.run.id, 'ops.diagnostic_context').target_facts,
    ).not.toHaveProperty('firewall')
  })

  it.each([
    '排查xinjiapo安全基线，SSH连不上',
    'Windows SSH连接失败',
    'K8s节点SSH连不上',
    '多主机SSH连接失败对比',
    '比较xinjiapo和xinjiapo2为何SSH连接失败',
    'xinjiapo和xinjiapo2 SSH连接失败',
    'xinjiapo and xinjiapo2 SSH connection failed',
    'xinjiapo与xinjiapo2分别为什么SSH连接失败',
    'Compare xinjiapo and xinjiapo2 SSH connection failed',
    '对比192.0.2.1和192.0.2.2 SSH连接失败',
    '检查xinjiapo主机安全和1panel服务',
    '检查磁盘容量',
    'SSH连不上，帮我修复并重启后验证',
    'SSH连不上，先诊断。然后修改配置并验证',
    'Please fix SSH connection failed',
    '抓包确认SSH连不上时SYN是否到达',
  ])('never applies connection hard-stop to %s', (question) => {
    const { db, run } = setup(['xinjiapo', 'xinjiapo2'], 'full', question)
    const runtime = createDiagnosticRuntime(db)
    pathEvidence(runtime, run.id)
    hostEvidence(runtime, run.id)
    cloudEvidence(runtime, run.id)
    expect(runtime.completionHint(run.id)).toBeUndefined()
  })

  it('resolves primary address through the SSH alias map and uses only required layers', () => {
    const { db, target: originalTarget } = setup([])
    updateServerTarget(db, originalTarget.id, { address: '192.0.2.10', configAlias: null })
    const target = createServerTarget(db, {
      alias: 'imported',
      configAlias: 'xinjiapo-ssh',
      name: 'imported',
      address: null,
    })
    const session = createSession(db, {
      title: 'address',
      projectAliases: ['imported', 'xinjiapo2'],
    })
    const run = createRun(db, { sessionId: session.id, question: '192.0.2.1 SSH连不上' })
    const runtime = createDiagnosticRuntime(db)
    runtime.after(
      run.id,
      'network_probe',
      { target: '192.0.2.1', ports: [22] },
      observation(
        'timeout',
        { address: '192.0.2.1', ports: [{ port: 22, status: 'timeout' }] },
        { target: 'imported', complete: false },
      ),
    )
    runtime.after(
      run.id,
      'network_probe',
      { target: target.alias, source_host: 'xinjiapo2', ports: [22] },
      observation(
        'succeeded',
        { ports: [{ port: 22, status: 'open' }] },
        { source: 'xinjiapo2', target: 'imported' },
      ),
    )
    runtime.after(
      run.id,
      'run_shell',
      { host: target.alias, command: 'ufw status' },
      { content: 'Status: inactive' },
    )
    expect(runtime.completionHint(run.id)).toContain('证据已闭环')
  })

  it('persists missing capabilities and allows mixed new checks, other sources and changed identity', () => {
    const { db, run, target } = setup(['xinjiapo', 'xinjiapo2'])
    let runtime = createDiagnosticRuntime(db)
    const args = { host: 'xinjiapo', command: 'timeout 5 tcpdump -nn port 22 | tail -n 20' }
    runtime.after(run.id, 'run_shell', args, {
      content: 'timeout: failed to run command ‘tcpdump’: No such file or directory',
    })
    runtime = createDiagnosticRuntime(db)
    expect(
      runtime.before(run.id, 'run_command', { host: target.id, command: 'tcpdump -nn port 22' }),
    ).toMatchObject({ executed: false })
    expect(
      runtime.before(run.id, 'run_shell', { ...args, command: 'tcpdump -nn port 22; ss -lntp' }),
    ).toBeNull()
    expect(runtime.before(run.id, 'run_shell', { ...args, jump_hosts: ['xinjiapo2'] })).toBeNull()
    const otherRun = createRun(db, { sessionId: run.sessionId, question: run.question })
    expect(runtime.before(otherRun.id, 'run_shell', args)).toBeNull()
    updateServerTarget(db, target.id, { sshUser: 'new-user' })
    expect(runtime.before(run.id, 'run_shell', args)).toBeNull()
  })

  it('restores a failed capability from DB after scope approval without re-executing it', async () => {
    const { db, run } = setup(['xinjiapo'])
    saveExtensionPayload(db, 'runs', run.id, 'core.visible_tools', { names: ['run_shell'] })
    const { model } = scriptedModel([
      response([
        {
          name: 'run_shell',
          arguments: { host: 'xinjiapo', command: 'timeout 5 tcpdump -nn port 22 | tail -n 20' },
        },
      ]),
      scopeRequest(),
      response([
        { name: 'run_shell', arguments: { host: 'xinjiapo', command: 'tcpdump -nn port 22' } },
      ]),
      answer('tcpdump未安装，仅报告已有证据。'),
    ])
    const remoteCall = vi.fn(async () => ({
      content: 'timeout: failed to run command ‘tcpdump’: No such file or directory',
    }))
    const options = {
      db,
      model,
      exec: noSsh(),
      remoteTools: { tools: REMOTE_AGENT_TOOLS, call: remoteCall },
    }
    const runtime = buildRunRuntime(options)
    expect(await runtime.execute(run.id)).toMatchObject({ status: 'waiting_approval' })
    const approval = listApprovals(db, run.id)[0]!
    decideApproval(db, approval.id, { decision: 'approved', decidedBy: 'test', leaseMinutes: 0 })
    const recovered = buildRunRuntime(options)
    expect(await recovered.resume(approval.id)).toMatchObject({ status: 'succeeded' })
    expect(remoteCall).toHaveBeenCalledTimes(1)
    expect(options.exec).not.toHaveBeenCalled()
    expect(
      listRunEvents(db, run.id)
        .filter((event) => event.kind === 'tool_result')
        .map((event) => event.payload.content),
    ).toEqual(expect.arrayContaining([expect.stringContaining('capability_short_circuit')]))
  })

  it('caches unsupported structured capabilities even when no process was executed', () => {
    const { db, run } = setup(['xinjiapo'])
    const runtime = createDiagnosticRuntime(db)
    runtime.after(
      run.id,
      'cloud_read',
      { profile: 'xinjiapo', action: 'instances' },
      observation('missing_config', null, { executed: false, complete: false }),
    )
    const recovered = createDiagnosticRuntime(db)
    expect(
      recovered.before(run.id, 'cloud_read', {
        profile: 'xinjiapo',
        action: 'vnic',
        resource_id: 'ocid1.vnic.test',
      }),
    ).toMatchObject({ executed: false })
    expect(
      recovered.before(run.id, 'cloud_read', { profile: 'another-profile', action: 'instances' }),
    ).toBeNull()
  })

  it('bounds semantic repeats across recovery but allows counters and mixed new checks', () => {
    const { db, run, target } = setup(['xinjiapo'])
    let runtime = createDiagnosticRuntime(db)
    runtime.after(
      run.id,
      'run_shell',
      { host: 'xinjiapo', command: 'sudo -n ufw status | tail -n 20' },
      { content: 'Status: active' },
    )
    runtime.after(
      run.id,
      'run_command',
      { host: target.id, command: 'ufw status | tail -n 40' },
      { content: 'Status: active' },
    )
    runtime = createDiagnosticRuntime(db)
    expect(
      runtime.before(run.id, 'run_command', { host: '192.0.2.1', command: 'ufw status' }),
    ).toMatchObject({ executed: false, errorCode: 'semantic_repeat_short_circuit' })
    expect(
      runtime.before(run.id, 'run_shell', {
        host: 'xinjiapo',
        command: 'ufw status; systemctl status 1panel',
      }),
    ).toBeNull()
    for (let i = 0; i < 3; i++)
      runtime.after(
        run.id,
        'run_shell',
        { host: 'xinjiapo', command: 'iptables -nvL' },
        { content: 'Chain INPUT (policy ACCEPT)' },
      )
    expect(
      runtime.before(run.id, 'run_shell', { host: 'xinjiapo', command: 'iptables -nvL' }),
    ).toBeNull()
  })

  it('persists connection failure short-circuits across runtime recreation without blocking a jump source', () => {
    const { db, run } = setup(['xinjiapo', 'xinjiapo2'])
    const runtime = createDiagnosticRuntime(db)
    runtime.after(
      run.id,
      'check_service_status',
      { host: 'xinjiapo', service: 'sshd' },
      { content: '命令失败（-1）：connection timed out', isError: true },
    )
    const recovered = createDiagnosticRuntime(db)
    expect(recovered.before(run.id, 'check_disk_usage', { host: '192.0.2.1' })).toMatchObject({
      executed: false,
    })
    expect(
      recovered.before(run.id, 'check_disk_usage', { host: 'xinjiapo', jump_hosts: ['xinjiapo2'] }),
    ).toBeNull()
  })

  it('returns a limited conclusion only after a critical gap and at least three no-evidence checks', () => {
    const { db, run } = setup(['xinjiapo', 'xinjiapo2'], 'full', 'xinjiapo SSH连不上')
    let runtime = createDiagnosticRuntime(db)
    pathEvidence(runtime, run.id)
    const args = { host: 'xinjiapo', command: 'sudo -n ufw status' }
    runtime.after(run.id, 'run_shell', args, { content: 'bash: ufw: command not found' })
    expect(runtime.completionHint(run.id)).toBeUndefined()
    runtime = createDiagnosticRuntime(db)
    for (let i = 0; i < 2; i++) {
      const skipped = runtime.before(run.id, 'run_shell', args)!
      expect(skipped).toMatchObject({ executed: false })
      runtime.after(run.id, 'run_shell', args, skipped)
      if (i === 0) expect(runtime.completionHint(run.id)).toBeUndefined()
    }
    expect(runtime.completionHint(run.id)).toContain('受限结论')
    expect(runtime.completionHint(run.id)).toContain('缺失层保持未知')
  })
})

describe('same-question isolated acceptance', () => {
  it.each([true, false])(
    '来源预授权=%s：普通查询不逐条审批，必要范围只确认一次',
    async (preauthorized) => {
      const { db, run } = setup(preauthorized ? ['xinjiapo', 'xinjiapo2'] : ['xinjiapo'])
      const script = [
        response([{ name: 'read_connection_config', arguments: {} }]),
        response([
          { name: 'network_probe', arguments: { target: 'xinjiapo', ports: [22] } },
          { name: 'cloud_read', arguments: { profile: 'xinjiapo', action: 'instances' } },
        ]),
        ...(!preauthorized ? [scopeRequest()] : []),
        response([
          {
            name: 'network_probe',
            arguments: { target: 'xinjiapo', ports: [22], source_host: 'xinjiapo2' },
          },
        ]),
        response([{ name: 'search_tools', arguments: { query: 'ssh_probe' } }]),
        response([{ name: 'ssh_probe', arguments: { host: 'xinjiapo', jump_host: 'xinjiapo2' } }]),
        answer('已对比本机、云侧和境外来源，只确认路径层级，不断言具体干扰机制。'),
      ]
      const { model, requests } = scriptedModel(script)
      const exec = noSsh()
      const runtime = buildRunRuntime({ db, model, exec })
      const first = (await runtime.execute(run.id)) as { status: string }
      const approvals = listApprovals(db, run.id)
      if (preauthorized) expect(first.status).toBe('succeeded')
      else {
        expect(first.status).toBe('waiting_approval')
        expect(approvals).toHaveLength(1)
        expect(approvals[0]?.toolName).toBe('authorize_diagnostic_scope')
        decideApproval(db, approvals[0]!.id, {
          decision: 'approved',
          decidedBy: 'test',
          leaseMinutes: 0,
        })
        expect((await runtime.resume(approvals[0]!.id)) as { status: string }).toMatchObject({
          status: 'succeeded',
        })
      }
      expect(listApprovals(db, run.id)).toHaveLength(preauthorized ? 0 : 1)
      expect(requests[0]?.tools?.some((tool) => tool.name === 'network_probe')).toBe(true)
      expect(script).toHaveLength(0)
      expect(exec).not.toHaveBeenCalled()
      expect(listRunEvents(db, run.id).some((event) => event.kind === 'diagnostic_phase')).toBe(
        true,
      )
    },
  )

  it('同一失败连接的后续检查短路，不再重连查磁盘和服务', async () => {
    const { db, run } = setup(['xinjiapo'])
    saveExtensionPayload(db, 'runs', run.id, 'core.visible_tools', {
      names: ['check_service_status', 'check_disk_usage'],
    })
    const { model } = scriptedModel([
      response([
        { name: 'check_service_status', arguments: { host: 'xinjiapo', service: 'sshd' } },
        { name: 'check_disk_usage', arguments: { host: 'xinjiapo' } },
      ]),
      answer('连接路径不可用，应切换云侧或另一来源。'),
    ])
    const exec = vi.fn(async () => ({ stdout: '', stderr: 'connection timed out', code: -1 }))
    const runtime = buildRunRuntime({ db, exec, model })
    expect(await runtime.execute(run.id)).toMatchObject({ status: 'succeeded' })
    expect(exec).toHaveBeenCalledTimes(1)
    expect(
      listRunEvents(db, run.id).some(
        (event) =>
          event.kind === 'tool_result' &&
          String(event.payload.content).includes('connection_short_circuit'),
      ),
    ).toBe(true)
  })
})

describe('diagnostic runtime boundaries', () => {
  it.each([{ sshUser: 'changed-user' }, { address: '192.0.2.3' }])(
    'scope 审批生成后身份变化 %j：resume 拒绝旧指纹且不落授权',
    async (patch) => {
      const { db, run, source } = setup(['xinjiapo'])
      const originalDigest = diagnosticHostIdentityDigest(source)
      diagnostics.digest.mockResolvedValue(originalDigest)
      const { model, requests } = scriptedModel([scopeRequest()])
      const exec = noSsh()
      const runtime = buildRunRuntime({ db, model, exec })

      expect(await runtime.execute(run.id)).toMatchObject({ status: 'waiting_approval' })
      const approvals = listApprovals(db, run.id)
      expect(approvals).toHaveLength(1)
      const approval = approvals[0]!
      expect(approval.toolName).toBe('authorize_diagnostic_scope')
      expect(
        requests[0]?.tools?.find((tool) => tool.name === approval.toolName)?.config_digest,
      ).toBe(originalDigest)
      expect(
        loadExtensionPayload(db, 'approvals', approval.id, 'core.tool_definition').fingerprint,
      ).toEqual(expect.any(String))
      expect(loadExtensionPayload(db, 'runs', run.id, DIAGNOSTIC_SCOPE_NAMESPACE)).toEqual({})

      const changed = updateServerTarget(db, source.id, patch)!
      expect(changed).not.toBeNull()
      const changedDigest = diagnosticHostIdentityDigest(changed)
      expect(changedDigest).not.toBe(originalDigest)
      diagnostics.digest.mockResolvedValue(changedDigest)
      decideApproval(db, approval.id, {
        decision: 'approved',
        decidedBy: 'test',
        leaseMinutes: 0,
      })

      expect(await runtime.resume(approval.id)).toMatchObject({ status: 'failed' })
      expect(getRun(db, run.id)?.status).toBe('failed')
      expect(getApproval(db, approval.id)).toMatchObject({ status: 'approved', executedAt: null })
      expect(loadExtensionPayload(db, 'runs', run.id, DIAGNOSTIC_SCOPE_NAMESPACE)).toEqual({})
      expect(diagnostics.digest).toHaveBeenCalledTimes(2)
      expect(diagnostics.execute).not.toHaveBeenCalled()
      expect(exec).not.toHaveBeenCalled()
      expect(requests).toHaveLength(1)
      const events = listRunEvents(db, run.id)
      expect(events.find((event) => event.kind === 'error')?.payload).toMatchObject({
        code: 'tool_definition_changed',
      })
      expect(events.find((event) => event.kind === 'tool_result')?.payload).toMatchObject({
        id: approval.callId,
        name: approval.toolName,
        executed: false,
        ok: false,
        is_error: true,
      })
    },
  )

  it('诊断配置读取失败时普通回答成功，请求移除全部诊断/scope 工具并记录 warning', async () => {
    const { db, run } = setup(['xinjiapo'])
    const diagnosticNames = [
      ...DIAGNOSTIC_TOOLS.map((tool) => tool.name),
      'authorize_diagnostic_scope',
    ]
    saveExtensionPayload(db, 'runs', run.id, 'core.visible_tools', { names: diagnosticNames })
    diagnostics.digest.mockRejectedValue(new Error('mock diagnostic config read failure'))
    const text = '可以解释 SSH 与面板连接的区别；当前未执行任何诊断。'
    const { model, requests } = scriptedModel([answer(text)])
    const exec = noSsh()
    const runtime = buildRunRuntime({ db, model, exec })

    expect(await runtime.execute(run.id)).toMatchObject({ status: 'succeeded', answer: text })
    expect(getRun(db, run.id)).toMatchObject({ status: 'succeeded', answer: text })
    expect(requests).toHaveLength(1)
    const names = requests[0]!.tools!.map((tool) => tool.name)
    expect(names).toContain('search_tools')
    expect(names.filter((name) => diagnosticNames.includes(name))).toEqual([])
    expect(diagnostics.digest).toHaveBeenCalledTimes(1)
    expect(diagnostics.execute).not.toHaveBeenCalled()
    expect(exec).not.toHaveBeenCalled()
    expect(listApprovals(db, run.id)).toEqual([])
    const events = listRunEvents(db, run.id)
    expect(events.filter((event) => event.kind === 'tool_catalog_warning')).toHaveLength(1)
    expect(events.find((event) => event.kind === 'tool_catalog_warning')?.payload).toMatchObject({
      message: '诊断配置不可读，诊断能力暂不可用；不影响其他任务',
    })
    expect(events.filter((event) => event.kind === 'error')).toEqual([])
  })

  it.each([false, true])(
    '工具返回 JSON null，observer 持久化失败=%s：保留成功结果且审批恢复不再执行',
    async (observerFails) => {
      const { db, run, sqlite } = setup(['xinjiapo'])
      if (observerFails) {
        sqlite.exec(`
          CREATE TEMP TRIGGER fail_diagnostic_observer
          BEFORE INSERT ON extension_contexts
          WHEN NEW.namespace = 'ops.diagnostic_context'
          BEGIN
            SELECT RAISE(ABORT, 'diagnostic observer unavailable');
          END;
        `)
        expect(() =>
          saveExtensionPayload(db, 'runs', run.id, 'ops.diagnostic_context', {
            stage: 'bootstrap',
          }),
        ).toThrow()
      }
      diagnostics.execute.mockResolvedValue({ content: 'null' })
      const config = response([{ name: 'read_connection_config', arguments: {} }])
      const scope = scopeRequest()
      const script = [
        { ...config, toolCalls: [...config.toolCalls!, ...scope.toolCalls!] },
        answer('工具返回 null，已保留原始结果，未重试。'),
      ]
      const { model, requests } = scriptedModel(script)
      const exec = noSsh()
      const runtime = buildRunRuntime({ db, model, exec })

      expect(await runtime.execute(run.id)).toMatchObject({ status: 'waiting_approval' })
      const configCall = config.toolCalls![0]!
      const expectedResult = {
        id: configCall.id,
        name: 'read_connection_config',
        content: 'null',
        ok: true,
        is_error: false,
        executed: true,
      }
      expect(
        listRunEvents(db, run.id).find((event) => event.kind === 'tool_result')?.payload,
      ).toMatchObject(expectedResult)
      expect(loadExtensionPayload(db, 'runs', run.id, 'core.tool_batch').calls).toEqual([
        expect.objectContaining({
          call: configCall,
          state: 'completed',
        }),
        expect.objectContaining({ state: 'waiting_approval' }),
      ])
      const context = loadExtensionPayload(db, 'runs', run.id, 'ops.diagnostic_context')
      if (observerFails) expect(context).toEqual({})
      else {
        expect(context).toMatchObject({
          stage: 'bootstrap',
          observations: [{ tool: 'read_connection_config', status: 'observed' }],
        })
        expect(
          listRunEvents(db, run.id).filter((event) => event.kind === 'diagnostic_phase'),
        ).toHaveLength(1)
      }
      const approvals = listApprovals(db, run.id)
      expect(approvals).toHaveLength(1)
      decideApproval(db, approvals[0]!.id, {
        decision: 'approved',
        decidedBy: 'test',
        leaseMinutes: 0,
      })
      expect(await runtime.resume(approvals[0]!.id)).toMatchObject({ status: 'succeeded' })
      expect(diagnostics.execute).toHaveBeenCalledTimes(1)
      expect(exec).not.toHaveBeenCalled()
      expect(requests).toHaveLength(2)
      expect(script).toHaveLength(0)
      expect(
        requests[1]!.messages.filter((message) => message.tool_call_id === configCall.id),
      ).toEqual([
        expect.objectContaining({ role: 'tool', content: 'null', name: 'read_connection_config' }),
      ])
      expect(
        listRunEvents(db, run.id)
          .filter((event) => event.kind === 'tool_result' && event.payload.id === configCall.id)
          .map((event) => event.payload),
      ).toEqual([expect.objectContaining(expectedResult)])
      expect(loadExtensionPayload(db, 'runs', run.id, 'core.tool_batch').calls).toEqual([
        expect.objectContaining({ call: configCall, state: 'completed' }),
        expect.objectContaining({ state: 'completed' }),
      ])
      expect(loadExtensionPayload(db, 'runs', run.id, DIAGNOSTIC_SCOPE_NAMESPACE)).toMatchObject({
        read_only: true,
        approval_ids: [approvals[0]!.id],
        hosts: [expect.objectContaining({ alias: 'xinjiapo2' })],
      })
    },
  )

  it.each(['id', 'address', 'configAlias'] as const)(
    '同服务器 alias 与 %s 的只读请求串行执行',
    async (reference) => {
      const { db, run, target } = setup([])
      const otherName = target[reference]!
      saveExtensionPayload(db, 'runs', run.id, 'core.visible_tools', {
        names: ['check_disk_usage'],
      })
      const { model, requests } = scriptedModel([
        response([
          { name: 'check_disk_usage', arguments: { host: target.alias } },
          { name: 'check_disk_usage', arguments: { host: otherName } },
        ]),
        answer(),
      ])
      let active = 0
      let maximum = 0
      const timeline: string[] = []
      const exec = vi.fn(async (host: string) => {
        active++
        maximum = Math.max(maximum, active)
        timeline.push(`start:${host}`)
        await new Promise<void>((resolve) => setImmediate(resolve))
        timeline.push(`end:${host}`)
        active--
        return { stdout: 'simulated disk usage', stderr: '', code: 0 }
      })
      const runtime = buildRunRuntime({ db, model, exec })

      expect(await runtime.execute(run.id)).toMatchObject({ status: 'succeeded' })
      expect(exec).toHaveBeenCalledTimes(2)
      expect(maximum).toBe(1)
      expect(active).toBe(0)
      expect(timeline).toEqual([
        `start:${target.alias}`,
        `end:${target.alias}`,
        `start:${otherName}`,
        `end:${otherName}`,
      ])
      expect(listApprovals(db, run.id)).toEqual([])
      expect(
        listRunEvents(db, run.id).filter(
          (event) => event.kind === 'tool_result' && event.payload.executed === true,
        ),
      ).toHaveLength(2)
      expect(requests).toHaveLength(2)
    },
  )

  it('alias 写请求进入审批后，同服务器 ID 只读请求 blocked，批准恢复仅执行一次', async () => {
    const { db, run, target, source } = setup(['xinjiapo', 'xinjiapo2'], 'auto')
    saveExtensionPayload(db, 'runs', run.id, 'core.visible_tools', {
      names: ['remote_file_write', 'remote_file_read'],
    })
    const write = { host: target.alias, path: '/tmp/diagnostic-test.txt', content: 'simulated' }
    const sameRead = { host: target.id, path: '/tmp/diagnostic-test.txt' }
    const independentRead = { host: source.alias, path: '/tmp/diagnostic-test.txt' }
    const batch = response([
      { name: 'remote_file_write', arguments: write },
      { name: 'remote_file_read', arguments: sameRead },
      { name: 'remote_file_read', arguments: independentRead },
    ])
    const script = [
      batch,
      answer(
        JSON.stringify({
          risk: 'low',
          summary: '仅模拟文件写入，仍需用户批准。',
          recommendation: 'ask',
          confidence: 'high',
        }),
      ),
      answer(),
    ]
    const { model, requests } = scriptedModel(script)
    const executed: Array<{ name: string; args: Record<string, unknown> }> = []
    const remoteCall = vi.fn(async (name: string, args: Record<string, unknown>) => {
      executed.push({ name, args: structuredClone(args) })
      return { content: 'simulated remote result' }
    })
    const exec = noSsh()
    const runtime = buildRunRuntime({
      db,
      model,
      exec,
      remoteTools: { tools: REMOTE_AGENT_TOOLS, call: remoteCall },
    })

    expect(await runtime.execute(run.id)).toMatchObject({ status: 'waiting_approval' })
    expect(executed).toEqual([{ name: 'remote_file_read', args: independentRead }])
    const [writeCall, sameCall, independentCall] = batch.toolCalls!
    expect(loadExtensionPayload(db, 'runs', run.id, 'core.tool_batch').calls).toEqual([
      expect.objectContaining({ call: writeCall, state: 'waiting_approval' }),
      expect.objectContaining({ call: sameCall, state: 'blocked' }),
      expect.objectContaining({ call: independentCall, state: 'completed' }),
    ])
    expect(
      listRunEvents(db, run.id).find((event) => event.kind === 'tool_queued')?.payload,
    ).toMatchObject({ id: sameCall!.id, depends_on: writeCall!.id })
    const approvals = listApprovals(db, run.id)
    expect(approvals).toHaveLength(1)
    expect(approvals[0]).toMatchObject({ toolName: 'remote_file_write', arguments: write })
    decideApproval(db, approvals[0]!.id, {
      decision: 'approved',
      decidedBy: 'test',
      leaseMinutes: 0,
    })

    expect(await runtime.resume(approvals[0]!.id)).toEqual({
      status: 'succeeded',
      answer: '完成只读检查。',
    })
    expect(executed).toEqual([
      { name: 'remote_file_read', args: independentRead },
      { name: 'remote_file_write', args: write },
      { name: 'remote_file_read', args: sameRead },
    ])
    expect(remoteCall).toHaveBeenCalledTimes(3)
    expect(exec).not.toHaveBeenCalled()
    expect(requests).toHaveLength(3)
    expect(requests[1]!.tools).toBeUndefined()
    expect(requests[1]!.messages.at(-1)?.content).toContain('工具: remote_file_write')
    expect(script).toHaveLength(0)
    expect(
      requests[2]!.messages
        .filter((message) => message.role === 'tool')
        .map((message) => message.tool_call_id)
        .sort(),
    ).toEqual(batch.toolCalls!.map((call) => call.id).sort())
    expect(listApprovals(db, run.id)).toHaveLength(1)
    expect(getApproval(db, approvals[0]!.id)?.status).toBe('executed')
    expect(loadExtensionPayload(db, 'runs', run.id, 'core.tool_batch').calls).toEqual(
      batch.toolCalls!.map((call) => expect.objectContaining({ call, state: 'completed' })),
    )
    const results = listRunEvents(db, run.id).filter(
      (event) => event.kind === 'tool_result' && event.payload.executed === true,
    )
    expect(results).toHaveLength(3)
    expect(results.every((event) => event.payload.ok === true)).toBe(true)
  })
})
