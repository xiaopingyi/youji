import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  appendSessionEvent,
  applySchema,
  createApproval,
  createRun,
  createSession,
  createWorkspace,
  finishRun,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { buildSessionMarkdown, sessionExportFilename } from '../src/services/session-export'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-export-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('session export', () => {
  it('exports runs, tools, compaction and approvals with redaction', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '生产项目' })
    const session = createSession(db, { title: '磁盘/告警 排查', workspaceId: workspace.id })
    const run = createRun(db, { sessionId: session.id, question: '检查磁盘' })
    appendSessionEvent(db, {
      sessionId: session.id,
      runId: run.id,
      kind: 'message',
      role: 'user',
      content: '检查磁盘',
      payload: { message_id: 1 },
    })
    appendSessionEvent(db, {
      sessionId: session.id,
      runId: run.id,
      kind: 'tool_call',
      payload: {
        id: 'c1',
        name: 'run_shell',
        arguments: { command: 'cat x', password: 'secret123' },
      },
    })
    appendSessionEvent(db, {
      sessionId: session.id,
      runId: run.id,
      kind: 'tool_result',
      payload: { id: 'c1', name: 'run_shell', ok: true, content: '磁盘 42%' },
    })
    appendSessionEvent(db, {
      sessionId: session.id,
      runId: run.id,
      kind: 'compaction',
      role: 'system',
      content: '前文摘要',
    })
    createApproval(db, {
      runId: run.id,
      sessionId: session.id,
      callId: 'c1',
      toolName: 'run_shell',
      arguments: { command: 'cat x', api_key: 'secret-key' },
      summary: '执行命令',
    })
    finishRun(db, run.id, { status: 'succeeded', answer: '完成' })

    const markdown = buildSessionMarkdown(db, session)
    expect(markdown).toContain('# 磁盘/告警 排查')
    expect(markdown).toContain('- 工作区：生产项目')
    expect(markdown).toContain('## 运行记录')
    expect(markdown).toContain('已完成')
    expect(markdown).toContain('### 工具调用 · `run_shell`')
    expect(markdown).toContain('### 工具结果 · `run_shell`')
    expect(markdown).toContain('磁盘 42%')
    expect(markdown).toContain('### 上下文摘要')
    expect(markdown).toContain('前文摘要')
    expect(markdown).toContain('## 审批记录')
    expect(markdown).not.toContain('secret123')
    expect(markdown).not.toContain('secret-key')
    expect(markdown).toContain('[REDACTED]')
    expect(sessionExportFilename(session.title)).toMatch(/^磁盘 告警 排查-\d{8}-\d{4}\.md$/)
  })
})
