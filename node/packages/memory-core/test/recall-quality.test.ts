import BetterSqlite3 from 'better-sqlite3'
import { describe, expect, it } from 'vitest'

import { MemoryCore, type MemoryContext } from '../src/index'

const ctx: MemoryContext = {
  tenantId: 'tenant-recall',
  userId: 'user-recall',
  agentId: 'agent-recall',
  permissions: { read: true, write: true },
}

const CASES: Array<{ query: string; expected: string; content: string; keywords?: string[] }> = [
  { query: '生产数据库版本', expected: '生产数据库版本', content: '生产数据库是 PostgreSQL 16' },
  { query: '网关上游端口', expected: '网关上游端口', content: '网关上游端口是 8080' },
  { query: '发布目录', expected: '发布目录', content: '发布目录是 /opt/app/releases' },
  { query: 'nginx 502', expected: 'nginx 502 处理', content: 'nginx 502 时先检查 upstream 健康状态', keywords: ['nginx', '502'] },
  { query: '备份保留策略', expected: '备份保留', content: '备份保留 30 天，每周做一次恢复演练' },
  { query: 'Prometheus 告警', expected: '监控告警', content: '监控告警使用 Prometheus + Alertmanager', keywords: ['prometheus'] },
  { query: '灰度发布流程', expected: '发布流程', content: '发布流程先灰度 10%，观察 30 分钟再全量' },
  { query: '证书续期', expected: '证书续期', content: '证书续期使用 certbot 自动续签' },
  { query: 'Redis 端口', expected: 'Redis 端口', content: 'Redis 端口是 6379，仅内网访问' },
  { query: 'waiting_approval', expected: '审批状态', content: '运行状态 waiting_approval 表示等待审批', keywords: ['waiting_approval'] },
]

describe('recall quality regression', () => {
  it('hits the expected memory in top 3 for a fixed question set', () => {
    const core = new MemoryCore(new BetterSqlite3(':memory:'))
    const scope = core.ensureScope(ctx, { scopeKey: 'workspace:recall' })
    for (const item of CASES) {
      core.remember(ctx, {
        scopeId: scope.id,
        title: item.expected,
        content: item.content,
        category: 'domain_knowledge',
        entity: item.expected,
        predicate: '说明',
        keywords: item.keywords ?? [],
      })
    }
    let hits = 0
    const misses: string[] = []
    for (const item of CASES) {
      const result = core.retrieve(ctx, {
        query: item.query,
        scopeIds: [scope.id],
        limit: 3,
      })
      if (result.hits.some((hit) => hit.title === item.expected)) hits += 1
      else misses.push(item.query)
    }
    expect(hits).toBeGreaterThanOrEqual(9)
    expect(misses).toEqual([])
  })

  it('recalls the task summary from another session', () => {
    const core = new MemoryCore(new BetterSqlite3(':memory:'))
    const scope = core.ensureScope(ctx, { scopeKey: 'workspace:recall-short' })
    core.reflect(ctx, {
      scopeId: scope.id,
      sessionRef: 'session-a',
      runRef: 'run-a',
      summary: {
        title: '修复网关 502',
        digest: '检查 upstream 后重启恢复',
        summary: {
          task: '修复网关 502',
          process: '检查 upstream 健康状态',
          result: '重启 upstream 后恢复',
        },
        keywords: ['upstream', '502'],
      },
    })
    const result = core.retrieve(ctx, {
      query: 'upstream 502',
      scopeIds: [scope.id],
      limit: 3,
    })
    expect(result.hits.some((hit) => hit.kind === 'short_term')).toBe(true)
    expect(result.hits[0]?.title).toBe('修复网关 502')
  })
})
