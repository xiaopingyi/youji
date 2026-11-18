import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createWorkspace,
  enqueueJob,
  getJob,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { createEndpointWithToken } from '@ops-agent/core-agent'

import { buildApp } from '../../server/src/app'
import { AgentClient } from '../src/client'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const apps: Array<{ close(): Promise<unknown> }> = []

function setup(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-client-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => undefined)
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function startServer(db: ReturnType<typeof setup>['db']) {
  const app = buildApp({ db, apiToken: null, logger: false })
  await app.listen({ port: 0, host: '127.0.0.1' })
  apps.push(app)
  const address = app.server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return `http://127.0.0.1:${port}`
}

async function connectedClient(server: string, dir: string) {
  const client = new AgentClient({ server, token: '', stateDir: dir })
  return client
}

describe('Node 被控端与后端协议', () => {
  it('注册后执行命令任务并上报结果', async () => {
    const handle = setup()
    const { db } = handle
    const dir = dirs[dirs.length - 1] as string
    const workspace = createWorkspace(db, { name: 'Agent 项目' })
    const { endpoint, token } = createEndpointWithToken(db, {
      workspaceId: workspace.id,
      name: 'Agent 端点',
      serverAlias: 'agent-node',
    })
    const server = await startServer(db)
    const client = await connectedClient(server, dir)
    await client.enroll(token)
    expect(client.endpointId).toBe(endpoint.id)

    const job = enqueueJob(db, {
      endpointId: endpoint.id,
      workspaceId: workspace.id,
      serverAlias: 'agent-node',
      command: 'echo node-agent-ok',
      timeoutSeconds: 5,
    })
    expect(await client.runOnce(0)).toBe(true)
    const done = getJob(db, job.id)
    expect(done?.status).toBe('succeeded')
    expect(done?.stdout).toContain('node-agent-ok')
  })

  it('session_open/exec 复用持久 shell', async () => {
    const handle = setup()
    const { db } = handle
    const dir = dirs[dirs.length - 1] as string
    const workspace = createWorkspace(db, { name: 'Agent 会话' })
    const { endpoint, token } = createEndpointWithToken(db, {
      workspaceId: workspace.id,
      name: 'Agent 端点',
      serverAlias: 'agent-session',
    })
    const server = await startServer(db)
    const client = await connectedClient(server, dir)
    await client.enroll(token)

    const enqueue = (kind: string, command: string, sessionKey?: string) =>
      enqueueJob(db, {
        endpointId: endpoint.id,
        workspaceId: workspace.id,
        serverAlias: 'agent-session',
        command,
        kind,
        ...(sessionKey ? { sessionKey } : {}),
        timeoutSeconds: 5,
      })
    const open = enqueue('session_open', '', 's1')
    await client.runOnce(0)
    expect(getJob(db, open.id)?.status).toBe('succeeded')

    const first = enqueue('session_exec', 'export E2E_FLAG=1; cd /tmp; pwd', 's1')
    await client.runOnce(0)
    expect(getJob(db, first.id)?.stdout).toContain('/tmp')

    const second = enqueue('session_exec', 'echo flag=$E2E_FLAG; pwd', 's1')
    await client.runOnce(0)
    const output = getJob(db, second.id)?.stdout ?? ''
    expect(output).toContain('flag=1')
    expect(output).toContain('/tmp')

    const close = enqueue('session_close', '', 's1')
    await client.runOnce(0)
    expect(getJob(db, close.id)?.status).toBe('succeeded')
    client.closeSessions()
  })

  it('文件上传按 offset 拉取并校验 sha256', async () => {
    const handle = setup()
    const { db } = handle
    const dir = dirs[dirs.length - 1] as string
    const workspace = createWorkspace(db, { name: 'Agent 上传' })
    const { endpoint, token } = createEndpointWithToken(db, {
      workspaceId: workspace.id,
      name: 'Agent 端点',
      serverAlias: 'agent-upload',
    })
    const server = await startServer(db)
    const client = await connectedClient(server, dir)
    await client.enroll(token)

    const source = join(dir, 'source.txt')
    const content = 'line-1\nline-2\n'
    writeFileSync(source, content)
    const remotePath = join(dir, 'remote.txt')
    const { createHash } = await import('node:crypto')
    const job = enqueueJob(db, {
      endpointId: endpoint.id,
      workspaceId: workspace.id,
      serverAlias: 'agent-upload',
      command: '',
      kind: 'file_upload',
      timeoutSeconds: 10,
      payload: {
        local_path: source,
        remote_path: remotePath,
        temp_path: `${remotePath}.upload-test`,
        total_bytes: Buffer.byteLength(content),
        sha256: createHash('sha256').update(content).digest('hex'),
        resume: false,
        mode: 0o600,
      },
    })
    expect(await client.runOnce(0)).toBe(true)
    expect(getJob(db, job.id)?.status).toBe('succeeded')
    expect(readFileSync(remotePath, 'utf8')).toBe(content)
  })
})
