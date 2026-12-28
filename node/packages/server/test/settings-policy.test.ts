import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  capabilityLeases,
  createSession,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { createRpcGateway } from '@ops-agent/rpc'

import { buildApp } from '../src/app'
import { createRpcServices } from '../src/rpc-registry'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-policy-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const rule = {
  name: '禁止读备份',
  effect: 'deny',
  reason: '备份目录只读',
  matcher: { executables: ['cat'], path_prefixes: ['/var/log/backup'] },
  tools: ['run_command', 'run_shell'],
}

describe('command policy settings', () => {
  it('returns a default snapshot', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'GET', url: '/api/settings/command-policy' })
    expect(response.json()).toMatchObject({
      revision: 0,
      enforcement: 'enforce',
      strict: false,
      enabled: true,
      rules: [],
    })
    await app.close()
  })

  it('creates, patches, toggles and deletes a rule', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/settings/command-policy/rules',
      payload: rule,
    })
    expect(created.statusCode).toBe(201)
    const row = created.json()
    expect(row).toMatchObject({ name: '禁止读备份', effect: 'deny', enabled: true })

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/settings/command-policy/rules/${row.id}`,
      payload: { reason: '更新原因' },
    })
    expect(patched.json()).toMatchObject({ reason: '更新原因', version: 2 })

    const disabled = await app.inject({
      method: 'POST',
      url: `/api/settings/command-policy/rules/${row.id}/toggle?enabled=false`,
    })
    expect(disabled.json()).toMatchObject({ enabled: false })

    const enabled = await app.inject({
      method: 'POST',
      url: `/api/settings/command-policy/rules/${row.id}/toggle`,
    })
    expect(enabled.json()).toMatchObject({ enabled: true })

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/settings/command-policy/rules/${row.id}`,
    })
    expect(deleted.json()).toEqual({ deleted: true })
    await app.close()
  })

  it('updates enforcement and observability', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    await app.inject({ method: 'POST', url: '/api/settings/command-policy/rules', payload: rule })
    const enforcement = await app.inject({
      method: 'PATCH',
      url: '/api/settings/command-policy/enforcement',
      payload: { enforcement: 'observe', strict: true },
    })
    expect(enforcement.json()).toMatchObject({ enforcement: 'observe', strict: true })
    const observability = await app.inject({
      method: 'GET',
      url: '/api/settings/command-policy/observability',
    })
    expect(observability.json()).toMatchObject({
      days: 7,
      decisions: 0,
      allow: 0,
      ask: 0,
      deny: 0,
    })
    await app.close()
  })

  it('previews and batch-saves a natural language rule group', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const rules = [
      {
        name: '禁止删除业务目录',
        effect: 'deny',
        reason: '业务目录不允许删除',
        tools: ['run_shell'],
        matcher: {
          executables: ['rm'],
          path_prefixes: ['/opt/app'],
          path_match: 'within_or_ancestor',
        },
      },
      {
        name: '禁止 curl -k',
        effect: 'deny',
        reason: '跳过证书校验',
        tools: ['run_shell'],
        matcher: { command_regex: ['(^|\\s)curl\\b.*\\s-k(\\s|$)'] },
      },
    ]

    const preview = await app.inject({
      method: 'POST',
      url: '/api/settings/command-policy/preview',
      payload: {
        rules,
        include_recent: false,
        sample_commands: ['rm -rf /opt/app/data', 'curl -k https://example.com'],
      },
    })
    expect(preview.statusCode).toBe(200)
    expect(preview.json()).toMatchObject({
      sampled: 2,
      commands: [{ decision: 'deny' }, { decision: 'deny' }],
    })

    const saved = await app.inject({
      method: 'POST',
      url: '/api/settings/command-policy/rules/batch',
      payload: { group_name: '自然语言规则', enabled: false, rules },
    })
    expect(saved.statusCode).toBe(201)
    const group = saved.json()
    expect(group.rules).toHaveLength(2)
    expect(group.group_name).toBe('自然语言规则')
    expect(group.enabled).toBe(false)
    expect(group.group_id).toBeTruthy()

    const snapshot = await app.inject({ method: 'GET', url: '/api/settings/command-policy' })
    expect(snapshot.json().rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ group_name: '自然语言规则', matcher_version: 2 }),
      ]),
    )

    const toggled = await app.inject({
      method: 'POST',
      url: `/api/settings/command-policy/groups/${group.group_id}/toggle`,
      payload: { enabled: true },
    })
    expect(toggled.statusCode).toBe(200)
    expect(toggled.json()).toMatchObject({ enabled: true })

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/settings/command-policy/groups/${group.group_id}`,
    })
    expect(removed.json()).toMatchObject({ deleted: 2 })
    await app.close()
  })

  it('lists active temporary releases across sessions', async () => {
    const { db } = createDatabase()
    const session = createSession(db, { title: '排查 nginx' })
    db.insert(capabilityLeases)
      .values({
        id: 'lease-1',
        sessionId: session.id,
        runId: null,
        approvalId: null,
        toolName: 'restart_service',
        source: 'approval',
        host: 'web-1',
        resource: 'nginx',
        scope: { service: 'nginx' },
        label: '重启 nginx',
        createdBy: 'tester',
        expiresAt: '2099-01-01 00:00:00',
        useCount: 2,
      })
      .run()
    db.insert(capabilityLeases)
      .values({
        id: 'lease-expired',
        sessionId: session.id,
        runId: null,
        approvalId: null,
        toolName: 'run_shell',
        source: 'approval',
        host: 'web-1',
        scope: {},
        label: '已过期',
        createdBy: 'tester',
        expiresAt: '2000-01-01 00:00:00',
        useCount: 0,
      })
      .run()

    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({
      method: 'GET',
      url: '/api/settings/command-policy/leases',
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual([
      expect.objectContaining({
        id: 'lease-1',
        session_id: session.id,
        session_title: '排查 nginx',
        tool_name: 'restart_service',
        use_count: 2,
      }),
    ])
    await app.close()
  })

  it('evaluates a test command against the snapshot', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    await app.inject({ method: 'POST', url: '/api/settings/command-policy/rules', payload: rule })
    const response = await app.inject({
      method: 'POST',
      url: '/api/settings/command-policy/test',
      payload: { command: 'cat /var/log/backup/app.log', tool: 'run_command' },
    })
    expect(response.json()).toMatchObject({
      decision: { decision: 'deny', code: 'user_rule_denied' },
      enforced: { decision: 'deny' },
    })
    const allowed = await app.inject({
      method: 'POST',
      url: '/api/settings/command-policy/test',
      payload: { command: 'df -h', tool: 'run_command' },
    })
    expect(allowed.json()).toMatchObject({ decision: { decision: 'allow' } })
    const fromArguments = await app.inject({
      method: 'POST',
      url: '/api/settings/command-policy/test',
      payload: { arguments: { command: 'df -h' }, tool: 'run_command' },
    })
    expect(fromArguments.json()).toMatchObject({ decision: { decision: 'allow' } })
    await app.close()
  })

  it('validates rules and 404s', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/settings/command-policy/rules',
      payload: { name: 'x', reason: 'y', effect: 'nope' },
    })
    expect(invalid.statusCode).toBe(422)
    const missing = await app.inject({
      method: 'DELETE',
      url: '/api/settings/command-policy/rules/missing',
    })
    expect(missing.statusCode).toBe(404)
    await app.close()
  })
})

describe('defaults and embedding settings', () => {
  it('reads and updates defaults', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const initial = await app.inject({ method: 'GET', url: '/api/settings/defaults' })
    expect(initial.json()).toMatchObject({
      default_permission_mode: 'auto',
      default_max_iterations: 100,
      approval_ttl_minutes: 30,
    })
    const updated = await app.inject({
      method: 'PUT',
      url: '/api/settings/defaults',
      payload: {
        default_permission_mode: 'full',
        context_max_tokens: 20000,
        run_max_tool_calls: 50,
      },
    })
    expect(updated.json()).toMatchObject({
      default_permission_mode: 'full',
      context_max_tokens: 20000,
      run_max_tool_calls: 50,
    })

    const createdDefault = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { title: '继承默认完全访问' },
    })
    expect(createdDefault.statusCode).toBe(201)
    expect(createdDefault.json()).toMatchObject({ permission_mode: 'full' })

    const createdOverride = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { title: '显式覆盖权限', permission_mode: 'always_ask' },
    })
    expect(createdOverride.statusCode).toBe(201)
    expect(createdOverride.json()).toMatchObject({ permission_mode: 'always_ask' })

    const invalid = await app.inject({
      method: 'PUT',
      url: '/api/settings/defaults',
      payload: { default_permission_mode: 'root' },
    })
    expect(invalid.statusCode).toBe(422)
    await app.close()
  })

  it('reads and updates embedding settings', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const updated = await app.inject({
      method: 'PUT',
      url: '/api/settings/embedding',
      payload: { enabled: true, base_url: 'http://ollama', model: 'bge' },
    })
    expect(updated.json()).toMatchObject({
      enabled: true,
      base_url: 'http://ollama',
      model: 'bge',
    })
    const read = await app.inject({ method: 'GET', url: '/api/settings/embedding' })
    expect(read.json()).toMatchObject({ enabled: true })
    await app.close()
  })

  it('reads and updates outbound proxy settings without exposing password', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const initial = await app.inject({ method: 'GET', url: '/api/settings/proxy' })
    expect(initial.statusCode).toBe(200)
    expect(initial.json()).toMatchObject({ mode: 'direct', has_password: false })

    const updated = await app.inject({
      method: 'PUT',
      url: '/api/settings/proxy',
      payload: {
        mode: 'custom',
        url: 'http://127.0.0.1:7897',
        username: 'dev',
        password: 'proxy-password-123',
        no_proxy: '10.0.0.0/8',
      },
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.body).not.toContain('proxy-password-123')
    expect(updated.json()).toMatchObject({
      mode: 'custom',
      url: 'http://127.0.0.1:7897',
      username: 'dev',
      has_password: true,
      no_proxy: '10.0.0.0/8',
    })

    const bad = await app.inject({
      method: 'PUT',
      url: '/api/settings/proxy',
      payload: { mode: 'custom', url: '' },
    })
    expect(bad.statusCode).toBe(422)
    await app.close()
  })

  it('dispatches settings.proxy.list/update/test through the RPC gateway', async () => {
    const { db } = createDatabase()
    const gateway = createRpcGateway({ services: createRpcServices(db) })

    const initial = await gateway.invoke('settings.proxy.list', {})
    expect(initial).toMatchObject({ mode: 'direct', has_password: false })

    const updated = await gateway.invoke('settings.proxy.update', {
      mode: 'custom',
      url: 'socks5h://127.0.0.1:7897',
      username: 'alice',
      password: 'rpc-secret-password',
      no_proxy: '192.168.0.0/16',
    })
    expect(JSON.stringify(updated)).not.toContain('rpc-secret-password')
    expect(updated).toMatchObject({
      mode: 'custom',
      url: 'socks5h://127.0.0.1:7897',
      username: 'alice',
      has_password: true,
      no_proxy: '192.168.0.0/16',
    })

    const tested = await gateway.invoke('settings.proxy.test', {
      mode: 'custom',
      url: '',
    })
    expect(tested).toMatchObject({ ok: false })
  })

  it('returns a settings status', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    await app.inject({ method: 'POST', url: '/api/settings/command-policy/rules', payload: rule })
    const status = await app.inject({ method: 'GET', url: '/api/settings/status' })
    expect(status.json()).toMatchObject({
      database: 'sqlite',
      model_configured: false,
      needs_setup: true,
      config_source: 'env',
    })
    await app.close()
  })
})
