import BetterSqlite3 from 'better-sqlite3'
import { describe, expect, it } from 'vitest'

import { MemoryCore, type MemoryContext } from '../src/index'

const ctxA: MemoryContext = {
  tenantId: 'tenant-a',
  userId: 'user-a',
  agentId: 'agent-a',
  permissions: { read: true, write: true },
}
const ctxB: MemoryContext = {
  tenantId: 'tenant-b',
  userId: 'user-b',
  agentId: 'agent-b',
  permissions: { read: true, write: true },
}

function setup() {
  const core = new MemoryCore(new BetterSqlite3(':memory:'))
  const scopeA = core.ensureScope(ctxA, { scopeKey: 'workspace:prod' })
  const scopeB = core.ensureScope(ctxB, { scopeKey: 'workspace:prod' })
  return { core, scopeA, scopeB }
}

describe('task lease and fairness', () => {
  it('leases with reset for crash recovery', () => {
    const { core, scopeA } = setup()
    const task = core.enqueueTask(ctxA, {
      taskType: 'reflect',
      taskId: 'run-1',
      scopeId: scopeA.id,
    })
    expect(task.status).toBe('pending')
    const claimed = core.claimTask({ taskType: 'reflect' })
    expect(claimed?.taskId).toBe('run-1')
    expect(claimed?.status).toBe('running')
    core.finishTask(claimed!.id)
    expect(core.listTasks(ctxA, { status: 'done' })).toHaveLength(1)
  })

  it('schedules tenants fairly instead of starving small tenants', () => {
    const { core, scopeA, scopeB } = setup()
    for (const id of ['a1', 'a2', 'a3']) {
      core.enqueueTask(ctxA, { taskType: 'reflect', taskId: id, scopeId: scopeA.id })
    }
    core.enqueueTask(ctxB, { taskType: 'reflect', taskId: 'b1', scopeId: scopeB.id })
    const claimed = core.claimTasksFair(2)
    expect(claimed).toHaveLength(2)
    expect(new Set(claimed.map((task) => task.tenantId))).toEqual(
      new Set(['tenant-a', 'tenant-b']),
    )
  })
})

describe('outbox', () => {
  it('dedupes by event key, retries and acks', () => {
    const { core } = setup()
    const first = core.emitEvent(ctxA, {
      eventKey: 'run:run-1:finished',
      topic: 'run.finished',
      payload: { runId: 'run-1' },
    })
    const second = core.emitEvent(ctxA, {
      eventKey: 'run:run-1:finished',
      topic: 'run.finished',
      payload: { runId: 'run-1' },
    })
    expect(first).toBe(true)
    expect(second).toBe(false)
    const events = core.pullEvents(10)
    expect(events).toHaveLength(1)
    expect(events[0]?.state).toBe('processing')
    core.failEvent(events[0]!.id, 'network', 5)
    expect(core.pendingEvents(ctxA)).toBe(1)
    // available_at 在 5 秒后才到，立即拉取应为空
    expect(core.pullEvents(10)).toHaveLength(0)
  })

  it('acknowledges events idempotently', () => {
    const { core } = setup()
    core.emitEvent(ctxA, { eventKey: 'k1', topic: 't', payload: {} })
    const [event] = core.pullEvents(1)
    core.ackEvent(event!.id)
    core.ackEvent(event!.id)
    expect(core.pendingEvents(ctxA)).toBe(0)
  })
})

describe('index rebuild and retrieval budget', () => {
  it('rebuilds FTS idempotently', () => {
    const { core, scopeA } = setup()
    for (let index = 0; index < 5; index += 1) {
      core.remember(ctxA, {
        scopeId: scopeA.id,
        title: `服务 ${index}`,
        content: `服务 ${index} 使用端口 ${8000 + index}`,
        category: 'environment_config',
        entity: `服务${index}`,
        predicate: '端口',
      })
    }
    core.rebuildIndexes(ctxA)
    const first = core.coverage(ctxA).longTerm
    core.rebuildIndexes(ctxA)
    const second = core.coverage(ctxA).longTerm
    expect(first).toEqual(second)
    expect(second.fts).toBe(5)
    expect(core.retrieve(ctxA, { query: '端口 8003', scopeIds: [scopeA.id] }).hits.length).toBeGreaterThan(0)
  })

  it('respects token budget and returns ranked top hits', () => {
    const { core, scopeA } = setup()
    for (let index = 0; index < 20; index += 1) {
      core.remember(ctxA, {
        scopeId: scopeA.id,
        title: `生产环境 ${index}`,
        content: `生产环境 ${index} 的信息 ${'x'.repeat(400)}`,
        category: 'environment_config',
        entity: `生产环境${index}`,
        predicate: '信息',
      })
    }
    const result = core.retrieve(ctxA, {
      query: '生产环境',
      scopeIds: [scopeA.id],
      limit: 5,
      tokenBudget: 200,
    })
    expect(result.hits.length).toBeGreaterThan(0)
    expect(result.hits.length).toBeLessThanOrEqual(5)
    expect(result.estimatedTokens).toBeLessThanOrEqual(260)
  })
})


describe('missing vector backfill', () => {
  it('queues missing embeddings and marks the revision ready after backfill', () => {
    const { core, scopeA } = setup()
    const view = core.remember(ctxA, {
      scopeId: scopeA.id,
      title: '待回填',
      content: '这条记忆没有向量',
      category: 'domain_knowledge',
    })
    expect(core.coverage(ctxA).longTerm.vectors).toBe(0)
    expect(core.queueMissingEmbeddings(ctxA)).toBe(1)
    const task = core.claimTask({ taskType: 'organize' })
    expect(task?.taskId).toBe(`reembed:${view.id}`)
    const applied = core.applyEmbedding(ctxA, view.id, [0.2, 0.4, 0.6], 'test-model')
    expect(applied?.revisions[0]?.embeddingStatus).toBe('ready')
    expect(core.coverage(ctxA).longTerm.vectors).toBe(1)
    core.finishTask(task!.id)
  })
})


describe('crash recovery resets', () => {
  it('returns stale running tasks to pending', () => {
    const { core, scopeA } = setup()
    core.enqueueTask(ctxA, { taskType: 'reflect', taskId: 'run-x', scopeId: scopeA.id })
    core.claimTask({ taskType: 'reflect' })
    core.sqlite
      .prepare("UPDATE task_run SET lease_until = '2000-01-01 00:00:00' WHERE task_id = 'run-x'")
      .run()
    expect(core.resetStaleTasks(1)).toBe(1)
    expect(core.listTasks(ctxA, { status: 'pending' })).toHaveLength(1)
  })

  it('returns stuck outbox events to pending', () => {
    const { core } = setup()
    core.emitEvent(ctxA, { eventKey: 'k-stuck', topic: 't', payload: {} })
    core.pullEvents(1)
    core.sqlite
      .prepare("UPDATE memory_outbox SET updated_at = '2000-01-01 00:00:00' WHERE event_key = 'k-stuck'")
      .run()
    expect(core.resetStaleEvents(1)).toBe(1)
    expect(core.pullEvents(1)).toHaveLength(1)
  })
})
