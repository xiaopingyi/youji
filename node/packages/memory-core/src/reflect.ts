import type { SqliteLike } from './db'
import { MemoryCoreError } from './errors'
import { newId, nowIso } from './ids'
import { remember } from './long-term'
import { enqueueReview } from './review'
import { getCategoryProfile } from './rules'
import { assertScopeAccess } from './scopes'
import { writeTaskSummary } from './short-term'
import type {
  EvidenceRef,
  MemoryContext,
  ReflectFactInput,
  ReflectInput,
  ReflectResult,
  SourceLevel,
} from './types'

const KIND_TO_CATEGORY: Record<string, string> = {
  fact: 'domain_knowledge',
  preference: 'user_info',
  decision: 'decision',
  environment: 'environment_config',
  pitfall: 'diagnosis',
  architecture: 'architecture',
  diagnosis: 'diagnosis',
}

function resolveCategory(fact: ReflectFactInput): string {
  if (fact.category?.trim()) return fact.category.trim()
  return KIND_TO_CATEGORY[fact.kind ?? 'fact'] ?? 'others'
}

function resolveSourceLevel(fact: ReflectFactInput): SourceLevel {
  const level = fact.sourceLevel ?? 'assistant_inferred'
  if (level === 'tool_verified' && fact.verified === false) return 'assistant_inferred'
  return level
}

function traceStart(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  input: ReflectInput,
  now: string,
): string {
  const id = input.traceId ?? newId()
  sqlite
    .prepare(
      `INSERT INTO agent_trace
        (id, tenant_id, agent_id, type, chat_session_ref, scope_id, triggered_at, created_at,
         completed_at, status, detail_json)
       VALUES (?, ?, ?, 'reflect', ?, ?, ?, ?, NULL, 'running', NULL)`,
    )
    .run(id, ctx.tenantId, ctx.agentId, input.sessionRef ?? null, input.scopeId, now, now)
  return id
}

function traceFinish(
  sqlite: SqliteLike,
  traceId: string,
  status: 'done' | 'failed',
  detail: Record<string, unknown>,
  now: string,
): void {
  sqlite
    .prepare('UPDATE agent_trace SET status = ?, completed_at = ?, detail_json = ? WHERE id = ?')
    .run(status, now, JSON.stringify(detail), traceId)
}

/**
 * 反思：先生成短期任务记忆，再按类目 auto_extract 与来源等级提升长期事实。
 * 任务总结永远不进长期记忆；未验证的工具输出不能独立成为长期事实。
 */
export function reflect(sqlite: SqliteLike, ctx: MemoryContext, input: ReflectInput): ReflectResult {
  assertScopeAccess(sqlite, ctx, input.scopeId, 'write')
  const now = nowIso()
  const traceId = traceStart(sqlite, ctx, input, now)
  const result: ReflectResult = {
    shortTermId: null,
    longTermIds: [],
    conflicts: 0,
    skipped: 0,
    reviewIds: [],
  }
  try {
    if (input.summary) {
      const shortTerm = writeTaskSummary(sqlite, ctx, {
        scopeId: input.scopeId,
        sessionRef: input.sessionRef ?? null,
        runRef: input.runRef ?? null,
        summary: input.summary,
        opSource: 'reflect',
      })
      result.shortTermId = shortTerm.id
    }
    const evidence: EvidenceRef[] = input.sourceRef ? [input.sourceRef] : []
    for (const fact of input.facts ?? []) {
      const category = resolveCategory(fact)
      const profile = getCategoryProfile(sqlite, category)
      if (!profile || !profile.enabled || !profile.autoExtract) {
        result.skipped += 1
        continue
      }
      if (fact.evidenceKind === 'tool' && fact.verified !== true) {
        // 工具输出不自动变长期事实。
        result.skipped += 1
        continue
      }
      const sourceLevel = resolveSourceLevel(fact)
      const confidence =
        fact.confidence ?? (sourceLevel === 'user_confirmed' ? 0.9 : sourceLevel === 'tool_verified' ? 0.8 : 0.5)
      let view: ReturnType<typeof remember>
      try {
        view = remember(sqlite, ctx, {
        scopeId: input.scopeId,
        title: `${fact.entity} · ${fact.predicate}`.slice(0, 200),
        content: fact.content,
        category,
        kind: fact.kind ?? 'fact',
        entity: fact.entity,
        predicate: fact.predicate,
        environment: fact.environment ?? null,
        sourceLevel,
        origin: 'auto',
        source: 'auto',
        confidence,
        keywords: fact.keywords ?? [],
        usageScenario: fact.usageScenario ?? [],
        evidence,
        embedding: fact.embedding ?? null,
        embeddingModel: input.embeddingModel ?? null,
        autoExtracted: true,
        replacesPrevious: sourceLevel === 'user_confirmed' && fact.replacesPrevious === true,
        opSource: 'reflect',
        })
      } catch (error) {
        if (error instanceof MemoryCoreError && error.code === 'suppressed') {
          result.skipped += 1
          continue
        }
        throw error
      }
      if (view.status === 'conflict') {
        result.conflicts += 1
        result.reviewIds.push(
          enqueueReview(sqlite, ctx, {
            scopeId: input.scopeId,
            kind: 'conflict',
            payload: {
              memoryId: view.id,
              title: view.title,
              incoming: fact.content,
              current: view.content,
              runRef: input.runRef ?? null,
            },
          }),
        )
      } else {
        result.longTermIds.push(view.id)
      }
    }
    traceFinish(
      sqlite,
      traceId,
      'done',
      {
        shortTermId: result.shortTermId,
        longTerm: result.longTermIds.length,
        conflicts: result.conflicts,
        skipped: result.skipped,
      },
      now,
    )
    return result
  } catch (error) {
    traceFinish(
      sqlite,
      traceId,
      'failed',
      { error: error instanceof Error ? error.message : String(error) },
      now,
    )
    throw error
  }
}
