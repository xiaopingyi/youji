import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createSession,
  devices,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { bindFirstDevice, hashDeviceToken } from '../src/device-auth'
import { startParentPortRpc } from '../src/rpc-parent-port'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
let dataDirSnapshot: string | undefined

beforeEach(() => {
  dataDirSnapshot = process.env.OPS_AGENT_DATA_DIR
})

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (dataDirSnapshot === undefined) delete process.env.OPS_AGENT_DATA_DIR
  else process.env.OPS_AGENT_DATA_DIR = dataDirSnapshot
})

function setup(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-rpc-parent-'))
  dirs.push(dir)
  process.env.OPS_AGENT_DATA_DIR = dir
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

function fakePort() {
  let listener: ((message: { data: unknown }) => void) | null = null
  const pending = new Map<string, (message: Record<string, unknown>) => void>()
  return {
    port: {
      on(event: 'message', next: (message: { data: unknown }) => void) {
        if (event === 'message') listener = next
      },
      postMessage(message: unknown) {
        const data = message as Record<string, unknown>
        const resolve = pending.get(String(data.id))
        if (resolve) {
          pending.delete(String(data.id))
          resolve(data)
        }
      },
    },
    call(message: Record<string, unknown>): Promise<Record<string, unknown>> {
      return new Promise((resolve) => {
        pending.set(String(message.id), resolve)
        listener?.({ data: message })
      })
    },
  }
}

describe('MessagePort RPC 权限与租约', () => {
  it('写操作按会话租约拒绝其他设备，并拒绝未认证调用', async () => {
    const handle = setup()
    const session = createSession(handle.db, { title: '测试会话', permissionMode: 'auto' })
    const { token: tokenA } = bindFirstDevice(handle.db, { name: 'Mac' })
    handle.db
      .insert(devices)
      .values({
        id: 'dev_second',
        name: 'iPhone',
        platform: 'ios',
        tokenHash: hashDeviceToken('token-b'),
        role: 'operator',
        status: 'active',
        createdAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        approvedAt: new Date().toISOString(),
      })
      .run()

    const { port, call } = fakePort()
    startParentPortRpc(port, handle.db)

    const first = await call({
      type: 'rpc',
      id: 1,
      method: 'sessions.update',
      payload: { session_id: session.id, patch: { title: 'A 设备修改' } },
      authorization: `Bearer ${tokenA}`,
    })
    expect(first.ok).toBe(true)

    const second = await call({
      type: 'rpc',
      id: 2,
      method: 'sessions.update',
      payload: { session_id: session.id, patch: { title: 'B 设备修改' } },
      authorization: 'Bearer token-b',
    })
    expect(second.ok).toBe(false)
    expect((second.error as { code: string }).code).toBe('conflict')

    const anonymous = await call({
      type: 'rpc',
      id: 3,
      method: 'sessions.update',
      payload: { session_id: session.id, patch: { title: '匿名修改' } },
    })
    expect(anonymous.ok).toBe(false)
    expect((anonymous.error as { code: string }).code).toBe('unauthenticated')
  })
})
