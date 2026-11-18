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

import { buildApp } from '../src/app'
import { createRpcServices } from '../src/rpc-registry'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function setup(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-project-rpc-'))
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

describe('ops.projects.resources RPC', () => {
  it('接受 REST 的下划线入参并落库', async () => {
    const { db } = setup()
    const workspace = createWorkspace(db, { name: '项目资源' })
    const gateway = createRpcGateway({ services: createRpcServices(db) })

    const created = (await gateway.invoke('ops.projects.resources.create', {
      workspace_id: workspace.id,
      server_id: 'srv-1',
      resource_type: 'server',
      role: 'primary',
    })) as { resource: Record<string, unknown> }

    expect(created.resource.resource_id).toBe('srv-1')
    expect(created.resource.workspace_id).toBe(workspace.id)

    const listed = (await gateway.invoke('ops.projects.resources.list', {
      workspace_id: workspace.id,
    })) as Array<Record<string, unknown>>
    expect(listed).toHaveLength(1)
    expect(listed[0]?.resource_id).toBe('srv-1')
  })

  it('REST 与 RPC 创建结果一致', async () => {
    const { db } = setup()
    const workspace = createWorkspace(db, { name: '双通道' })
    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const gateway = createRpcGateway({ services: createRpcServices(db) })

    const rest = await app.inject({
      method: 'POST',
      url: `/api/ops/projects/${workspace.id}/resources`,
      payload: { server_id: 'srv-rest' },
    })
    const rpc = (await gateway.invoke('ops.projects.resources.create', {
      workspace_id: workspace.id,
      server_id: 'srv-rpc',
    })) as { resource: Record<string, unknown> }

    expect(rest.statusCode).toBe(200)
    expect(JSON.parse(rest.body).resource.resource_id).toBe('srv-rest')
    expect(rpc.resource.resource_id).toBe('srv-rpc')
    await app.close()
  })
})
