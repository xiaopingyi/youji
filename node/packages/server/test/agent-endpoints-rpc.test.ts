import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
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

function setup(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-endpoints-rpc-'))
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

describe('ops.agent-endpoints RPC', () => {
  it('接受下划线入参，返回扁平端点视图与一次性令牌', async () => {
    const { db } = setup()
    const workspace = createWorkspace(db, { name: 'Agent 项目' })
    const gateway = createRpcGateway({ services: createRpcServices(db) })

    const created = (await gateway.invoke('ops.agent-endpoints.create', {
      workspace_id: workspace.id,
      name: 'Agent 端点',
      server_alias: 'e2e-agent',
    })) as Record<string, unknown>

    expect(created.id).toBeTruthy()
    expect(created.workspace_id).toBe(workspace.id)
    expect(created.server_alias).toBe('e2e-agent')
    expect(created.status).toBe('pending')
    expect(String(created.enrollment_token ?? '')).not.toBe('')

    const listed = (await gateway.invoke('ops.agent-endpoints.list', {
      workspace_id: workspace.id,
    })) as Array<Record<string, unknown>>
    expect(listed).toHaveLength(1)
    expect(listed[0]?.id).toBe(created.id)
    expect(listed[0]?.enrollment_token).toBeUndefined()
  })

  it('缺少 workspace_id 时给出 invalid_argument', async () => {
    const { db } = setup()
    const gateway = createRpcGateway({ services: createRpcServices(db) })
    await expect(
      gateway.invoke('ops.agent-endpoints.create', { name: 'x', server_alias: 'y' }),
    ).rejects.toMatchObject({ code: 'invalid_argument' })
  })
})
