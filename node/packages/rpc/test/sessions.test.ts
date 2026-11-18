import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { createSessionService } from '@ops-agent/core-app'
import {
  applySchema,
  openDatabase,
  readSchemaFile,
  sessions,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { createRpcGateway, RpcError } from '../src'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-rpc-'))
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

function gateway(db: any) {
  const sessions = createSessionService(db)
  return createRpcGateway({
    services: {
      sessions: { list: (payload: any) => sessions.list(payload) },
      'sessions.messages': { list: (payload: any) => sessions.messages(payload.session_id) },
    },
  })
}

describe('generic rpc gateway', () => {
  it('dispatches sessions.list through the manifest', async () => {
    const { db } = createDatabase()
    db.insert(sessions)
      .values({
        id: 's-1',
        title: '会话',
        permissionMode: 'auto',
        planApproval: false,
        goalMode: false,
        goalMaxRounds: 5,
        shareMemory: true,
        pinned: false,
        unread: false,
      })
      .run()
    const result = await gateway(db).invoke('sessions.list', {})
    expect(result).toEqual([expect.objectContaining({ id: 's-1', title: '会话' })])
  })

  it('returns not_found for unknown methods', async () => {
    const { db } = createDatabase()
    await expect(gateway(db).invoke('nope.list', {})).rejects.toMatchObject({
      code: 'not_found',
    })
  })

  it('returns unavailable for manifest methods without a service', async () => {
    const { db } = createDatabase()
    await expect(gateway(db).invoke('sessions.create', {})).rejects.toBeInstanceOf(RpcError)
    await expect(gateway(db).invoke('sessions.create', {})).rejects.toMatchObject({
      code: 'unavailable',
    })
  })

  it('rejects streaming methods through invoke', async () => {
    const { db } = createDatabase()
    await expect(gateway(db).invoke('runs.events', {})).rejects.toMatchObject({
      code: 'invalid_argument',
    })
  })

  it('reports a missing stream handler as unavailable', async () => {
    const { db } = createDatabase()
    await expect(gateway(db).subscribe('runs.events', {}, () => undefined)).rejects.toMatchObject({
      code: 'unavailable',
    })
  })
})
