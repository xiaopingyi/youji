import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { AgentAuthError, AgentJobError, createEndpointWithToken } from '@ops-agent/core-agent'
import {
  applySchema,
  enqueueJob,
  getJob,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import {
  createAgentProtocolService,
  type AgentProtocolService,
} from '../src/services/agent-protocol'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-protocol-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

interface EnrolledFixture {
  db: OpsDatabase
  service: AgentProtocolService
  endpointId: string
  sessionToken: string
}

function setupEnrolled(): EnrolledFixture {
  const db = createDatabase()
  const service = createAgentProtocolService(db)
  const created = createEndpointWithToken(db, {
    workspaceId: 'w1',
    name: '端点一',
    serverAlias: 'web-1',
  })
  const enrolled = service.enroll({
    token: created.token,
    hostname: 'web-1.local',
    agent_version: '0.3.0',
    capabilities: { shell: true },
  })
  return {
    db,
    service,
    endpointId: enrolled.endpoint.id,
    sessionToken: enrolled.session_token,
  }
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('agent protocol service', () => {
  it('使用 createEndpointWithToken 签发的一次性令牌完成注册', () => {
    const db = createDatabase()
    const service = createAgentProtocolService(db)
    const created = createEndpointWithToken(db, {
      workspaceId: 'w1',
      name: '端点一',
      serverAlias: 'web-1',
    })

    const result = service.enroll({
      token: created.token,
      hostname: 'web-1.local',
      agent_version: '0.3.0',
      capabilities: { shell: true, upload: true },
    })

    expect(result.session_token).toBeTruthy()
    expect(result.session_token).not.toBe(created.token)
    expect(result.expires_at).toBeTruthy()
    expect(result.endpoint).toMatchObject({
      id: created.endpoint.id,
      workspace_id: 'w1',
      server_alias: 'web-1',
      status: 'active',
      hostname: 'web-1.local',
      agent_version: '0.3.0',
      capabilities: { shell: true, upload: true },
      enrollment_prefix: null,
    })
    // 注册令牌一次性使用，再次注册被拒绝。
    expect(() => service.enroll({ token: created.token })).toThrow(AgentAuthError)
  })

  it('me 返回当前端点，heartbeat 更新元数据，refresh 轮换会话令牌', () => {
    const { service, endpointId, sessionToken } = setupEnrolled()

    const me = service.me({ token: sessionToken })
    expect(me.endpoint.id).toBe(endpointId)
    expect(me.endpoint.status).toBe('active')

    const beat = service.heartbeat({
      token: sessionToken,
      hostname: 'web-2.local',
      agent_version: '0.3.1',
    })
    expect(beat.endpoint.hostname).toBe('web-2.local')
    expect(beat.endpoint.agent_version).toBe('0.3.1')
    expect(service.me({ token: sessionToken }).endpoint.hostname).toBe('web-2.local')

    const refreshed = service.refresh({ token: sessionToken })
    expect(refreshed.session_token).not.toBe(sessionToken)
    expect(refreshed.endpoint.id).toBe(endpointId)
    // 旧令牌在轮换后立即失效。
    expect(() => service.me({ token: sessionToken })).toThrow(AgentAuthError)
    expect(service.me({ token: refreshed.session_token }).endpoint.id).toBe(endpointId)
  })

  it('claim 领取排队任务，重复领取返回 null', () => {
    const { db, service, endpointId, sessionToken } = setupEnrolled()
    const queued = enqueueJob(db, {
      endpointId,
      workspaceId: 'w1',
      serverAlias: 'web-1',
      command: 'uptime',
    })

    const claimed = service.claim({ token: sessionToken })
    expect(claimed.job).toMatchObject({ id: queued.id, status: 'claimed' })
    expect(claimed.job?.command).toBe('uptime')
    expect(claimed.job?.claimed_at).toBeTruthy()

    expect(service.claim({ token: sessionToken }).job).toBeNull()
    expect(service.jobGet({ token: sessionToken, job_id: queued.id }).job.status).toBe('claimed')
  })

  it('jobUpload、jobOutput、jobProgress、jobResult 串起执行回报', () => {
    const { db, service, endpointId, sessionToken } = setupEnrolled()
    const queued = enqueueJob(db, {
      endpointId,
      workspaceId: 'w1',
      serverAlias: 'web-1',
      command: 'deploy.sh',
      kind: 'upload',
      payload: {
        remote_path: '/srv/app.tar',
        temp_path: '/tmp/app.tar.part',
        total_bytes: 4096,
        sha256: 'a'.repeat(64),
        resume: true,
        mode: 0o640,
      },
    })
    service.claim({ token: sessionToken })

    const manifest = service.jobUpload({ token: sessionToken, job_id: queued.id })
    expect(manifest).toEqual({
      remote_path: '/srv/app.tar',
      temp_path: '/tmp/app.tar.part',
      total_bytes: 4096,
      sha256: 'a'.repeat(64),
      resume: true,
      mode: 0o640,
    })

    service.jobOutput({ token: sessionToken, job_id: queued.id, chunk: 'uploading 50%\n' })
    service.jobOutput({ token: sessionToken, job_id: queued.id, chunk: 'done\n' })
    expect(getJob(db, queued.id)?.partialStdout).toBe('uploading 50%\ndone\n')

    // 进度按 total_bytes 截断，避免被控端上报越界。
    service.jobProgress({ token: sessionToken, job_id: queued.id, uploaded: 999_999 })
    expect(getJob(db, queued.id)?.progressBytes).toBe(4096)

    const result = service.jobResult({
      token: sessionToken,
      job_id: queued.id,
      status: 'succeeded',
      exit_code: 0,
      stdout: 'ok',
      stderr: '',
      error: null,
      truncated: false,
    })
    expect(result.job.status).toBe('succeeded')
    expect(result.job.exit_code).toBe(0)
    expect(result.job.stdout).toBe('ok')
    expect(getJob(db, queued.id)?.finishedAt).toBeTruthy()
  })

  it('无效令牌、跨端点任务与非法结果状态被拒绝', () => {
    const { db, service, endpointId, sessionToken } = setupEnrolled()

    expect(() => service.me({ token: 'invalid-token' })).toThrow(AgentAuthError)
    expect(() => service.claim({ token: '' })).toThrow(AgentAuthError)
    expect(() => service.me({})).toThrow(AgentAuthError)
    expect(() => service.enroll({ token: 'invalid-enrollment' })).toThrow(AgentAuthError)

    const secondCreated = createEndpointWithToken(db, {
      workspaceId: 'w1',
      name: '端点二',
      serverAlias: 'web-2',
    })
    const second = service.enroll({ token: secondCreated.token })
    const foreign = enqueueJob(db, {
      endpointId: second.endpoint.id,
      workspaceId: 'w1',
      serverAlias: 'web-2',
      command: 'uptime',
    })

    expect(() => service.jobGet({ token: sessionToken, job_id: foreign.id })).toThrow(AgentJobError)
    expect(() =>
      service.jobProgress({ token: sessionToken, job_id: foreign.id, uploaded: 10 }),
    ).toThrow(AgentJobError)
    expect(() => service.jobGet({ token: sessionToken, job_id: 'missing' })).toThrow(AgentJobError)

    const own = enqueueJob(db, {
      endpointId,
      workspaceId: 'w1',
      serverAlias: 'web-1',
      command: 'uptime',
    })
    service.claim({ token: sessionToken })
    expect(() =>
      service.jobResult({ token: sessionToken, job_id: own.id, status: 'bogus' }),
    ).toThrow(AgentJobError)
  })
})
