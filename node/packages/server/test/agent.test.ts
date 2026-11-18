import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { createEndpointWithToken } from '@ops-agent/core-agent'
import {
  applySchema,
  enqueueJob,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-api-'))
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

async function enrolled(app: any, db: any) {
  const created = createEndpointWithToken(db, {
    workspaceId: 'w1',
    name: '端点一',
    serverAlias: 'web-1',
  })
  const response = await app.inject({
    method: 'POST',
    url: '/api/agent/enroll',
    payload: { token: created.token, hostname: 'web-1.local', agent_version: '0.1.0' },
  })
  return { endpoint: created.endpoint, sessionToken: response.json().session_token }
}

describe('agent transport api', () => {
  it('enrolls an endpoint and reports itself', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const { sessionToken } = await enrolled(app, db)
    const me = await app.inject({
      method: 'GET',
      url: '/api/agent/me',
      headers: { authorization: `Bearer ${sessionToken}` },
    })
    expect(me.statusCode).toBe(200)
    expect(me.json().endpoint).toMatchObject({ status: 'active', hostname: 'web-1.local' })
    await app.close()
  })

  it('rejects missing and invalid bearer tokens', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const missing = await app.inject({ method: 'GET', url: '/api/agent/me' })
    expect(missing.statusCode).toBe(401)
    const invalid = await app.inject({
      method: 'GET',
      url: '/api/agent/me',
      headers: { authorization: 'Bearer bad' },
    })
    expect(invalid.statusCode).toBe(401)
    await app.close()
  })

  it('updates heartbeat fields', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const { sessionToken } = await enrolled(app, db)
    const response = await app.inject({
      method: 'POST',
      url: '/api/agent/heartbeat',
      headers: { authorization: `Bearer ${sessionToken}` },
      payload: { hostname: 'new-host', agent_version: '0.2.0' },
    })
    expect(response.json().endpoint).toMatchObject({
      hostname: 'new-host',
      agent_version: '0.2.0',
    })
    await app.close()
  })

  it('refreshes a session token', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const { sessionToken } = await enrolled(app, db)
    const refreshed = await app.inject({
      method: 'POST',
      url: '/api/agent/refresh',
      headers: { authorization: `Bearer ${sessionToken}` },
    })
    expect(refreshed.statusCode).toBe(200)
    const old = await app.inject({
      method: 'GET',
      url: '/api/agent/me',
      headers: { authorization: `Bearer ${sessionToken}` },
    })
    expect(old.statusCode).toBe(401)
    await app.close()
  })

  it('claims a job, appends output and submits a result', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const { endpoint, sessionToken } = await enrolled(app, db)
    const job = enqueueJob(db, {
      endpointId: endpoint.id,
      workspaceId: 'w1',
      serverAlias: 'web-1',
      command: 'df -h',
    })
    const claimed = await app.inject({
      method: 'POST',
      url: '/api/agent/jobs/claim',
      headers: { authorization: `Bearer ${sessionToken}` },
      payload: {},
    })
    expect(claimed.json().job).toMatchObject({ id: job.id, status: 'claimed' })

    const output = await app.inject({
      method: 'POST',
      url: `/api/agent/jobs/${job.id}/output`,
      headers: { authorization: `Bearer ${sessionToken}` },
      payload: { chunk: 'partial' },
    })
    expect(output.statusCode).toBe(200)

    const result = await app.inject({
      method: 'POST',
      url: `/api/agent/jobs/${job.id}/result`,
      headers: { authorization: `Bearer ${sessionToken}` },
      payload: { status: 'succeeded', exit_code: 0, stdout: 'ok' },
    })
    expect(result.json().job).toMatchObject({ status: 'succeeded', stdout: 'ok' })
    await app.close()
  })

  it('rejects jobs from another endpoint', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const first = await enrolled(app, db)
    const other = createEndpointWithToken(db, {
      workspaceId: 'w1',
      name: '端点二',
      serverAlias: 'db-1',
    })
    const otherSession = (
      await app.inject({
        method: 'POST',
        url: '/api/agent/enroll',
        payload: { token: other.token },
      })
    ).json().session_token
    const job = enqueueJob(db, {
      endpointId: first.endpoint.id,
      workspaceId: 'w1',
      serverAlias: 'web-1',
      command: 'df',
    })
    const response = await app.inject({
      method: 'GET',
      url: `/api/agent/jobs/${job.id}`,
      headers: { authorization: `Bearer ${otherSession}` },
    })
    expect(response.statusCode).toBe(409)
    await app.close()
  })

  it('returns upload manifests from job payloads', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const { endpoint, sessionToken } = await enrolled(app, db)
    const job = enqueueJob(db, {
      endpointId: endpoint.id,
      workspaceId: 'w1',
      serverAlias: 'web-1',
      command: 'upload',
      kind: 'file_upload',
      payload: { remote_path: '/tmp/a', total_bytes: 10, sha256: 'abc', mode: 420 },
    })
    const response = await app.inject({
      method: 'GET',
      url: `/api/agent/jobs/${job.id}/upload`,
      headers: { authorization: `Bearer ${sessionToken}` },
    })
    expect(response.json()).toMatchObject({
      remote_path: '/tmp/a',
      total_bytes: 10,
      sha256: 'abc',
    })
    await app.close()
  })

  it('exposes agent endpoints and jobs for ops', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const { endpoint } = await enrolled(app, db)
    const listed = await app.inject({ method: 'GET', url: '/api/ops/agent-endpoints' })
    expect(listed.json()).toHaveLength(1)
    const detail = await app.inject({
      method: 'GET',
      url: `/api/ops/agent-endpoints/${endpoint.id}`,
    })
    expect(detail.json()).toMatchObject({ id: endpoint.id, server_alias: 'web-1' })
    const missing = await app.inject({
      method: 'GET',
      url: '/api/ops/agent-endpoints/missing',
    })
    expect(missing.statusCode).toBe(404)
    await app.close()
  })
})
