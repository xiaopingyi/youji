import BetterSqlite3 from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { ModelClient } from '@ops-agent/core-agent'
import {
  applySchema,
  appendRunEvent,
  createRun,
  createSession,
  createWorkspace,
  enqueueMemoryJob,
  findMemoryEntry,
  finishRun,
  getMemoryEntry,
  getMemoryRevision,
  listMemoryRevisions,
  memoryJobs,
  openDatabase,
  readSchemaFile,
  runs,
  upsertAppSettings,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'
import { MemoryCore } from '@ops-agent/memory-core'
import { OpsMemoryRuntime } from '@ops-agent/memory-ops-adapter'

import { parseMemoryFacts, processMemoryJobs } from '../src/memory-jobs'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const servers: ReturnType<typeof createServer>[] = []
const realEnv = process.env.OPS_AGENT_API_KEY

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-memory-jobs-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

afterEach(async () => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  }
  if (realEnv === undefined) delete process.env.OPS_AGENT_API_KEY
  else process.env.OPS_AGENT_API_KEY = realEnv
})

function fakeModel(facts: unknown, onCall?: () => void): ModelClient {
  return {
    async chat() {
      onCall?.()
      return {
        content: '```json\n' + JSON.stringify(facts) + '\n```',
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
      }
    },
  }
}

function succeededRun(db: OpsDatabase, shareMemory = true, workspaceId?: string) {
  const workspace = workspaceId ? { id: workspaceId } : createWorkspace(db, { name: '项目' })
  const session = createSession(db, {
    title: '记忆会话',
    workspaceId: workspace.id,
    shareMemory,
  })
  const run = createRun(db, { sessionId: session.id, question: '生产数据库密码是什么？' })
  db.update(runs)
    .set({
      status: 'succeeded',
      answer: '生产数据库版本是 PostgreSQL 16，密码不要外传。',
      finishedAt: '2026-01-05 10:00:00',
    })
    .where(eq(runs.id, run.id))
    .run()
  enqueueMemoryJob(db, { workspaceId: workspace.id, runId: run.id })
  return { workspace, session, run }
}

describe('memory extraction parsing', () => {
  it('解析代码块 JSON、过滤非当前断言与无效项', () => {
    const facts = parseMemoryFacts(
      '```json\n[{"kind":"fact","entity":"生产数据库","predicate":"版本","content":"PostgreSQL 16",' +
        '"assertion":"current"},{"entity":"x","predicate":"y","content":"计划","assertion":"planned"},' +
        '{"entity":"","predicate":"y","content":"缺少实体"}] \n```',
    )
    expect(facts).toHaveLength(1)
    expect(facts[0]).toMatchObject({
      entity: '生产数据库',
      predicate: '版本',
      content: 'PostgreSQL 16',
      replaces_previous: false,
    })
  })
})

