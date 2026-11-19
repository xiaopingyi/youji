import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { AgentTool } from '@ops-agent/core-agent'
import {
  applySchema,
  createPage,
  createRun,
  createSession,
  createWorkspace,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { retrieve } from '@ops-agent/core-knowledge'

import { buildRunRuntime, type RunRuntime } from '../../src/runtime'

const SCHEMA_PATH = fileURLToPath(new URL('../../../../../contracts/schema.sql', import.meta.url))
const LABELS_PATH = fileURLToPath(new URL('./retrieval/wiki-labeled.jsonl', import.meta.url))
const TOP_K = 3

/** 与 Python tests/test_wiki_eval.py 的种子页面一致。 */
const PAGES: Array<[string, string, string]> = [
  [
    'web-01',
    'web-01 磁盘巡检手册',
    '## 磁盘使用率\n\n/var 使用率 78%，日志目录 /var/log/nginx 占用 8.2G。\n\n## 清理\n\n先 logrotate 压缩归档，再删除 30 天前日志。',
  ],
  [
    'web-02',
    'web-02 Nginx 排障',
    '## 502\n\nNginx 502 来自上游 php-fpm 超时，查看 /var/log/nginx/error.log。',
  ],
  ['db-01', '数据库手册', '## PostgreSQL\n\nPostgreSQL 15，数据目录 /data/pg，端口 5432，备份用 pg_dump。'],
  [
    'backup-01',
    '备份手册',
    '## 备份目录\n\n备份目录 /data/backup，每日 02:00 用 rsync 同步，保留 14 天，恢复先校验。',
  ],
  [
    'cache-01',
    '缓存手册',
    '## Redis\n\nRedis 7，端口 6379，密码 requirepass，持久化 RDB + AOF，maxmemory 淘汰策略。',
  ],
  [
    'k8s-01',
    'Kubernetes 集群手册',
    '## 集群\n\nKubernetes 1.30，kubeconfig 路径 /etc/kubernetes/admin.conf，查看节点状态、namespace 列表与 Pod 日志用 kubectl。',
  ],
  ['cert-01', 'TLS 证书手册', '## 证书\n\nTLS 证书路径 /etc/nginx/ssl，到期 2027-03，certbot 自动续期。'],
  [
    'fw-01',
    '防火墙手册',
    '## 端口\n\n防火墙 firewalld 开放（放行）80 与 443 端口，规则用 firewall-cmd 查看。',
  ],
]

interface Label {
  id: string
  query: string
  expected_title: string
  intent: string
}

interface Metrics {
  cases: number
  recallAt1: number
  recallAtK: number
  mrr: number
  zeroResultRate: number
  byIntent: Record<string, { cases: number; recallAtK: number }>
  misses: string[]
}

const labels: Label[] = readFileSync(LABELS_PATH, 'utf8')
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'))
  .map((line) => JSON.parse(line) as Label)

const round = (value: number) => Math.round(value * 10000) / 10000

async function score(search: (query: string) => Promise<string[]>): Promise<Metrics> {
  let hit1 = 0
  let hitK = 0
  let reciprocal = 0
  let zero = 0
  const intents: Record<string, { cases: number; hits: number }> = {}
  const misses: string[] = []
  for (const label of labels) {
    const titles = await search(label.query)
    if (titles.length === 0) zero += 1
    const rank = titles.slice(0, TOP_K).indexOf(label.expected_title) + 1
    const intent = (intents[label.intent] ??= { cases: 0, hits: 0 })
    intent.cases += 1
    if (rank === 1) hit1 += 1
    if (rank > 0) {
      hitK += 1
      intent.hits += 1
      reciprocal += 1 / rank
    } else {
      misses.push(`${label.id} ${label.query} → ${JSON.stringify(titles)}`)
    }
  }
  const total = labels.length
  return {
    cases: total,
    recallAt1: round(hit1 / total),
    recallAtK: round(hitK / total),
    mrr: round(reciprocal / total),
    zeroResultRate: round(zero / total),
    byIntent: Object.fromEntries(
      Object.entries(intents).map(([key, value]) => [
        key,
        { cases: value.cases, recallAtK: round(value.hits / value.cases) },
      ]),
    ),
    misses,
  }
}

/** 基线取当前实现的实测值并略微下调，防止检索改动造成回归。 */
const AGENT_BASELINE = { recallAt1: 0.7, recallAtK: 0.74, mrr: 0.72, zeroResultRateMax: 0.26 }
const KNOWLEDGE_BASELINE = { recallAt1: 0.95, recallAtK: 0.97, mrr: 0.96 }
/** Python search_wiki_hybrid 在同一标注集上的通过线（tests/test_wiki_eval.py）。 */
const PYTHON_BASELINE = { hitRate: 0.85, mrr: 0.6 }

describe('Wiki 检索评测（47 条标注，Python wiki_eval 移植）', () => {
  let dir = ''
  let handle: DatabaseHandle
  let runtime: RunRuntime
  let runId = ''
  let workspaceId = ''

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ops-agent-wiki-eval-'))
    handle = openDatabase(join(dir, 'eval.db'))
    applySchema(handle.sqlite, readSchemaFile(SCHEMA_PATH))
    const workspace = createWorkspace(handle.db, { name: '评测项目' })
    workspaceId = workspace.id
    for (const [scopeId, title, content] of PAGES) {
      createPage(handle.db, {
        workspaceId,
        scopeType: 'server',
        scopeId,
        category: 'handbook',
        title,
        content,
      })
    }
    const session = createSession(handle.db, { title: 'wiki-eval', workspaceId })
    runId = createRun(handle.db, { sessionId: session.id, question: 'wiki 评测' }).id
    runtime = buildRunRuntime({
      db: handle.db,
      model: { chat: async () => ({ content: 'ok', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } }) },
      exec: async () => ({ stdout: '', stderr: '', code: 0 }),
    })
  })

  afterAll(() => {
    handle?.sqlite.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('标注集完整：48 条、8 个期望页面全部存在', () => {
    expect(labels).toHaveLength(48)
    const titles = new Set(PAGES.map(([, title]) => title))
    for (const label of labels) expect(titles.has(label.expected_title), label.id).toBe(true)
  })

  const agentMetrics = async () => {
    const tool = runtime.tools.find((item) => item.name === 'search_project_context') as AgentTool
    return score(async (query) => {
      const result = await runtime.callTool(tool, { query, types: ['wiki'], limit: TOP_K }, runId)
      expect(result.isError, result.content).toBeFalsy()
      const parsed = JSON.parse(result.content) as { results: Array<{ title: string }> }
      return parsed.results.map((item) => item.title)
    })
  }

  it(`Agent 检索通道 search_project_context(types=wiki)：recall@1 ≥ ${AGENT_BASELINE.recallAt1}、recall@${TOP_K} ≥ ${AGENT_BASELINE.recallAtK}、MRR ≥ ${AGENT_BASELINE.mrr}、零结果率 ≤ ${AGENT_BASELINE.zeroResultRateMax}`, async () => {
    const metrics = await agentMetrics()
    console.info(`[wiki-eval] search_project_context ${JSON.stringify(metrics)}`)
    expect(metrics.recallAt1).toBeGreaterThanOrEqual(AGENT_BASELINE.recallAt1)
    expect(metrics.recallAtK).toBeGreaterThanOrEqual(AGENT_BASELINE.recallAtK)
    expect(metrics.mrr).toBeGreaterThanOrEqual(AGENT_BASELINE.mrr)
    expect(metrics.zeroResultRate).toBeLessThanOrEqual(AGENT_BASELINE.zeroResultRateMax)
  })

  it('已知差距：Agent 检索通道仍低于 Python 基线 hit@3 ≥ 0.85（达标后改为正式阈值）', async () => {
    const metrics = await agentMetrics()
    // 分词只按空白切，整句中文查询零命中；修复后这里会变红，提醒上调 AGENT_BASELINE。
    expect(metrics.recallAtK).toBeLessThan(PYTHON_BASELINE.hitRate)
    expect(metrics.mrr).toBeGreaterThanOrEqual(PYTHON_BASELINE.mrr)
  })

  it(`参照：同一批页面交给 core-knowledge retrieve：recall@1 ≥ ${KNOWLEDGE_BASELINE.recallAt1}、recall@${TOP_K} ≥ ${KNOWLEDGE_BASELINE.recallAtK}、MRR ≥ ${KNOWLEDGE_BASELINE.mrr}`, async () => {
    const documents = PAGES.map(([scopeId, title, content]) => ({ id: scopeId, title, content }))
    const metrics = await score(async (query) => {
      const hits = await retrieve({ documents, query, topK: TOP_K })
      return hits.map((hit) => documents.find((doc) => doc.id === hit.documentId)?.title ?? '')
    })
    console.info(`[wiki-eval] core-knowledge retrieve ${JSON.stringify(metrics)}`)
    expect(metrics.recallAt1).toBeGreaterThanOrEqual(KNOWLEDGE_BASELINE.recallAt1)
    expect(metrics.recallAtK).toBeGreaterThanOrEqual(KNOWLEDGE_BASELINE.recallAtK)
    expect(metrics.mrr).toBeGreaterThanOrEqual(KNOWLEDGE_BASELINE.mrr)
  })
})
