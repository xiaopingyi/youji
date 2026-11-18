#!/usr/bin/env node
/**
 * 旧 FTS/关键词召回 vs 新 Memory Core 召回对比（M3-6 / M10-6）。
 *
 *   tsx scripts/memory-recall-diff.mjs \
 *     --source .data/ops-agent.db --target .data/memory.db \
 *     --workspace <id> --limit 5 --queries-file /tmp/queries.txt
 *
 * 默认用旧库前 10 条记忆标题作为查询；输出每条命中 ID、重叠数、延迟与空命中。
 * --fail-on-regression：新召回命中率低于旧召回时退出码 1。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { listWorkspaces, openDatabase, searchMemoryEntries } from '@ops-agent/core-db'
import { MemoryCore } from '@ops-agent/memory-core'
import { defaultOpsContext, OpsMemoryRuntime } from '@ops-agent/memory-ops-adapter'

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  return process.argv[index + 1] ?? fallback
}

function repeatArg(name) {
  const values = []
  for (let index = 0; index < process.argv.length; index += 1) {
    if (process.argv[index] === `--${name}`) values.push(process.argv[index + 1])
  }
  return values.filter(Boolean)
}

const sourcePath = resolve(arg('source', '.data/ops-agent.db'))
const targetPath = resolve(arg('target', join(dirname(sourcePath), 'memory.db')))
const limit = Math.max(1, Math.min(Number(arg('limit', 5)), 20))
const queriesFile = arg('queries-file', null)
const failOnRegression = process.argv.includes('--fail-on-regression')
if (!existsSync(sourcePath)) throw new Error(`旧库不存在: ${sourcePath}`)
if (!existsSync(targetPath)) throw new Error(`新库不存在: ${targetPath}`)

const handle = openDatabase(sourcePath)
const core = MemoryCore.open(targetPath)
const runtime = new OpsMemoryRuntime(core, defaultOpsContext())
let exitCode = 0
try {
  const workspaces = listWorkspaces(handle.db).filter((workspace) => !workspace.archivedAt)
  const workspaceId = arg('workspace', workspaces[0]?.id ?? 'global')
  let queries = repeatArg('query')
  if (queriesFile) {
    queries = queries.concat(
      readFileSync(resolve(queriesFile), 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    )
  }
  if (queries.length === 0) {
    const rows = handle.sqlite
      .prepare(
        `SELECT coalesce(title, entity || ' ' || predicate) AS q
         FROM memory_entries WHERE status = 'active' ORDER BY updated_at DESC LIMIT 10`,
      )
      .all()
    queries = rows.map((row) => String(row.q ?? '')).filter(Boolean)
  }
  if (queries.length === 0) {
    console.log(JSON.stringify({ ok: true, queries: 0, message: '旧库没有可用于对比的记忆' }))
    process.exitCode = 0
  } else {
    const scopeIds = runtime.scopeIds(workspaceId)
    const newMemoryIdsByLegacy = new Map()
    const results = []
    let legacyHitQueries = 0
    let newHitQueries = 0
    let overlapTotal = 0
    for (const query of queries) {
      const legacyStart = performance.now()
      const legacyHits = searchMemoryEntries(handle.db, {
        workspaceId,
        query,
        limit,
        includeGlobal: true,
      })
      const legacyMs = performance.now() - legacyStart
      const newStart = performance.now()
      const coreResult = core.retrieve(defaultOpsContext(), {
        query,
        scopeIds,
        limit,
      })
      const newMs = performance.now() - newStart
      const mappedNew = []
      for (const hit of coreResult.hits) {
        let legacyId = newMemoryIdsByLegacy.get(hit.id)
        if (legacyId === undefined) {
          legacyId = core.getMemory(defaultOpsContext(), hit.id)?.legacyId ?? null
          newMemoryIdsByLegacy.set(hit.id, legacyId)
        }
        if (legacyId) mappedNew.push(legacyId)
      }
      const legacyIds = legacyHits.map((hit) => hit.id)
      const overlap = legacyIds.filter((id) => mappedNew.includes(id)).length
      if (legacyIds.length > 0) legacyHitQueries += 1
      if (coreResult.hits.length > 0) newHitQueries += 1
      overlapTotal += overlap
      results.push({
        query,
        legacy: { hits: legacyIds.length, ms: Number(legacyMs.toFixed(2)), ids: legacyIds },
        core: {
          hits: coreResult.hits.length,
          ms: Number(newMs.toFixed(2)),
          ids: coreResult.hits.map((hit) => hit.id),
          mappedLegacyIds: mappedNew,
        },
        overlap,
      })
    }
    const summary = {
      workspaceId,
      queries: queries.length,
      limit,
      legacyHitRate: Number((legacyHitQueries / queries.length).toFixed(3)),
      coreHitRate: Number((newHitQueries / queries.length).toFixed(3)),
      averageOverlapAtK: Number((overlapTotal / queries.length).toFixed(3)),
      averageLegacyMs: Number(
        (results.reduce((sum, item) => sum + item.legacy.ms, 0) / results.length).toFixed(2),
      ),
      averageCoreMs: Number(
        (results.reduce((sum, item) => sum + item.core.ms, 0) / results.length).toFixed(2),
      ),
    }
    const regression =
      legacyHitQueries > 0 && newHitQueries < legacyHitQueries * 0.8
    const report = { ok: !regression, summary, results }
    console.log(JSON.stringify(report, null, 2))
    if (regression && failOnRegression) exitCode = 1
  }
} finally {
  core.close()
  handle.sqlite.close()
}
process.exitCode = exitCode
