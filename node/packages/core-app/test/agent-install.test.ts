import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createWorkspace,
  openDatabase,
  readSchemaFile,
  updateEndpoint,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { createEndpointWithToken } from '@ops-agent/core-agent'

import { installAgentEndpoint } from '../src/services/agent-install'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase() {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-install-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('agent endpoint auto install', () => {
  it('installs through the SSH executor and waits for the heartbeat', async () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '生产' })
    const created = createEndpointWithToken(db, {
      workspaceId: workspace.id,
      name: '边缘节点',
      serverAlias: 'srv-a',
      ttlHours: null,
    })
    expect(created.endpoint.enrollmentExpiresAt).toBeNull()
    const dir = mkdtempSync(join(tmpdir(), 'ops-agent-client-'))
    dirs.push(dir)
    const clientPath = join(dir, 'agent-client.mjs')
    writeFileSync(clientPath, 'console.log("agent")\n')

    const executor = {
      exec: async (_host: string, command: string) => {
        if (command.includes('UID:')) {
          return { stdout: 'UID:0\nNODE:/usr/bin/node\nSYSTEMCTL:/usr/bin/systemctl\n', stderr: '', code: 0 }
        }
        if (command.includes('systemctl is-active')) {
          updateEndpoint(db, created.endpoint.id, { status: 'active' })
          return { stdout: 'active\n', stderr: '', code: 0 }
        }
        return { stdout: 'ok\n', stderr: '', code: 0 }
      },
    } as any

    const result = await installAgentEndpoint(db, executor, {
      endpointId: created.endpoint.id,
      serverUrl: 'https://ops.example.com',
      enrollmentToken: created.token,
      agentClientPath: clientPath,
    })
    expect(result.status).toBe('installed')
    expect(result.client_path).toBe('/opt/ops-agent/agent-client.mjs')
    expect(result.service_path).toBe('/etc/systemd/system/ops-agent-client.service')
    expect(result.steps.every((step) => step.ok)).toBe(true)
    expect(result.steps.map((step) => step.label)).toContain('等待心跳')
  })

  it('refuses loopback callback URLs before touching the server', async () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '生产' })
    const created = createEndpointWithToken(db, {
      workspaceId: workspace.id,
      name: '边缘节点',
      serverAlias: 'srv-a',
      ttlHours: null,
    })
    let called = false
    const executor = {
      exec: async () => {
        called = true
        return { stdout: '', stderr: '', code: 0 }
      },
    } as any
    const result = await installAgentEndpoint(db, executor, {
      endpointId: created.endpoint.id,
      serverUrl: 'http://127.0.0.1:8899',
      enrollmentToken: created.token,
      agentClientPath: '/missing/agent-client.mjs',
    })
    expect(result.status).toBe('failed')
    expect(called).toBe(false)
  })
})