describe('memory jobs', () => {
  it('成功的运行入队后抽取事实并落库', async () => {
    const db = createDatabase()
    const { workspace, run } = succeededRun(db)
    const processed = await processMemoryJobs({
      db,
      model: fakeModel([
        {
          kind: 'fact',
          entity: '生产数据库',
          predicate: '版本',
          content: 'PostgreSQL 16',
          assertion: 'current',
        },
      ]),
    })
    expect(processed).toBe(1)
    const entry = findMemoryEntry(db, {
      workspaceId: workspace.id,
      entity: '生产数据库',
      predicate: '版本',
    })
    expect(entry).toBeTruthy()
    const view = getMemoryEntry(db, entry?.id as string)
    expect(view?.value).toBe('PostgreSQL 16')
    expect(view?.kind).toBe('fact')
    expect(listMemoryRevisions(db, entry?.id as string)).toHaveLength(1)
    const job = db.select().from(memoryJobs).all()[0]
    expect(job?.state).toBe('ready')
    expect(job?.sourceId).toBe(run.id)
  })

  it('相同事实只挂来源，不产生新版本', async () => {
    const db = createDatabase()
    const { workspace } = succeededRun(db)
    const facts = [{ entity: '缓存', predicate: '端口', content: '6379', assertion: 'current' }]
    await processMemoryJobs({ db, model: fakeModel(facts) })
    const second = succeededRun(db, true, workspace.id)
    await processMemoryJobs({ db, model: fakeModel(facts) })
    const entry = findMemoryEntry(db, {
      workspaceId: workspace.id,
      entity: '缓存',
      predicate: '端口',
    })
    expect(entry).toBeTruthy()
    expect(listMemoryRevisions(db, entry?.id as string)).toHaveLength(1)
    expect(second.run.id).toBeTruthy()
  })

  it('未声明替代时写入冲突候选并保留当前值', async () => {
    const db = createDatabase()
    const { workspace } = succeededRun(db)
    await processMemoryJobs({
      db,
      model: fakeModel([
        { entity: '缓存', predicate: '端口', content: '6379', assertion: 'current' },
      ]),
    })
    const second = succeededRun(db, true, workspace.id)
    await processMemoryJobs({
      db,
      model: fakeModel([
        {
          entity: '缓存',
          predicate: '端口',
          content: '6380',
          assertion: 'current',
          replaces_previous: false,
        },
      ]),
    })
    const entry = findMemoryEntry(db, {
      workspaceId: workspace.id,
      entity: '缓存',
      predicate: '端口',
    })
    expect(entry?.status).toBe('conflict')
    expect(getMemoryEntry(db, entry?.id as string)?.value).toBe('6379')
    expect(listMemoryRevisions(db, entry?.id as string)).toHaveLength(2)
    expect(second.run.id).toBeTruthy()
  })

  it('声明替代时更新当前版本；停用会话不入队处理', async () => {
    const db = createDatabase()
    const { workspace } = succeededRun(db)
    await processMemoryJobs({
      db,
      model: fakeModel([
        { entity: '缓存', predicate: '端口', content: '6379', assertion: 'current' },
      ]),
    })
    succeededRun(db, true, workspace.id)
    await processMemoryJobs({
      db,
      model: fakeModel([
        {
          entity: '缓存',
          predicate: '端口',
          content: '6380',
          assertion: 'current',
          replaces_previous: true,
        },
      ]),
    })
    const entry = findMemoryEntry(db, {
      workspaceId: workspace.id,
      entity: '缓存',
      predicate: '端口',
    })
    expect(entry?.status).toBe('active')
    expect(getMemoryEntry(db, entry?.id as string)?.value).toBe('6380')

    const privateRun = succeededRun(db, false, workspace.id)
    let called = 0
    const processed = await processMemoryJobs({
      db,
      model: fakeModel([], () => {
        called += 1
      }),
    })
    expect(processed).toBe(1)
    expect(called).toBe(0)
    const job = db.select().from(memoryJobs).where(eq(memoryJobs.sourceId, privateRun.run.id)).get()
    expect(job?.state).toBe('ready')
  })

  it('启用 embedding 后记忆版本写入向量', async () => {
    const db = createDatabase()
    const { workspace } = succeededRun(db)
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => {
        body += chunk
      })
      request.on('end', () => {
        let count = 1
        try {
          const parsed = JSON.parse(body) as { input?: unknown[] }
          count = Array.isArray(parsed.input) ? parsed.input.length : 1
        } catch {
          count = 1
        }
        response.setHeader('content-type', 'application/json')
        response.end(
          JSON.stringify({
            data: Array.from({ length: count }, (_, index) => ({
              index,
              embedding: [1, 0],
            })),
          }),
        )
      })
    })
    servers.push(server)
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
    const { port } = server.address() as AddressInfo
    upsertAppSettings(db, {
      embeddingEnabled: true,
      embeddingBaseUrl: `http://127.0.0.1:${port}/v1`,
      embeddingModel: 'embedding-test',
    })

    await processMemoryJobs({
      db,
      model: fakeModel([
        { entity: '缓存', predicate: '端口', content: '6379', assertion: 'current' },
      ]),
    })
    const entry = findMemoryEntry(db, {
      workspaceId: workspace.id,
      entity: '缓存',
      predicate: '端口',
    })
    expect(entry).toBeTruthy()
    const revision = listMemoryRevisions(db, entry?.id as string)[0]
    expect(revision?.embedding).toEqual([1, 0])
    expect(revision?.embeddingStatus).toBe('ready')
    expect(revision?.embeddingModelKey).toContain('embedding-test')
  })

  it('模型失败时记录错误并退避重试', async () => {
    const db = createDatabase()
    succeededRun(db)
    const failing: ModelClient = {
      async chat() {
        throw new Error('model down')
      },
    }
    expect(await processMemoryJobs({ db, model: failing })).toBe(1)
    const job = db.select().from(memoryJobs).all()[0]
    expect(job?.state).toBe('pending')
    expect(job?.errorCode).toBe('Error')
    expect(job?.attempts).toBe(1)
  })
})


