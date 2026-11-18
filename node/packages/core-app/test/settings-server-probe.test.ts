import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createAccessNode,
  createConnectionLink,
  createServerTarget,
  getServerTarget,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { createRpcBatchHServices } from '../src/services/rpc-batch-h'
import type { RemoteToolExecutor } from '../src/services/remote-executor'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-probe-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const db: OpsDatabase = handle.db
  const server = createServerTarget(db, {
    alias: 'web-1',
    name: 'web-1',
    address: '10.0.0.11',
    sshUser: 'ops',
    passwordCiphertext: 'cipher',
  })
  return { db, server }
}

function executor(result: {
  stdout: string
  stderr: string
  code: number | null
}): RemoteToolExecutor {
  return {
    backupFor: async () => ({}) as never,
    resolveServer: () => null,
    exec: async () => result,
    run: async () => ({ ok: true, content: '' }),
    close: async () => {},
  }
}

describe('settings.connections.test for multi-node links', () => {
  it('rejects bastion and password jump chains without a fake success', async () => {
    const { db, server } = setup()
    const bastion = createAccessNode(db, {
      name: '堡垒机',
      kind: 'bastion',
      address: '10.0.0.3',
      sshUser: 'ops',
      sshPort: 22,
      authMethod: 'agent',
      flow: {},
      enabled: true,
    })
    const bastionLink = createConnectionLink(db, {
      name: '堡垒链路',
      targetId: server.id,
      nodeIds: [bastion.id],
      enabled: true,
    })
    const services = createRpcBatchHServices(db, {
      encrypt: (value) => value,
      decrypt: () => 'password',
    })
    await expect(
      services['settings.connections']!.test!({ link_id: bastionLink.id }),
    ).rejects.toMatchObject({ code: 'unavailable' })

    const passwordJump = createAccessNode(db, {
      name: '密码跳板',
      kind: 'jump',
      address: '10.0.0.4',
      sshUser: 'ops',
      sshPort: 22,
      authMethod: 'password',
      passwordCiphertext: 'cipher',
      enabled: true,
    })
    const passwordLink = createConnectionLink(db, {
      name: '密码链路',
      targetId: server.id,
      nodeIds: [passwordJump.id],
      enabled: true,
    })
    await expect(
      services['settings.connections']!.test!({ link_id: passwordLink.id }),
    ).rejects.toMatchObject({ code: 'unavailable' })
  })
})

describe('settings.servers.test through the remote executor', () => {
  it('marks a target healthy when the probe succeeds', async () => {
    const { db, server } = setup()
    const services = createRpcBatchHServices(
      db,
      { encrypt: (value) => value, decrypt: () => 'password' },
      executor({ stdout: '__ops_agent_ok__', stderr: '', code: 0 }),
    )
    const result = (await services['settings.servers']!.test!({ target_id: server.id })) as any
    expect(result.ok).toBe(true)
    expect(result.latency_ms).toBeGreaterThanOrEqual(0)
    expect(getServerTarget(db, server.id)?.lastTestOk).toBe(true)
    expect(getServerTarget(db, server.id)?.lastTestedAt).toBeTruthy()
  })

  it('records the executor error for jump/OTP failures', async () => {
    const { db, server } = setup()
    const services = createRpcBatchHServices(
      db,
      { encrypt: (value) => value, decrypt: () => 'password' },
      executor({ stdout: '', stderr: '跳板密码认证需要交互式通道', code: -1 }),
    )
    const result = (await services['settings.servers']!.test!({ target_id: server.id })) as any
    expect(result.ok).toBe(false)
    expect(result.error).toContain('跳板密码认证')
    expect(getServerTarget(db, server.id)?.lastTestOk).toBe(false)
    expect(getServerTarget(db, server.id)?.lastTestError).toContain('跳板密码认证')
  })
})
