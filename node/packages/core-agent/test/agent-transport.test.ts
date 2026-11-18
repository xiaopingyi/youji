import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  enqueueJob,
  expireJobs,
  getJob,
  openDatabase,
  readSchemaFile,
  updateEndpoint,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import {
  AgentAuthError,
  AgentJobError,
  appendOutputFor,
  authenticate,
  claimJobFor,
  createEndpointWithToken,
  enroll,
  heartbeat,
  jobStatusFor,
  refreshSession,
  submitResultFor,
} from '../src/agent-transport'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-transport-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

function enrolledEndpoint(db: OpsDatabase) {
  const created = createEndpointWithToken(db, {
    workspaceId: 'w1',
    name: '端点一',
    serverAlias: 'web-1',
  })
  const result = enroll(db, {
    token: created.token,
    hostname: 'web-1.local',
    agentVersion: '0.1.0',
    capabilities: { shell: true },
  })
  return { endpoint: result.endpoint, sessionToken: result.sessionToken }
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('enrollment and session auth', () => {
  it('exchanges a one-time enrollment token for a session token', () => {
    const db = createDatabase()
    const created = createEndpointWithToken(db, {
      workspaceId: 'w1',
      name: '端点一',
      serverAlias: 'web-1',
    })
    const result = enroll(db, { token: created.token, hostname: 'web-1.local' })
    expect(result.endpoint.status).toBe('active')
    expect(result.endpoint.enrollmentHash).toBeNull()
    const authenticated = authenticate(db, result.sessionToken)
    expect(authenticated.id).toBe(result.endpoint.id)
  })

  it('rejects a reused enrollment token', () => {
    const db = createDatabase()
    const created = createEndpointWithToken(db, {
      workspaceId: 'w1',
      name: '端点一',
      serverAlias: 'web-1',
    })
    enroll(db, { token: created.token })
    expect(() => enroll(db, { token: created.token })).toThrow(AgentAuthError)
  })

  it('rejects invalid tokens', () => {
    const db = createDatabase()
    expect(() => authenticate(db, 'bad')).toThrow('无效')
    expect(() => enroll(db, { token: 'bad' })).toThrow(AgentAuthError)
  })

  it('rejects disabled endpoints', () => {
    const db = createDatabase()
    const created = createEndpointWithToken(db, {
      workspaceId: 'w1',
      name: '端点一',
      serverAlias: 'web-1',
    })
    updateEndpoint(db, created.endpoint.id, { status: 'disabled' })
    expect(() => enroll(db, { token: created.token })).toThrow('停用')
  })

  it('rejects expired enrollment tokens', () => {
    const db = createDatabase()
    const created = createEndpointWithToken(db, {
      workspaceId: 'w1',
      name: '端点一',
      serverAlias: 'web-1',
    })
    updateEndpoint(db, created.endpoint.id, { enrollmentExpiresAt: '2020-01-01 00:00:00' })
    expect(() => enroll(db, { token: created.token })).toThrow('过期')
  })

  it('updates heartbeat fields', () => {
    const db = createDatabase()
    const { sessionToken } = enrolledEndpoint(db)
    const endpoint = heartbeat(db, {
      token: sessionToken,
      hostname: 'new-host',
      agentVersion: '0.2.0',
      capabilities: { shell: true, upload: true },
    })
    expect(endpoint.hostname).toBe('new-host')
    expect(endpoint.agentVersion).toBe('0.2.0')
    expect(endpoint.lastSeenAt).toBeTruthy()
  })

  it('rotates the session token and invalidates the old one', () => {
    const db = createDatabase()
    const { sessionToken } = enrolledEndpoint(db)
    const refreshed = refreshSession(db, sessionToken)
    expect(() => authenticate(db, sessionToken)).toThrow('无效')
    expect(authenticate(db, refreshed.sessionToken).status).toBe('active')
  })
})

describe('job queue', () => {
  function withJob(db: OpsDatabase, overrides: Record<string, unknown> = {}) {
    const { endpoint, sessionToken } = enrolledEndpoint(db)
    const job = enqueueJob(db, {
      endpointId: endpoint.id,
      workspaceId: endpoint.workspaceId,
      serverAlias: endpoint.serverAlias,
      command: 'df -h',
      ...overrides,
    })
    return { endpoint, sessionToken, job }
  }

  it('claims a queued job and does not claim it twice', () => {
    const db = createDatabase()
    const { sessionToken, job } = withJob(db)
    const claimed = claimJobFor(db, sessionToken)
    expect(claimed?.id).toBe(job.id)
    expect(claimed?.status).toBe('claimed')
    expect(claimJobFor(db, sessionToken)).toBeNull()
  })

  it('appends output with the job limit', () => {
    const db = createDatabase()
    const { sessionToken, job } = withJob(db, { maxOutputChars: 10 })
    claimJobFor(db, sessionToken)
    appendOutputFor(db, sessionToken, job.id, '0123456789abcdef')
    const updated = getJob(db, job.id)
    expect(updated?.partialStdout).toBe('6789abcdef')
    expect(updated?.progressBytes).toBe(16)
  })

  it('submits a successful result', () => {
    const db = createDatabase()
    const { sessionToken, job } = withJob(db)
    claimJobFor(db, sessionToken)
    const finished = submitResultFor(db, sessionToken, job.id, {
      status: 'succeeded',
      exitCode: 0,
      stdout: 'ok',
    })
    expect(finished.status).toBe('succeeded')
    expect(finished.stdout).toBe('ok')
    expect(finished.finishedAt).toBeTruthy()
  })

  it('turns a non-zero exit into a failure', () => {
    const db = createDatabase()
    const { sessionToken, job } = withJob(db)
    claimJobFor(db, sessionToken)
    const finished = submitResultFor(db, sessionToken, job.id, {
      status: 'succeeded',
      exitCode: 1,
      stderr: 'boom',
    })
    expect(finished.status).toBe('failed')
  })

  it('rejects jobs belonging to another endpoint', () => {
    const db = createDatabase()
    const first = withJob(db)
    const second = createEndpointWithToken(db, {
      workspaceId: 'w1',
      name: '端点二',
      serverAlias: 'db-1',
    })
    const secondSession = enroll(db, { token: second.token }).sessionToken
    expect(() => jobStatusFor(db, secondSession, first.job.id)).toThrow(AgentJobError)
  })

  it('expires claimed jobs past their deadline', () => {
    const db = createDatabase()
    const { sessionToken, job } = withJob(db, { expiresAt: '2020-01-01 00:00:00' })
    claimJobFor(db, sessionToken)
    expireJobs(db)
    expect(getJob(db, job.id)?.status).toBe('timeout')
  })
})
