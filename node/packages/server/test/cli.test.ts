import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createRun,
  createServerTarget,
  createSession,
  openDatabase,
  readSchemaFile,
  upsertModelProvider,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { doctorReport, runCli } from '../src/cli'
import { bindFirstDevice, countActiveDevices } from '../src/device-auth'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function setup(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-cli-'))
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

describe('ops-agent CLI', () => {
  it('doctor 汇总环境检查并给出去向', () => {
    const { db, sqlite } = setup()
    const dir = dirs[dirs.length - 1] as string
    const envFile = join(dir, 'cli.env')
    writeFileSync(envFile, 'OPS_AGENT_MODEL=cli-model\n')
    upsertModelProvider(db, {
      name: '默认模型服务',
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'cli-model',
      enabled: true,
      isDefault: true,
    })
    createServerTarget(db, { alias: 'srv-1', name: 'srv-1', authMethod: 'agent' })

    const report = doctorReport(db, {
      OPS_AGENT_DB: join(dir, 'test.db'),
      OPS_AGENT_ENV_FILE: envFile,
      OPS_AGENT_TSSH: '/bin/sh',
      PATH: '',
    })
    expect(report.ready).toBe(true)
    expect(report.checks.find((item) => item.name === 'model')?.ok).toBe(true)
    expect(report.checks.find((item) => item.name === 'servers')?.detail).toContain('srv-1')
    expect(report.checks.find((item) => item.name === 'tssh')?.ok).toBe(true)
  })

  it('doctor 在缺少模型时标记未就绪', () => {
    const { db, sqlite } = setup()
    const dir = dirs[dirs.length - 1] as string
    const report = doctorReport(db, {
      OPS_AGENT_DB: join(dir, 'test.db'),
      OPS_AGENT_TSSH: '/bin/sh',
      PATH: '',
    })
    expect(report.ready).toBe(false)
    expect(report.checks.find((item) => item.name === 'model')?.ok).toBe(false)
  })

  it('init-db 建表并播种默认数据', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ops-agent-cli-init-'))
    dirs.push(dir)
    const previous = { ...process.env }
    process.env.OPS_AGENT_DB = join(dir, 'cli.db')
    process.env.OPS_AGENT_SCHEMA = schemaPath
    process.env.OPS_AGENT_DATA_DIR = dir
    process.env.OPS_AGENT_ENV_FILE = ''
    try {
      expect(await runCli(['init-db'])).toBe(0)
      const handle = openDatabase(join(dir, 'cli.db'))
      handles.push(handle)
      const agents = handle.db
        .select()
        .from((await import('@ops-agent/core-db')).agents)
        .all()
      expect(agents).toHaveLength(11)
    } finally {
      for (const key of [
        'OPS_AGENT_DB',
        'OPS_AGENT_SCHEMA',
        'OPS_AGENT_DATA_DIR',
        'OPS_AGENT_ENV_FILE',
      ]) {
        if (previous[key] === undefined) delete process.env[key]
        else process.env[key] = previous[key]
      }
    }
  })

  it('device reset 清空设备并生成新的 bootstrap 令牌', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ops-agent-cli-device-'))
    dirs.push(dir)
    const previous = { ...process.env }
    process.env.OPS_AGENT_DB = join(dir, 'cli.db')
    process.env.OPS_AGENT_SCHEMA = schemaPath
    process.env.OPS_AGENT_DATA_DIR = dir
    process.env.OPS_AGENT_ENV_FILE = ''
    try {
      expect(await runCli(['init-db'])).toBe(0)
      const handle = openDatabase(join(dir, 'cli.db'))
      handles.push(handle)
      const { device } = bindFirstDevice(handle.db, { name: 'Mac' })
      expect(device.role).toBe('admin')
      expect(countActiveDevices(handle.db)).toBe(1)

      expect(await runCli(['device', 'reset'])).toBe(0)
      expect(countActiveDevices(handle.db)).toBe(0)
      const tokenPath = join(dir, 'bootstrap-token')
      expect(existsSync(tokenPath)).toBe(true)
      expect(readFileSync(tokenPath, 'utf8').trim()).toBeTruthy()
    } finally {
      for (const key of [
        'OPS_AGENT_DB',
        'OPS_AGENT_SCHEMA',
        'OPS_AGENT_DATA_DIR',
        'OPS_AGENT_ENV_FILE',
      ]) {
        if (previous[key] === undefined) delete process.env[key]
        else process.env[key] = previous[key]
      }
    }
  })

  it('seed-knowledge 与 eval-retrieval 端到端', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ops-agent-cli-kb-'))
    dirs.push(dir)
    const docs = join(dir, 'sample_docs')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(docs, { recursive: true })
    writeFileSync(join(docs, '磁盘手册.md'), '磁盘排查步骤：df 看使用率，再查日志。')
    writeFileSync(
      join(dir, 'eval_cases.jsonl'),
      `${JSON.stringify({ question: '磁盘满了怎么查', expected_title: '磁盘手册' })}\n`,
    )
    const previous = { ...process.env }
    process.env.OPS_AGENT_DB = join(dir, 'kb.db')
    process.env.OPS_AGENT_SCHEMA = schemaPath
    process.env.OPS_AGENT_DATA_DIR = dir
    process.env.OPS_AGENT_KNOWLEDGE_DIR = dir
    process.env.OPS_AGENT_ENV_FILE = ''
    try {
      expect(await runCli(['seed-knowledge'])).toBe(0)
      expect(await runCli(['eval-retrieval'])).toBe(0)
      const handle = openDatabase(join(dir, 'kb.db'))
      handles.push(handle)
      const { listDocuments } = await import('@ops-agent/core-db')
      expect(listDocuments(handle.db, { includeGlobal: true })).toHaveLength(1)
    } finally {
      for (const key of [
        'OPS_AGENT_DB',
        'OPS_AGENT_SCHEMA',
        'OPS_AGENT_DATA_DIR',
        'OPS_AGENT_KNOWLEDGE_DIR',
        'OPS_AGENT_ENV_FILE',
      ]) {
        if (previous[key] === undefined) delete process.env[key]
        else process.env[key] = previous[key]
      }
    }
  })

  it('worker --once 空队列返回 0，缺模型时明确失败', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ops-agent-cli-worker-'))
    dirs.push(dir)
    const previous = { ...process.env }
    process.env.OPS_AGENT_DB = join(dir, 'worker.db')
    process.env.OPS_AGENT_SCHEMA = schemaPath
    process.env.OPS_AGENT_DATA_DIR = dir
    process.env.OPS_AGENT_ENV_FILE = ''
    try {
      expect(await runCli(['worker', '--once'])).toBe(0)
      expect(await runCli(['init-db'])).toBe(0)
      const handle = openDatabase(join(dir, 'worker.db'))
      const session = createSession(handle.db, { title: '待执行', permissionMode: 'auto' })
      createRun(handle.db, { sessionId: session.id, question: '你好' })
      handle.sqlite.close()
      expect(await runCli(['worker', '--once'])).toBe(1)
    } finally {
      for (const key of [
        'OPS_AGENT_DB',
        'OPS_AGENT_SCHEMA',
        'OPS_AGENT_DATA_DIR',
        'OPS_AGENT_ENV_FILE',
      ]) {
        if (previous[key] === undefined) delete process.env[key]
        else process.env[key] = previous[key]
      }
    }
  })

  it('未知命令返回 2，帮助返回 0', async () => {
    expect(await runCli(['--help'])).toBe(0)
    expect(await runCli(['nope'])).toBe(2)
  })
})
