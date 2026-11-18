import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'

import type { ChatRequest, ChatResponse } from '@ops-agent/core-agent'
import {
  applySchema,
  createApproval,
  createRun,
  finishRun,
  openDatabase,
  readSchemaFile,
  sessions,
  taskStates,
  updateRunStatus,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { buildRunRuntime } from '../src/runtime'
import { applyRunResult } from '../src/task-state'
import { renderTaskBrief, taskBriefForRun } from '../src/task-brief'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-brief-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

function addSession(db: OpsDatabase, title = '检查磁盘'): void {
  db.insert(sessions)
    .values({
      id: 's-1',
      title,
      permissionMode: 'auto',
      planApproval: false,
      goalMode: false,
      goalMaxRounds: 5,
      shareMemory: true,
      pinned: false,
      unread: false,
    })
    .run()
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('task brief', () => {
  it('renders goal/plan/questions/artifacts and skips superseded decisions', () => {
    const brief = renderTaskBrief({
      goal: '排查磁盘告警',
      constraints: ['不要重启数据库'],
      decisions: [
        { text: '先只读检查', status: 'active' },
        { text: '旧方案', status: 'superseded' },
      ],
      plan: [
        { title: '检查磁盘', status: 'completed' },
        { title: '清理日志', status: 'in_progress' },
        { title: '复盘', status: 'pending' },
      ],
      openQuestions: [{ tool: 'AskUserQuestion', summary: '是否允许重启' }],
      artifacts: [{ label: 'disk.log', server: 'web-1' }],
    })
    expect(brief).toContain('## 任务简报')
    expect(brief).toContain('目标：排查磁盘告警')
    expect(brief).toContain('- 不要重启数据库')
    expect(brief).toContain('- 先只读检查')
    expect(brief).not.toContain('旧方案')
    expect(brief).toContain('- ✓ 检查磁盘')
    expect(brief).toContain('- ● 清理日志')
    expect(brief).toContain('- ○ 复盘')
    expect(brief).toContain('AskUserQuestion：是否允许重启')
    expect(brief).toContain('disk.log（web-1）')
  })

  it('falls back to session title when no task_state exists', () => {
    const db = createDatabase()
    addSession(db, '磁盘告警排查')
    const run = createRun(db, { sessionId: 's-1', question: '检查磁盘' })
    expect(taskBriefForRun(db, run.id)).toContain('目标：磁盘告警排查')
  })

  it('injects the brief into the model system prompt', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '检查磁盘' })
    db.insert(taskStates)
      .values({
        sessionId: 's-1',
        version: 1,
        status: 'running',
        goal: '排查磁盘告警',
        constraints: [],
        decisions: [],
        plan: [{ title: '检查磁盘', status: 'in_progress' }],
        planApproved: true,
        goalStatus: 'idle',
        goalRounds: 0,
        goalMaxRounds: 5,
        openQuestions: [],
        artifacts: [],
        summary: null,
        summaryCoversEventId: 0,
        lastEventId: 0,
        lastRunId: run.id,
        parentSessionId: null,
        forkedFromEventId: null,
      })
      .run()
    const requests: ChatRequest[] = []
    const model = {
      chat: async (request: ChatRequest): Promise<ChatResponse> => {
        requests.push(request)
        return { content: '完成', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } }
      },
    }
    const runtime = buildRunRuntime({
      db,
      model,
      exec: async () => ({ stdout: '', stderr: '', code: 0 }),
      permissionMode: 'auto',
    })
    await runtime.execute(run.id)
    const system = requests[0]?.messages.find((message) => message.role === 'system')?.content ?? ''
    expect(system).toContain('## 任务简报')
    expect(system).toContain('目标：排查磁盘告警')
    expect(system).toContain('- ● 检查磁盘')
  })
})

describe('apply run result', () => {
  it('writes status, pending approvals and last run', () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '需要审批' })
    createApproval(db, {
      runId: run.id,
      sessionId: 's-1',
      callId: 'c1',
      toolName: 'run_shell',
      arguments: { command: 'systemctl restart nginx' },
      summary: '重启 nginx',
    })
    updateRunStatus(db, run.id, 'waiting_approval')
    applyRunResult(db, run.id)
    let state = db.select().from(taskStates).where(eq(taskStates.sessionId, 's-1')).get()
    expect(state).toMatchObject({ status: 'waiting_approval', lastRunId: run.id })
    expect(state?.openQuestions).toEqual([
      { type: 'approval', tool: 'run_shell', summary: '重启 nginx' },
    ])

    finishRun(db, run.id, { status: 'succeeded', answer: '完成' })
    applyRunResult(db, run.id)
    state = db.select().from(taskStates).where(eq(taskStates.sessionId, 's-1')).get()
    expect(state).toMatchObject({ status: 'done', lastRunId: run.id, openQuestions: [] })
    expect(state?.version).toBeGreaterThan(1)
  })
})