describe('task summary extraction', () => {
  it('失败任务也会沉淀任务总结与坑', async () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '总结项目' })
    const session = createSession(db, {
      title: 'NAS 排查',
      workspaceId: workspace.id,
      shareMemory: true,
    })
    const run = createRun(db, {
      sessionId: session.id,
      question: 'NAS 上 MDC 的 FlareSolverr 在哪里配置？',
    })
    appendRunEvent(db, run.id, 'tool_call', {
      id: 'call-1',
      name: 'run_shell',
      arguments: { host: 'nas', command: 'docker ps' },
    })
    appendRunEvent(db, run.id, 'tool_result', {
      id: 'call-1',
      name: 'run_shell',
      ok: false,
      content: 'connect EHOSTUNREACH 192.168.1.226:19999',
    })
    finishRun(db, run.id, { status: 'failed', error: 'NAS 不可达' })
    enqueueMemoryJob(db, { workspaceId: workspace.id, runId: run.id })

    const model: ModelClient = {
      async chat() {
        return {
          content: JSON.stringify({
            task_summary: {
              title: 'NAS MDC FlareSolverr 配置排查',
              content:
                '## 任务\n找到 MDC 的 FlareSolverr 配置位置。\n## 过程\n尝试 SSH，主机不可达。\n## 结论\n未完成，需先恢复网络。\n## 坑\n网络不通时不要反复重试。',
              usage_scenario: ['再次排查 MDC 刮削失败'],
              keywords: ['mdc', 'flaresolverr', 'nas'],
            },
            facts: [
              {
                kind: 'pitfall',
                entity: 'NAS',
                predicate: '排查前置条件',
                content: '先确认 192.168.1.226:19999 可达，再排查容器。',
                environment: 'nas',
                assertion: 'current',
              },
            ],
          }),
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 10 },
        }
      },
    }
    await processMemoryJobs({ db, model })

    const summary = findMemoryEntry(db, {
      workspaceId: workspace.id,
      entity: 'task',
      predicate: `run:${run.id}`,
    })
    expect(summary).toBeTruthy()
    const view = getMemoryEntry(db, summary?.id as string)
    expect(view?.kind).toBe('task_summary')
    expect(view?.title).toBe('NAS MDC FlareSolverr 配置排查')
    expect(view?.value).toContain('## 结论')
    expect(view?.keywordList).toEqual(['mdc', 'flaresolverr', 'nas'])
    expect(view?.usageScenarios).toEqual(['再次排查 MDC 刮削失败'])

    const pitfall = findMemoryEntry(db, {
      workspaceId: workspace.id,
      entity: 'NAS',
      predicate: '排查前置条件',
    })
    expect(pitfall?.kind).toBe('pitfall')
  })
})


describe('memory core integration', () => {
  it('同步写入短期总结与长期事实，并可被新内核召回', async () => {
    const db = createDatabase()
    const { workspace, run } = succeededRun(db)
    const core = new MemoryCore(new BetterSqlite3(':memory:'))
    const runtime = new OpsMemoryRuntime(core, {
      tenantId: 'tenant-test',
      userId: 'user-test',
      agentId: 'agent-test',
      permissions: { read: true, write: true },
    })
    await processMemoryJobs({
      db,
      memory: runtime,
      model: fakeModel({
        task_summary: {
          title: '排查生产库',
          content: '## 任务\n排查生产库\n## 过程\n检查版本\n## 结论\nPostgreSQL 16 正常',
          usage_scenario: ['再次排查生产库'],
          keywords: ['postgres', '排查'],
        },
        facts: [
          {
            kind: 'environment',
            entity: '生产数据库',
            predicate: '版本',
            content: 'PostgreSQL 16',
            assertion: 'current',
          },
        ],
      }),
    })

    const scopeId = runtime.ensureWorkspace(workspace.id)
    const shortTerm = core.listShortTerm(runtime.ctx, { scopeId })
    expect(shortTerm).toHaveLength(1)
    expect(shortTerm[0]?.runRef).toBe(run.id)
    expect(shortTerm[0]?.summary.task).toContain('排查生产库')
    expect(shortTerm[0]?.completenessState).toBe('completed')

    const longTerm = core.listMemories(runtime.ctx, { scopeIds: runtime.scopeIds(workspace.id) })
    expect(longTerm).toHaveLength(1)
    expect(longTerm[0]).toMatchObject({
      category: 'environment_config',
      content: 'PostgreSQL 16',
      sourceLevel: 'assistant_inferred',
    })

    const recall = runtime.retrieve(workspace.id, { query: '排查生产库' })
    expect(recall.hits.some((hit) => hit.kind === 'short_term')).toBe(true)

    const reflectTask = core.getTask(runtime.ctx, 'reflect', run.id)
    expect(reflectTask?.status).toBe('done')
  })
})
