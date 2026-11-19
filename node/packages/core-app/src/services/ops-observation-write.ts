import { randomUUID } from 'node:crypto'

import {
  opsFacts,
  opsObservationBatches,
  opsObservations,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { and, eq, inArray } from 'drizzle-orm'

/**
 * 一次采集的事务落库：批次、不可变观测、当前事实指针。
 * 观测保留历史，ops_facts 只保存每个 fact_key 的最新值。
 */

export interface ObservationFactInput {
  category: string
  factKey: string
  value: unknown
  unit?: string | null
  /** collected（默认）| missing（权限不足/命令缺失/被截断）；空值不再冒充“已采集”。 */
  status?: 'collected' | 'missing'
}

export interface WriteObservationBatchInput {
  workspaceId: string
  resourceId: string
  jobId: string
  mode: string
  collectorId: string
  collectorVersion: string
  observedAt: string
  facts: ObservationFactInput[]
  /** 本次采集覆盖的分类；同一事务内只删除这些分类的旧当前值。 */
  replaceCategories: string[]
  /** 只替换指定 (分类, fact_key)，用于与其他采集器共用一个分类时避免互相清空。 */
  replaceFacts?: Array<{ category: string; factKey: string }>
}

export interface WriteObservationBatchResult {
  batchId: string
  count: number
}

export function writeObservationBatch(
  db: OpsDatabase,
  input: WriteObservationBatchInput,
): WriteObservationBatchResult {
  const batchId = randomUUID()
  const seen = new Set<string>()
  const facts = input.facts.filter((fact) => {
    const key = `${fact.category}\u0000${fact.factKey}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const coverage = { job_id: input.jobId }

  db.transaction((tx) => {
    tx.insert(opsObservationBatches)
      .values({
        id: batchId,
        workspaceId: input.workspaceId,
        resourceId: input.resourceId,
        mode: input.mode,
        status: 'succeeded',
        planned: facts.length,
        succeeded: facts.length,
        failed: 0,
        skipped: 0,
        coverage,
        error: null,
        startedAt: input.observedAt,
        finishedAt: input.observedAt,
      })
      .run()

    if (facts.length > 0) {
      tx.insert(opsObservations)
        .values(
          facts.map((fact) => ({
            id: randomUUID(),
            batchId,
            workspaceId: input.workspaceId,
            resourceId: input.resourceId,
            category: fact.category,
            factKey: fact.factKey,
            value: fact.value,
            unit: fact.unit ?? null,
            origin: 'collector',
            collectorId: input.collectorId,
            collectorVersion: input.collectorVersion,
            observedAt: input.observedAt,
            receivedAt: input.observedAt,
            expiresAt: null,
            evidenceId: null,
            collectionStatus: fact.status ?? 'collected',
            coverage,
            schemaVersion: 1,
          })),
        )
        .run()
    }

    const categories = [...new Set(input.replaceCategories.filter((value) => value.length > 0))]
    if (categories.length > 0) {
      tx.delete(opsFacts)
        .where(
          and(
            eq(opsFacts.workspaceId, input.workspaceId),
            eq(opsFacts.resourceId, input.resourceId),
            inArray(opsFacts.category, categories),
          ),
        )
        .run()
    }
    for (const entry of input.replaceFacts ?? []) {
      tx.delete(opsFacts)
        .where(
          and(
            eq(opsFacts.workspaceId, input.workspaceId),
            eq(opsFacts.resourceId, input.resourceId),
            eq(opsFacts.category, entry.category),
            eq(opsFacts.factKey, entry.factKey),
          ),
        )
        .run()
    }
    if (facts.length > 0) {
      tx.insert(opsFacts)
        .values(
          facts.map((fact) => ({
            workspaceId: input.workspaceId,
            resourceId: input.resourceId,
            category: fact.category,
            factKey: fact.factKey,
            value: fact.value,
            unit: fact.unit ?? null,
            origin: 'collector',
            collectorId: input.collectorId,
            collectorVersion: input.collectorVersion,
            observedAt: input.observedAt,
            receivedAt: input.observedAt,
            expiresAt: null,
            evidenceId: null,
            collectionStatus: fact.status ?? 'collected',
            coverage,
            batchId,
            schemaVersion: 1,
          })),
        )
        .run()
    }
  })

  return { batchId, count: facts.length }
}

export function writeFailedObservationBatch(
  db: OpsDatabase,
  input: {
    workspaceId: string
    resourceId: string
    jobId: string
    mode: string
    observedAt: string
    error: string
  },
): { batchId: string } {
  const batchId = randomUUID()
  db.insert(opsObservationBatches)
    .values({
      id: batchId,
      workspaceId: input.workspaceId,
      resourceId: input.resourceId,
      mode: input.mode,
      status: 'failed',
      planned: 0,
      succeeded: 0,
      failed: 1,
      skipped: 0,
      coverage: { job_id: input.jobId },
      error: input.error.slice(0, 500),
      startedAt: input.observedAt,
      finishedAt: input.observedAt,
    })
    .run()
  return { batchId }
}
