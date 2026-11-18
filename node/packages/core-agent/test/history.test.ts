import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  appendRunEvent,
  applySchema,
  createRun,
  finishRun,
  openDatabase,
  readSchemaFile,
  sessions,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { buildSessionHistory } from '../src/history'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-history-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const db = handle.db
  db.insert(sessions)
    .values({
      id: 's-1',
      title: 's-1',
      permissionMode: 'auto',
      planApproval: false,
      goalMode: false,
      goalMaxRounds: 5,
      shareMemory: true,
      pinned: false,
      unread: false,
    })
    .run()
  return db
}

function failedRunWithTrace(db: OpsDatabase): string {
  const run = createRun(db, { sessionId: 's-1', question: '检查 nas 容器' })
  appendRunEvent(db, run.id, 'tool_call', {
    id: 'call-1',
    name: 'docker_ps',
    arguments: { host: 'nas', limit: 20 },
  })
  appendRunEvent(db, run.id, 'tool_result', {
    id: 'call-1',
    name: 'docker_ps',
    ok: true,
    content: 'emby\tamilys/embyserver\tUp 13 hours',
  })
  appendRunEvent(db, run.id, 'tool_call', {
    id: 'call-2',
    name: 'run_shell',
    arguments: { host: 'nas', command: 'cat .env' },
  })
  appendRunEvent(db, run.id, 'assistant_delta', {
    content: '已确认 pgsql 容器使用 host 网络，下一步检查数据库。',
  })
  finishRun(db, run.id, { status: 'failed', error: '审批已过期' })
  return run.id
}

function traceMessage(db: OpsDatabase, options: Parameters<typeof buildSessionHistory>[3]) {
  const items = buildSessionHistory(db, 's-1', 'system', options)
  return items
    .filter((item) =>
      String(item.message.content ?? '').includes('工具过程'),
    )
    .map((item) => String(item.message.content ?? ''))
    .join('\n')
}

describe('buildSessionHistory 执行过程回填', () => {
  it('新的继续运行会带入失败运行的工具调用与结果', () => {
    const db = setup()
    failedRunWithTrace(db)
    const trace = traceMessage(db, {})
    expect(trace).toContain('docker_ps')
    expect(trace).toContain('emby')
    expect(trace).toContain('cat .env')
    expect(trace).toContain('未执行')
    expect(trace).toContain('审批已过期')
    expect(trace).toContain('已确认 pgsql 容器使用 host 网络')
  })

  it('把中断运行的已执行工具调用作为结构化 tool 消息带回', () => {
    const db = setup()
    failedRunWithTrace(db)
    const items = buildSessionHistory(db, 's-1', 'system')

    const calls = items
      .filter((item) => Array.isArray(item.message.tool_calls))
      .map((item) => item.message.tool_calls![0]!)
    expect(calls.map((call) => call.id)).toEqual(['call-1', 'call-2'])
    expect(calls[0]).toMatchObject({
      name: 'docker_ps',
      arguments: { host: 'nas', limit: 20 },
    })

    const toolResults = items.filter((item) => item.message.role === 'tool')
    expect(toolResults).toHaveLength(2)
    expect(toolResults[0]?.message.tool_call_id).toBe('call-1')
    expect(String(toolResults[0]?.message.content)).toContain('emby')
    expect(String(toolResults[1]?.message.content)).toContain('未执行')
  })

  it('审批恢复带入同一运行的已执行步骤，并排除刚批准的调用', () => {
    const db = setup()
    const runId = failedRunWithTrace(db)
    const trace = traceMessage(db, { traceRunIds: [runId], excludeCallId: 'call-1' })
    expect(trace).not.toContain('docker_ps')
    expect(trace).toContain('cat .env')

    const items = buildSessionHistory(db, 's-1', 'system', {
      traceRunIds: [runId],
      excludeCallId: 'call-1',
    })
    const callIds = items
      .filter((item) => Array.isArray(item.message.tool_calls))
      .flatMap((item) => item.message.tool_calls!.map((call) => call.id))
    expect(callIds).toEqual(['call-2'])
  })

  it('脱敏工具结果中的口令', () => {
    const db = setup()
    const run = createRun(db, { sessionId: 's-1', question: '查看配置' })
    appendRunEvent(db, run.id, 'tool_call', {
      id: 'c1',
      name: 'run_shell',
      arguments: { command: 'cat config' },
    })
    appendRunEvent(db, run.id, 'tool_result', {
      id: 'c1',
      name: 'run_shell',
      ok: true,
      content: 'POSTGRES_PASSWORD=supersecret',
    })
    finishRun(db, run.id, { status: 'failed', error: '中断' })
    const trace = traceMessage(db, { traceRunIds: [run.id] })
    expect(trace).not.toContain('supersecret')
    expect(trace).toContain('[REDACTED]')
  })
})

describe('trace keeps the most recent evidence', () => {
  it('审批恢复回退时保留最近工具结果而不是最早的', () => {
    const db = setup()
    const run = createRun(db, { sessionId: 's-1', question: '长时间排查' })
    for (let index = 0; index < 70; index += 1) {
      appendRunEvent(db, run.id, 'tool_call', {
        id: `call-${index}`,
        name: 'run_shell',
        arguments: { command: `step-${index}` },
      })
      appendRunEvent(db, run.id, 'tool_result', {
        id: `call-${index}`,
        name: 'run_shell',
        ok: true,
        content: `MARKER-${index} ${'x'.repeat(1000)}`,
      })
    }
    finishRun(db, run.id, { status: 'failed', error: '中断' })
    const items = buildSessionHistory(db, 's-1', 'system', { traceRunIds: [run.id] })
    const toolText = items
      .filter((item) => item.message.role === 'tool')
      .map((item) => String(item.message.content ?? ''))
      .join('\n')
    expect(toolText).toContain('MARKER-69')
    expect(toolText).not.toContain('MARKER-0 ')
  })
})
