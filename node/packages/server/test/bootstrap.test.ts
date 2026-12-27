import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  approvals,
  createApproval,
  createRun,
  getSecret,
  listModelProviders,
  listRunEvents,
  listServerTargets,
  openDatabase,
  readSchemaFile,
  runs,
  sessions,
  upsertModelProvider,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import {
  backfillApprovalDecidedEvents,
  bootstrapModelProvider,
  bootstrapSeeds,
  applyEnvFile,
  recoverInterruptedRuns,
} from '../src/bootstrap'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-bootstrap-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return { db: handle.db, dir }
}

const encrypt = (value: string) => `enc:${value}`

describe('bootstrapModelProvider', () => {
  it('creates a default provider and secret from the env file', () => {
    const { db, dir } = setup()
    const envFile = join(dir, 'bootstrap.env')
    writeFileSync(
      envFile,
      [
        'OPS_AGENT_BASE_URL=http://127.0.0.1:9000/v1',
        'OPS_AGENT_MODEL=e2e-model',
        'OPS_AGENT_API_KEY=sk-test',
      ].join('\n'),
    )

    const result = bootstrapModelProvider(db, { encrypt }, { envFile, env: {} })

    expect(result).toMatchObject({ created: true, model: 'e2e-model' })
    const providers = listModelProviders(db)
    expect(providers).toHaveLength(1)
    expect(providers[0]).toMatchObject({
      name: '默认模型服务',
      baseUrl: 'http://127.0.0.1:9000/v1',
      model: 'e2e-model',
      isDefault: true,
      enabled: true,
    })
    expect(getSecret(db, `secret://model/${providers[0]?.id}/apiKey`)?.ciphertext).toBe(
      'enc:sk-test',
    )
  })

  it('does not create a second provider or overwrite an existing one', () => {
    const { db, dir } = setup()
    const envFile = join(dir, 'bootstrap.env')
    writeFileSync(
      envFile,
      ['OPS_AGENT_BASE_URL=http://127.0.0.1:9000/v1', 'OPS_AGENT_MODEL=e2e-model'].join('\n'),
    )
    bootstrapModelProvider(db, { encrypt }, { envFile, env: {} })
    const again = bootstrapModelProvider(db, { encrypt }, { envFile, env: {} })
    expect(again.created).toBe(false)
    expect(listModelProviders(db)).toHaveLength(1)

    const { db: other, dir: otherDir } = setup()
    upsertModelProvider(other, { name: '用户模型', baseUrl: 'https://user', model: 'user-model' })
    const envFile2 = join(otherDir, 'bootstrap.env')
    writeFileSync(envFile2, 'OPS_AGENT_BASE_URL=https://env\nOPS_AGENT_MODEL=env-model\n')
    const result = bootstrapModelProvider(other, { encrypt }, { envFile: envFile2, env: {} })
    expect(result.created).toBe(false)
    expect(listModelProviders(other)).toHaveLength(1)
    expect(listModelProviders(other)[0]?.name).toBe('用户模型')
  })

  it('ignores incomplete configuration', () => {
    const { db } = setup()
    expect(bootstrapModelProvider(db, { encrypt }, { env: {} })).toEqual({
      created: false,
      providerId: null,
      model: null,
    })
    expect(
      bootstrapModelProvider(db, { encrypt }, { env: { OPS_AGENT_MODEL: 'm' } }),
    ).toMatchObject({ created: false })
  })
})

describe('bootstrapSeeds', () => {
  it('does not seed a placeholder server when OPS_AGENT_TARGET_HOSTS is unset', () => {
    const { db } = setup()
    const result = bootstrapSeeds(db, { env: {} })
    expect(result.servers).toBe(0)
    expect(listServerTargets(db)).toHaveLength(0)
  })

  it('seeds only the aliases explicitly configured in OPS_AGENT_TARGET_HOSTS', () => {
    const { db } = setup()
    const result = bootstrapSeeds(db, {
      env: { OPS_AGENT_TARGET_HOSTS: 'alpha, beta' },
    })
    expect(result.servers).toBe(2)
    expect(listServerTargets(db).map((row) => row.alias).sort()).toEqual(['alpha', 'beta'])
  })
})

