import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'

import type { ChatRequest, ModelClient } from '@ops-agent/core-agent'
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

function addSession(db: OpsDatabase, title = '检查磁盘', goalMode = false): void {
  db.insert(sessions)
    .values({
      id: 's-1',
      title,
      permissionMode: 'auto',
      planApproval: false,
      goalMode,
      goalMaxRounds: 5,
      shareMemory: true,
      pinned: false,
      unread: false,
    })
    .run()
}

function addTaskState(
  db: OpsDatabase,
  overrides: Partial<typeof taskStates.$inferInsert> = {},
): void {
  db.insert(taskStates)
    .values({
      sessionId: 's-1',
      version: 1,
      status: 'running',
      goal: '排查磁盘告警',
      constraints: [],
      decisions: [],
      plan: [],
      planApproved: false,
      goalStatus: 'idle',
      goalRounds: 0,
      goalMaxRounds: 5,
      openQuestions: [],
      artifacts: [],
      summary: null,
      summaryCoversEventId: 0,
      lastEventId: 0,
      lastRunId: null,
      parentSessionId: null,
      forkedFromEventId: null,
      ...overrides,
    })
    .run()
}

function scriptedModel(answers = ['完成']): { model: ModelClient; requests: ChatRequest[] } {
  const requests: ChatRequest[] = []
  const model: ModelClient = {
    async chat(request) {
      requests.push(request)
      const content = answers.shift()
      if (content === undefined) throw new Error('scriptedModel: unexpected model call')
      return { content, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } }
    },
  }
  return { model, requests }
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

  it('uses the run question instead of the session title when no task_state exists', () => {
    const db = createDatabase()
    addSession(db, '磁盘告警排查')
    const run = createRun(db, { sessionId: 's-1', question: '检查磁盘' })
    expect(taskBriefForRun(db, run.id)).toBe('## 任务简报\n目标：检查磁盘')
  })

  it.each(['新的运维会话', 'NAS 迁移任务'])(
    'does not carry old goal %s or pending work into a new password query',
    (goal) => {
      const db = createDatabase()
      addSession(db, '旧 NAS 迁移会话')
      const oldRun = createRun(db, { sessionId: 's-1', question: '迁移 NAS' })
      addTaskState(db, {
        goal,
        lastRunId: oldRun.id,
        planApproved: true,
        plan: [{ title: '部署并迁移 NAS', status: 'in_progress' }],
        openQuestions: [{ type: 'approval', summary: '是否重置密码并测试登录' }],
        constraints: ['不要修改现有服务'],
        decisions: [{ text: 'NAS 数据位于 /srv/nas', status: 'active' }],
        artifacts: [{ label: 'nas-inventory.txt', server: 'nas-1' }],
      })
      const run = createRun(db, { sessionId: 's-1', question: '3849的密码是什么' })
      const brief = taskBriefForRun(db, run.id)
      expect(brief.split('\n\n')[0]).toBe('## 任务简报\n目标：3849的密码是什么')
      expect(brief).not.toContain(goal)
      expect(brief).not.toContain('旧 NAS 迁移会话')
      expect(brief).not.toContain('当前计划：')
      expect(brief).not.toContain('部署并迁移 NAS')
      expect(brief).not.toContain('未决事项：')
      expect(brief).not.toContain('是否重置密码并测试登录')
      expect(brief).toContain('## 会话背景（不代表当前待执行任务或授权）')
      expect(brief).toContain('不要修改现有服务')
      expect(brief).toContain('NAS 数据位于 /srv/nas')
      expect(brief).toContain('nas-inventory.txt（nas-1）')
      expect(
        db.select().from(taskStates).where(eq(taskStates.sessionId, 's-1')).get(),
      ).toMatchObject({ goal, lastRunId: oldRun.id, planApproved: true })
    },
  )

  it('keeps only a bounded goal preview while the full question stays in user history', () => {
    const db = createDatabase()
    addSession(db)
    const question = '当前问题'.repeat(10000)
    const run = createRun(db, { sessionId: 's-1', question })
    const brief = taskBriefForRun(db, run.id)
    expect(brief).toContain('完整当前问题见用户消息')
    expect(brief.length).toBeLessThan(1100)
  })

  it('does not inherit a plan or questions without a matching last run', () => {
    const db = createDatabase()
    addSession(db)
    addTaskState(db, {
      plan: [{ title: '旧计划', status: 'pending' }],
      openQuestions: ['旧问题'],
    })
    const run = createRun(db, { sessionId: 's-1', question: '3849的密码是什么' })
    expect(taskBriefForRun(db, run.id)).toBe('## 任务简报\n目标：3849的密码是什么')
  })

  it('retains the current plan and questions when resuming the same run', () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '3849的密码是什么' })
    addTaskState(db, {
      status: 'waiting_approval',
      lastRunId: run.id,
      plan: [{ title: '核对 3849 配置', status: 'in_progress' }],
      openQuestions: [{ type: 'approval', summary: '审批读取凭据配置' }],
    })
    updateRunStatus(db, run.id, 'waiting_approval')
    const brief = taskBriefForRun(db, run.id)
    expect(brief).toContain('目标：3849的密码是什么')
    expect(brief).toContain('当前计划：\n- ● 核对 3849 配置')
    expect(brief).toContain('未决事项：\n- approval：审批读取凭据配置')
    expect(brief).not.toContain('排查磁盘告警')
  })

  it('keeps the goal-mode long-term goal as background, not the current task', () => {
    const db = createDatabase()
    addSession(db, '旧会话标题', true)
    const oldRun = createRun(db, { sessionId: 's-1', question: '迁移 NAS' })
    addTaskState(db, {
      goal: '完成 NAS 迁移并验证数据完整性',
      lastRunId: oldRun.id,
      goalStatus: 'running',
      plan: [{ title: '迁移 NAS 数据', status: 'in_progress' }],
      openQuestions: ['是否删除旧数据'],
    })
    const run = createRun(db, { sessionId: 's-1', question: '3849的密码是什么' })
    const brief = taskBriefForRun(db, run.id)
    expect(brief.split('\n\n')[0]).toBe('## 任务简报\n目标：3849的密码是什么')
    expect(brief).toContain('会话长期目标（背景）：完成 NAS 迁移并验证数据完整性')
    expect(brief).not.toContain('旧会话标题')
    expect(brief).not.toContain('当前计划：')
    expect(brief).not.toContain('是否删除旧数据')
  })

  it.each([false, true])(
    'keeps a title-only goal as background only in goal mode %s',
    (goalMode) => {
      const db = createDatabase()
      addSession(db, '完成长期目标', goalMode)
      const run = createRun(db, { sessionId: 's-1', question: '3849的密码是什么' })
      const brief = taskBriefForRun(db, run.id)
      expect(brief.split('\n\n')[0]).toBe('## 任务简报\n目标：3849的密码是什么')
      if (goalMode) {
        expect(brief).toContain('会话长期目标（背景）：完成长期目标')
      } else {
        expect(brief).not.toContain('完成长期目标')
      }
    },
  )

  it('injects the current question and same-run plan into the model system prompt', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '检查磁盘' })
    addTaskState(db, {
      lastRunId: run.id,
      planApproved: true,
      plan: [{ title: '检查磁盘', status: 'in_progress' }],
    })
    const { model, requests } = scriptedModel()
    const runtime = buildRunRuntime({
      db,
      model,
      exec: async () => ({ stdout: '', stderr: '', code: 0 }),
      permissionMode: 'auto',
    })
    await runtime.execute(run.id)
    expect(requests).toHaveLength(1)
    const system = requests[0]?.messages.find((message) => message.role === 'system')?.content ?? ''
    expect(system).toContain('## 任务简报\n目标：检查磁盘')
    expect(system).not.toContain('目标：排查磁盘告警')
    expect(system).toContain('- ● 检查磁盘')
  })

  it.each([false, true])(
    'injects password-query scope and read batching rules with goal mode %s',
    async (goalMode) => {
      const db = createDatabase()
      addSession(db, '旧 NAS 迁移会话', goalMode)
      const oldRun = createRun(db, { sessionId: 's-1', question: '迁移 NAS' })
      addTaskState(db, {
        goal: '完成 NAS 迁移',
        lastRunId: oldRun.id,
        planApproved: true,
        plan: [{ title: '部署并迁移 NAS', status: 'in_progress' }],
        openQuestions: ['是否删除旧部署'],
        constraints: ['不要修改现有服务'],
        decisions: ['此前已批准 NAS 迁移'],
        artifacts: [{ label: 'nas-inventory.txt' }],
      })
      const run = createRun(db, { sessionId: 's-1', question: '3849的密码是什么' })
      const { model, requests } = scriptedModel(['只有哈希，无法从现有证据获得明文密码。'])
      const runtime = buildRunRuntime({
        db,
        model,
        exec: async () => {
          throw new Error('scripted password answer should not execute commands')
        },
        permissionMode: 'auto',
      })
      await runtime.execute(run.id)
      expect(requests).toHaveLength(1)
      const system =
        requests[0]?.messages.find((message) => message.role === 'system')?.content ?? ''
      expect(system).toContain('## 任务简报\n目标：3849的密码是什么')
      expect(system).not.toContain('当前计划：')
      expect(system).not.toContain('部署并迁移 NAS')
      expect(system).not.toContain('是否删除旧部署')
      expect(system).toContain('## 会话背景（不代表当前待执行任务或授权）')
      expect(system).toContain('不要修改现有服务')
      expect(system).toContain('此前已批准 NAS 迁移')
      expect(system).toContain('nas-inventory.txt')
      if (goalMode) {
        expect(system).toContain('会话长期目标（背景）：完成 NAS 迁移')
      } else {
        expect(system).not.toContain('会话长期目标（背景）：')
      }
      expect(system).toContain('当前任务以本运行的用户问题为准，优先回答当前请求')
      expect(system).toContain('旧任务、旧批准不代表当前待执行或已授权的操作')
      expect(system).toContain('只做回答所必需的只读取证，敏感读取仍遵守审批')
      expect(system).toContain('只有哈希或找不到明文时，直接说明无法从现有证据获得明文密码')
      expect(system).toContain('查询不授权写入，也不授权登录测试、密码重置、部署或迁移')
      expect(system).toContain('只有用户明确请求这些操作时才在请求范围内执行')
      expect(system).toContain('目标模式保留长期目标与验收语义')
      expect(system).toContain('无依赖的只读工具可以同轮调用多个')
      expect(system).toContain('同类只读检查优先 batch 批量获取')
      expect(system).toContain('例行读取无需逐工具总结；只有新发现或切换阶段时更新说明')
      expect(system).toContain('证据不足时诚实说明不确定性和限制')
      expect(system).not.toMatch(/Qoder|每轮只调用|5-10|hiking-backend|sub2api/)
    },
  )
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
