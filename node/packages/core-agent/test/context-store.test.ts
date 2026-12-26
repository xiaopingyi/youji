import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createSession,
  getContextRef,
  listSessionContextRefs,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import {
  archiveToolResult,
  cleanupExpiredContextRefs,
  ContextRefNotFound,
  deleteSessionContextRefs,
  enforceContextRefCapacity,
  makeContextRef,
  readContextRefContent,
} from '../src/context-store'
import { archiveTransform } from '../src/executor'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const previousDataDir = process.env.OPS_AGENT_DATA_DIR

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-context-store-'))
  dirs.push(dir)
  process.env.OPS_AGENT_DATA_DIR = dir
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (previousDataDir === undefined) delete process.env.OPS_AGENT_DATA_DIR
  else process.env.OPS_AGENT_DATA_DIR = previousDataDir
})

describe('context store', () => {
  it('大结果 gzip 落盘，模型只看到预览，可按 ref 取回原文', () => {
    const db = createDatabase()
    const session = createSession(db, { title: '上下文会话' })
    const content = 'x'.repeat(100) + 'y'.repeat(9000)
    const stored = archiveToolResult(db, {
      sessionId: session.id,
      runId: 'run-1',
      callId: 'call-1',
      content,
      label: 'run_shell',
    })
    expect(stored.truncated).toBe(true)
    expect(stored.ref).toBe(makeContextRef('run-1', 'call-1'))
    expect(stored.content).toContain('中间省略')
    expect(stored.content.length).toBeLessThan(2500)

    const record = getContextRef(db, stored.ref as string)
    expect(record).toMatchObject({ sessionId: session.id, kind: 'tool_result', label: 'run_shell' })
    expect(existsSync(record?.storagePath as string)).toBe(true)
    expect(readContextRefContent(db, stored.ref as string, session.id)).toBe(content)

    expect(() => readContextRefContent(db, stored.ref as string, 'other-session')).toThrow(
      ContextRefNotFound,
    )
    expect(() => readContextRefContent(db, 'ctx_missing')).toThrow(ContextRefNotFound)
  })

  it('模型预览包含可回读的引用号，完整结果不需要重新执行工具', () => {
    const db = createDatabase()
    const session = createSession(db, { title: '预览引用' })
    const original = `${'x'.repeat(4500)}MIDDLE_EVIDENCE${'y'.repeat(4500)}`
    const transform = archiveTransform(db, session.id, 'run-ref')
    const content = transform({
      toolName: 'run_shell',
      callId: 'call-ref',
      content: original,
      isError: false,
    })
    const ref = makeContextRef('run-ref', 'call-ref')
    expect(content).toContain(`ref=${ref}`)
    expect(content).toContain('read_context_ref')
    expect(content).not.toContain('MIDDLE_EVIDENCE')
    expect(readContextRefContent(db, ref, session.id)).toBe(original)
    expect(
      transform({ toolName: 'run_shell', callId: 'small', content: 'ok', isError: false }),
    ).toBe('ok')
    expect(
      transform({
        toolName: 'read_context_ref',
        callId: 'full',
        content: original,
        isError: false,
      }),
    ).toBe(original)
  })

  it('小于阈值不存档', () => {
    const db = createDatabase()
    const session = createSession(db, { title: '小结果' })
    const stored = archiveToolResult(db, {
      sessionId: session.id,
      runId: null,
      callId: 'call-small',
      content: 'short output',
    })
    expect(stored).toMatchObject({ ref: null, truncated: false, content: 'short output' })
    expect(listSessionContextRefs(db, session.id)).toHaveLength(0)
  })

  it('过期清理与会话删除会移除文件', () => {
    const db = createDatabase()
    const session = createSession(db, { title: '清理会话' })
    const stored = archiveToolResult(db, {
      sessionId: session.id,
      runId: null,
      callId: 'call-expire',
      content: 'z'.repeat(9000),
    })
    const path = getContextRef(db, stored.ref as string)?.storagePath as string
    expect(existsSync(path)).toBe(true)
    const future = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000)
    expect(cleanupExpiredContextRefs(db, future)).toBe(1)
    expect(existsSync(path)).toBe(false)
    expect(getContextRef(db, stored.ref as string)).toBeNull()

    const second = archiveToolResult(db, {
      sessionId: session.id,
      runId: null,
      callId: 'call-session-delete',
      content: 'w'.repeat(9000),
    })
    expect(deleteSessionContextRefs(db, session.id)).toBe(1)
    expect(getContextRef(db, second.ref as string)).toBeNull()
  })

  it('容量超限时淘汰最旧引用', () => {
    const db = createDatabase()
    const session = createSession(db, { title: '容量会话' })
    archiveToolResult(db, {
      sessionId: session.id,
      runId: null,
      callId: 'call-a',
      content: 'a'.repeat(9000),
    })
    archiveToolResult(db, {
      sessionId: session.id,
      runId: null,
      callId: 'call-b',
      content: 'b'.repeat(9000),
    })
    expect(enforceContextRefCapacity(db, 1)).toBeGreaterThanOrEqual(1)
  })
})
