import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createServerTarget,
  createWorkspace,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { createRpcGateway } from '@ops-agent/rpc'

import { createRpcServices } from '../src/rpc-registry'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-rpc-crud-'))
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

describe('RPC 写接口接受 UI 的 snake_case 入参', () => {
  it('备份规则 / 自动处置 / 变更单 / 连接链路 / 交互流程 / 数据源 / 命令规则', async () => {
    const { db } = createDatabase()
    const workspace = createWorkspace(db, { name: '联调' })
    const target = createServerTarget(db, {
      name: '测试机',
      alias: 'probe-host',
      address: '10.0.0.9',
      sshUser: 'root',
      sshPort: 22,
    })
    const gateway = createRpcGateway({ services: createRpcServices(db) })

    const backup = (await gateway.invoke('ops.backup-rules.create', {
      name_pattern: 'probe-*',
      workspace_id: workspace.id,
      server_id: 'probe-host',
      path_glob: '/tmp/*',
    })) as Record<string, unknown>
    expect(backup.namePattern).toBe('probe-*')

    const remediation = (await gateway.invoke('ops.auto-remediation.create', {
      name: 'probe',
      workspace_id: workspace.id,
      tool_name: 'run_shell',
      server_id: 'probe-host',
      arguments: { command: 'true' },
    })) as Record<string, unknown>
    expect(remediation.workspaceId).toBe(workspace.id)
    expect(remediation.toolName).toBe('run_shell')

    const change = (await gateway.invoke('ops.changes.create', {
      workspace_id: workspace.id,
      title: 'probe',
      steps: [{ kind: 'tool', tool_name: 'run_shell', arguments: { command: 'true' } }],
    })) as Record<string, unknown>
    expect(change.workspaceId).toBe(workspace.id)

    const link = (await gateway.invoke('settings.connections.create', {
      name: 'probe-link',
      target_id: target.id,
      node_ids: [],
    })) as Record<string, unknown>
    expect(link.target_id).toBe(target.id)

    const profile = (await gateway.invoke('settings.interaction-profiles.create', {
      name: 'probe-profile',
      steps: [],
      timeout_seconds: 9,
    })) as Record<string, unknown>
    expect(profile.timeout_seconds).toBe(9)

    const source = (await gateway.invoke('ops.data-sources.create', {
      name: 'probe-sqlite',
      workspace_id: workspace.id,
      kind: 'sqlite',
      endpoint: '/tmp/probe.db',
      read_only: true,
    })) as Record<string, unknown>
    expect(source.workspace_id).toBe(workspace.id)

    const rule = (await gateway.invoke('settings.command-policy.rules.create', {
      name: 'probe-rule',
      reason: 'probe',
      effect: 'ask',
      tools: ['run_shell'],
      host_scope: {},
      matcher: { executable: ['ls'] },
    })) as Record<string, unknown>
    expect(rule.effect).toBe('ask')
  })
})