describe('backfillApprovalDecidedEvents', () => {
  it('为已决策但缺少事件的审批补记 approval_decided，且重复执行幂等', () => {
    const { db } = setup()
    db.insert(sessions)
      .values({
        id: 's-1',
        title: '历史会话',
        permissionMode: 'auto',
        planApproval: false,
        goalMode: false,
        goalMaxRounds: 10,
        shareMemory: true,
        pinned: false,
        unread: false,
      })
      .run()
    const run = createRun(db, { sessionId: 's-1', question: '重启服务' })
    const approval = createApproval(db, {
      runId: run.id,
      callId: 'call-1',
      toolName: 'run_shell',
      arguments: { command: 'systemctl restart nginx' },
      summary: '重启 nginx',
      sessionId: 's-1',
    })
    db.update(approvals).set({ status: 'executed', decidedBy: 'user' }).where(eq(approvals.id, approval.id)).run()

    expect(backfillApprovalDecidedEvents(db)).toBe(1)
    const events = listRunEvents(db, run.id).filter(
      (event) => event.kind === 'approval_decided',
    )
    expect(events).toHaveLength(1)
    expect(events[0]?.payload).toMatchObject({
      approval_id: approval.id,
      decision: 'approved',
      decided_by: 'user',
    })
    expect(backfillApprovalDecidedEvents(db)).toBe(0)
  })
})

describe('recoverInterruptedRuns', () => {
  it('把重启前的进行中运行标记为失败，并同步会话的最近运行状态', () => {
    const { db } = setup()
    db.insert(sessions)
      .values({
        id: 's-boot',
        title: '中断会话',
        permissionMode: 'auto',
        planApproval: false,
        goalMode: false,
        goalMaxRounds: 10,
        shareMemory: true,
        pinned: false,
        unread: false,
        lastRunStatus: 'running',
      })
      .run()
    const run = createRun(db, { sessionId: 's-boot', question: '重启服务' })
    db.update(runs).set({ status: 'running' }).where(eq(runs.id, run.id)).run()

    expect(recoverInterruptedRuns(db)).toBe(1)

    const recovered = db.select().from(runs).where(eq(runs.id, run.id)).get()
    expect(recovered?.status).toBe('failed')
    expect(recovered?.error).toBe('后端重启，运行已中断')
    const session = db.select().from(sessions).where(eq(sessions.id, 's-boot')).get()
    expect(session?.lastRunStatus).toBe('failed')
    expect(session?.unread).toBe(true)
  })

  it('修复历史上只改了 runs、没同步会话的僵尸执行中状态', () => {
    const { db } = setup()
    db.insert(sessions)
      .values({
        id: 's-zombie',
        title: '僵尸会话',
        permissionMode: 'auto',
        planApproval: false,
        goalMode: false,
        goalMaxRounds: 10,
        shareMemory: true,
        pinned: false,
        unread: false,
        lastRunStatus: 'running',
      })
      .run()
    const run = createRun(db, { sessionId: 's-zombie', question: '旧运行' })
    db.update(runs).set({ status: 'failed' }).where(eq(runs.id, run.id)).run()

    expect(recoverInterruptedRuns(db)).toBe(0)
    const session = db.select().from(sessions).where(eq(sessions.id, 's-zombie')).get()
    expect(session?.lastRunStatus).toBe('failed')
    expect(session?.unread).toBe(true)
  })
})

describe('applyEnvFile', () => {  it('补进缺失的键，但不覆盖已有环境变量', () => {
    const { dir } = setup()
    const envFile = join(dir, 'desktop.env')
    writeFileSync(
      envFile,
      ['OPS_AGENT_TEST_TOKEN=from-file', 'OPS_AGENT_TEST_KEEP=from-file'].join('\n'),
    )
    const previous = process.env.OPS_AGENT_TEST_KEEP
    process.env.OPS_AGENT_TEST_KEEP = 'from-env'
    try {
      expect(applyEnvFile(envFile)).toBe(1)
      expect(process.env.OPS_AGENT_TEST_TOKEN).toBe('from-file')
      expect(process.env.OPS_AGENT_TEST_KEEP).toBe('from-env')
    } finally {
      delete process.env.OPS_AGENT_TEST_TOKEN
      if (previous === undefined) delete process.env.OPS_AGENT_TEST_KEEP
      else process.env.OPS_AGENT_TEST_KEEP = previous
    }
  })

  it('文件不存在时不做任何事', () => {
    expect(applyEnvFile('/nonexistent/ops-agent.env')).toBe(0)
  })
})
