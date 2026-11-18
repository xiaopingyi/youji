import BetterSqlite3 from 'better-sqlite3'
import { describe, expect, it } from 'vitest'

import { MemoryCore } from '@ops-agent/memory-core'

import {
  OpsMemoryRuntime,
  buildRunDigest,
  buildTranscriptRef,
  sliceRunEvents,
  defaultOpsContext,
  formatRetrievalAttachment,
  splitTaskSummary,
  sourceLevelForOps,
} from '../src/index'

const ctx = {
  tenantId: 't-ops',
  userId: 'u-ops',
  agentId: 'a-ops',
  permissions: { read: true, write: true },
}

function setup() {
  const core = new MemoryCore(new BetterSqlite3(':memory:'))
  const runtime = new OpsMemoryRuntime(core, ctx)
  return { core, runtime }
}

describe('ops adapter', () => {
  it('derives default context from env', () => {
    const derived = defaultOpsContext({
      OPS_AGENT_TENANT_ID: 't1',
      OPS_AGENT_USER_ID: 'u1',
      OPS_AGENT_MEMORY_AGENT_ID: 'ops-agent',
    } as NodeJS.ProcessEnv)
    expect(derived).toMatchObject({ tenantId: 't1', userId: 'u1', agentId: 'ops-agent' })
    const fallback = defaultOpsContext({} as NodeJS.ProcessEnv)
    expect(fallback.tenantId).toBe('default')
  })

  it('maps workspace and global scopes like the legacy includeGlobal behaviour', () => {
    const { core, runtime } = setup()
    const mirrorRuntime = new OpsMemoryRuntime(core, ctx, { mirrorRoot: '/tmp/mirror-root' })
    mirrorRuntime.scopeIds('ws-1')
    const bindings = core.listBindings(ctx)
    expect(
      bindings.every((binding) =>
        String(binding.mirrorPath).includes(`/tmp/mirror-root/${ctx.tenantId}/${ctx.userId}/${ctx.agentId}/`),
      ),
    ).toBe(true)
    const scopeIds = runtime.scopeIds('ws-1')
    expect(scopeIds).toHaveLength(2)
    runtime.remember('ws-1', {
      title: '生产库',
      content: '生产库使用 PostgreSQL 16',
      category: 'environment_config',
      entity: '生产库',
      predicate: '版本',
    })
    const hits = runtime.retrieve('ws-1', { query: 'PostgreSQL' })
    expect(hits.hits).toHaveLength(1)
    expect(runtime.retrieve('ws-2', { query: 'PostgreSQL' }).hits).toHaveLength(0)
    expect(core.listScopes(ctx).length).toBeGreaterThanOrEqual(2)
  })

  it('reflects a run into short-term and long-term with attachment formatting', () => {
    const { runtime } = setup()
    const summary = splitTaskSummary(
      '## 任务\n修复 502\n## 过程\n检查 upstream\n## 结论\n重启后恢复',
      '修复 502',
    )
    expect(summary.task).toContain('修复 502')
    expect(summary.process).toContain('upstream')
    const result = runtime.reflect('ws-1', {
      runRef: 'run-9',
      sessionRef: 'session-9',
      summary: {
        title: '修复 502',
        digest: '重启 upstream 后恢复',
        summary,
        keywords: ['nginx'],
      },
      facts: [
        {
          category: 'environment_config',
          entity: '网关',
          predicate: '上游端口',
          content: '网关上游端口是 8080',
          sourceLevel: 'tool_verified',
          evidenceKind: 'tool',
          verified: true,
        },
      ],
    })
    expect(result.shortTermId).toBeTruthy()
    expect(result.longTermIds).toHaveLength(1)

    const recalled = runtime.retrieve('ws-1', { query: 'upstream' })
    const attachment = formatRetrievalAttachment(recalled)
    expect(attachment).toContain('【相关记忆（自动召回）】')
    expect(attachment).toMatch(/memory:\/\/(short_term|long_term)\//)
  })

  it('builds transcript refs from run events without JSONL', () => {
    const events = [
      { id: 1, kind: 'tool_call', payload: { call_id: 'call-1', name: 'run_shell' } },
      { id: 2, kind: 'tool_result', payload: { id: 'call-1', ok: true, content: 'ok' } },
      { id: 3, kind: 'assistant_delta', payload: { content: '完成' } },
    ]
    const ref = buildTranscriptRef(events)
    expect(ref).toMatchObject({ startRef: 'call-1', endRef: '3', eventStart: 1, eventEnd: 3 })
    const digest = buildRunDigest(events, {
      id: 'run-1',
      question: '检查服务',
      status: 'succeeded',
      answer: '完成',
    })
    expect(digest.digest).toContain('run_shell')
    expect(digest.excerpt).toContain('完成')
    const slice = sliceRunEvents(
      [
        ...events,
        { id: 4, kind: 'assistant_delta', payload: { content: '后续' } },
      ],
      ref,
    )
    expect(slice.map((event) => event.id)).toEqual([1, 2, 3])
  })

  it('maps legacy origins to source levels', () => {
    expect(sourceLevelForOps({ origin: 'manual' })).toBe('user_confirmed')
    expect(sourceLevelForOps({ origin: 'auto', readableEvidence: true })).toBe('tool_verified')
    expect(sourceLevelForOps({ origin: 'auto' })).toBe('assistant_inferred')
    expect(sourceLevelForOps({ origin: 'legacy' })).toBe('legacy')
  })
})


describe('fixed preference recall', () => {
  it('always includes user preference and behaviour memories', () => {
    const { runtime } = setup()
    runtime.remember('ws-pref', {
      title: '沟通偏好',
      content: '用户偏好中文回复，先给结论',
      category: 'communication_style',
      sourceLevel: 'user_confirmed',
    })
    runtime.remember('ws-pref', {
      title: '行为约束',
      content: '执行写操作前必须先说明影响',
      category: 'behavior',
      sourceLevel: 'user_confirmed',
    })
    const result = runtime.retrieveWithPreferences('ws-pref', { query: '完全无关的查询词' })
    const categories = result.hits.map((hit) => hit.category)
    expect(categories).toContain('communication_style')
    expect(categories).toContain('behavior')
    expect(formatRetrievalAttachment(result)).toContain('来源=user_confirmed')
  })
})
