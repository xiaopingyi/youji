import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createServerTarget,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import {
  buildRecordingSpec,
  cleanText,
  createRecording,
  draftSteps,
  extractPrompt,
  isSecretPrompt,
  normalizeInput,
  readRecording,
  recordingPath,
  shellSeen,
} from '../src/services/interaction-recorder'
import { createRpcBatchHServices } from '../src/services/rpc-batch-h'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-recorder-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return { db: handle.db, dataDir: join(dir, 'data') }
}

describe('交互录制文本处理', () => {
  it('清洗 ANSI 转义与控制字符', () => {
    expect(cleanText('\x1b[31m红色\x1b[0m\r\n下一行\x07')).toBe('红色\n下一行')
  })

  it('从菜单里提取编号对应的选项文案', () => {
    const screen = '请选择要访问的设备\n1. 生产网关\n2) 数据库主机\n请输入编号：'
    expect(extractPrompt(screen, '2')).toBe('2. 数据库主机')
    expect(extractPrompt(screen, '{enter}')).toBe('选择要访问的设备')
  })

  it('识别密码与动态口令提示', () => {
    expect(isSecretPrompt('Password: ')).toBe('password')
    expect(isSecretPrompt('请输入动态口令：')).toBe('otp')
    expect(isSecretPrompt('确认使用已保存的密码连接 [Y/n]')).toBeNull()
  })

  it('归一化输入：回车记 {enter}，方向键忽略', () => {
    expect(normalizeInput(Buffer.from('\r'))).toBe('{enter}')
    expect(normalizeInput(Buffer.from('\x1b[A'))).toBeNull()
    expect(normalizeInput(Buffer.from('admin'))).toBe('admin')
  })

  it('检测远端 shell 与组装草稿', () => {
    expect(shellSeen('Last login: now\nops@host:~$ ')).toBe(true)
    expect(shellSeen('请选择：')).toBe(false)
    expect(
      draftSteps([
        { prompt: '2. 数据库主机', send: '2', secret: false, at: 0 },
        { prompt: '密码：', send: '{password}', secret: true, at: 1 },
      ]),
    ).toBe('2. 数据库主机 => 2\n密码： => {password}')
  })
})

describe('交互录制存储与启动', () => {
  it('创建、读取并标记过期草稿', () => {
    const { dataDir } = setup()
    const created = createRecording('target-1', '目标机', { dataDir })
    expect(created.status).toBe('recording')
    const loaded = readRecording(created.recording_id, { dataDir })
    expect(loaded.target_alias).toBe('目标机')
    expect(loaded.stale).toBe(false)
    expect(statSync(recordingPath(created.recording_id, { dataDir })).mode & 0o777).toBe(0o600)
  })

  it('生成可执行录制脚本并带上数据目录', () => {
    const { dataDir } = setup()
    const previous = process.env.OPS_AGENT_DATA_DIR
    process.env.OPS_AGENT_DATA_DIR = dataDir
    try {
      const spec = buildRecordingSpec({ id: 'target-1', alias: '目标机' }, 'rec001', { dataDir })
      expect(spec.recording_id).toBe('rec001')
      expect(spec.command).toContain('record-rec001.command')
      expect(spec.script).toContain(`export OPS_AGENT_DATA_DIR='${dataDir}'`)
      expect(spec.script).toContain('--recording-id')
      expect(statSync(spec.script_path).mode & 0o777).toBe(0o700)
      expect(readFileSync(spec.script_path, 'utf8')).toContain('rec001')
    } finally {
      if (previous === undefined) delete process.env.OPS_AGENT_DATA_DIR
      else process.env.OPS_AGENT_DATA_DIR = previous
    }
  })

  it('RPC 只允许原生 tssh 目标，并返回录制视图', () => {
    const { db, dataDir } = setup()
    const target = createServerTarget(db, {
      alias: 'bastion-target',
      name: '堡垒机目标',
      compatMode: 'native_tssh',
    })
    const plain = createServerTarget(db, { alias: 'plain', name: '普通主机' })
    const services = createRpcBatchHServices(db, {
      decrypt: (value) => value,
      encrypt: (value) => value,
      dataDir,
    })
    const recordings = services['settings.servers.recordings'] as {
      create: (payload: Record<string, unknown>) => unknown
    }
    const failed = (() => {
      try {
        recordings.create({ target_id: plain.id, launch: false })
        return null
      } catch (error) {
        return error as { code?: string; message?: string }
      }
    })()
    expect(failed?.code).toBe('invalid_argument')

    const spec = recordings.create({
      target_id: target.id,
      launch: false,
    }) as Record<string, unknown>
    expect(spec.recording_id).toBeTruthy()
    expect(spec.launched).toBe(false)
    expect(spec.script_path).toBeUndefined()
    const payload = readRecording(String(spec.recording_id), { dataDir })
    expect(payload.target_id).toBe(target.id)
    expect(payload.status).toBe('recording')
  })

  it('非交互终端调用录制会明确拒绝', async () => {
    const { db, dataDir } = setup()
    const target = createServerTarget(db, {
      alias: 'bastion-target',
      name: '堡垒机目标',
      compatMode: 'native_tssh',
    })
    const { recordInteraction } = await import('../src/services/interaction-recorder')
    await expect(
      recordInteraction(db, { targetId: target.id, recordingId: 'rec002' }, { dataDir }),
    ).rejects.toMatchObject({ code: 'invalid_argument' })
  })
})
