import {
  addMemorySource,
  claimNextMemoryJob,
  createMemoryEntry,
  failMemoryJob,
  findMemoryEntry,
  finishMemoryJob,
  getMemoryRevision,
  getRun,
  getSession,
  getWorkspace,
  hashMemoryValue,
  listRunEvents,
  listServerTargets,
  listSuppressions,
  reviseMemoryEntry,
  updateMemoryMetadata,
  type MemoryJobRow,
  type OpsDatabase,
} from '@ops-agent/core-db'
import type { ChatMessage, ModelClient } from '@ops-agent/core-agent'
import { embedTexts, redactText, resolveEmbeddingConfig } from '@ops-agent/core-app'
import {
  buildRunTranscript,
  opsCategoryForKind,
  splitTaskSummary,
  type OpsMemoryRuntime,
  type RunEventLike,
} from '@ops-agent/memory-ops-adapter'

/** 项目记忆自动整理：任务总结 + 稳定事实，口径参考 Qoder 的 task_summary_experience。 */

const MAX_FACTS = 10
const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'budget_exceeded'])

const EXTRACTION_SYSTEM_PROMPT = `你是项目长期记忆整理器。根据一次运维任务的完整过程，产出两部分内容：
1) task_summary：这次任务的可复用总结；
2) facts：跨会话仍然有用的稳定事实、环境、决策、偏好和坑。

只输出一个 JSON 对象，不要 Markdown，不要解释。格式：
{
  "task_summary": {
    "title": "不超过 40 字的任务名",
    "content": "Markdown：## 任务\\n需求与背景\\n## 过程\\n关键步骤与命令（脱敏）\\n## 结论\\n最终结论或未完成原因\\n## 坑\\n踩过的坑与规避方式",
    "usage_scenario": ["再次遇到类似问题时的场景", "..."],
    "keywords": ["便于检索的关键词", "..."]
  },
  "facts": [
    {"kind":"fact|preference|decision|environment|pitfall","entity":"对象","predicate":"属性","content":"一句完整事实","environment":"环境别名或空字符串","assertion":"current|planned|historical|hypothetical","replaces_previous":true|false}
  ]
}

规则：
- 任务总结要写清用户真正想要什么、做到哪一步、为什么停、下一步是什么；失败或中断也要总结。
- 只提取用户明确陈述或工具结果证实的稳定配置、路径、版本、端口、依赖、约束和决策。
- 不要提取瞬时状态、一次性操作、日志原文、问候或未确认的猜测。
- 不要写密码、Token、API Key、私钥、Cookie；命令里的敏感值写 [REDACTED]。
- 用户讨论假设、计划或过去状态时，assertion 标为 hypothetical/planned/historical，replaces_previous=false。
- 只有用户明确表示“现在改成/已升级/以后用”等修正时才 replaces_previous=true。
- entity 和 predicate 简短稳定，例如 entity="生产数据库", predicate="版本"。
- 如果整个任务只涉及一个已知环境别名，facts 的 environment 必须填写该别名。
- 没有值得记忆的事实时 facts 输出 []。`

interface ExtractedFact {
  kind: string
  entity: string
  predicate: string
  content: string
  environment: string | null
  replaces_previous: boolean
}

interface ExtractedTaskSummary {
  title: string
  content: string
  usage_scenario: string[]
  keywords: string[]
}

interface MemoryExtraction {
  summary: ExtractedTaskSummary | null
  facts: ExtractedFact[]
}

function collapse(value: unknown, limit: number): string {
  return String(value ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ')
    .slice(0, limit)
}

function stringList(value: unknown, limit = 12): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => collapse(item, 120))
    .filter(Boolean)
    .slice(0, limit)
}

function parseJsonObject(raw: string): unknown {
  let text = String(raw ?? '').trim()
  if (text.startsWith('```')) {
    text = text.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '')
  }
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end < start) return null
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
}

function normalizeFact(record: Record<string, unknown>): ExtractedFact | null {
  const allowed = ['fact', 'preference', 'decision', 'environment', 'pitfall']
  const kind = allowed.includes(String(record.kind ?? 'fact'))
    ? String(record.kind ?? 'fact')
    : 'fact'
  const entity = collapse(record.entity, 100)
  const predicate = collapse(record.predicate, 100)
  const content = collapse(record.content, 500)
  if (!entity || !predicate || content.length < 4) return null
  if (String(record.assertion ?? 'current') !== 'current') return null
  return {
    kind,
    entity,
    predicate,
    content,
    environment:
      String(record.environment ?? '')
        .trim()
        .slice(0, 64) || null,
    replaces_previous: Boolean(record.replaces_previous),
  }
}

/** 兼容旧测试：只解析 facts 数组。 */
export function parseMemoryFacts(raw: string): ExtractedFact[] {
  let text = String(raw ?? '').trim()
  if (text.startsWith('```')) {
    text = text.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '')
  }
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start < 0 || end < start) return []
  let data: unknown
  try {
    data = JSON.parse(text.slice(start, end + 1))
  } catch {
    return []
  }
  if (!Array.isArray(data)) return []
  const facts: ExtractedFact[] = []
  const seen = new Set<string>()
  for (const item of data.slice(0, MAX_FACTS * 2)) {
    if (!item || typeof item !== 'object') continue
    const fact = normalizeFact(item as Record<string, unknown>)
    if (!fact) continue
    const key = `${fact.entity.toLowerCase()}\u0000${fact.predicate.toLowerCase()}\u0000${fact.content.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    facts.push(fact)
    if (facts.length >= MAX_FACTS) break
  }
  return facts
}

export function parseMemoryExtraction(raw: string): MemoryExtraction {
  const data = parseJsonObject(raw)
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { summary: null, facts: parseMemoryFacts(raw) }
  }
  const record = data as Record<string, unknown>
  if (!('task_summary' in record) && !Array.isArray(record.facts)) {
    return { summary: null, facts: parseMemoryFacts(raw) }
  }
  const summaryRaw =
    record.task_summary && typeof record.task_summary === 'object'
      ? (record.task_summary as Record<string, unknown>)
      : null
  let summary: ExtractedTaskSummary | null = null
  if (summaryRaw) {
    const title = collapse(summaryRaw.title, 120)
    const content = String(summaryRaw.content ?? '').trim().slice(0, 8000)
    if (title && content.length >= 20) {
      summary = {
        title,
        content,
        usage_scenario: stringList(summaryRaw.usage_scenario),
        keywords: stringList(summaryRaw.keywords),
      }
    }
  }
  const facts: ExtractedFact[] = []
  const seen = new Set<string>()
  const rawFacts = Array.isArray(record.facts) ? record.facts : []
  for (const item of rawFacts.slice(0, MAX_FACTS * 2)) {
    if (!item || typeof item !== 'object') continue
    const fact = normalizeFact(item as Record<string, unknown>)
    if (!fact) continue
    const key = `${fact.entity.toLowerCase()}\u0000${fact.predicate.toLowerCase()}\u0000${fact.content.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    facts.push(fact)
    if (facts.length >= MAX_FACTS) break
  }
  return { summary, facts }
}

/** 把抽取结果写入记忆库；返回写入/更新/冲突/挂源的条数。 */
export function storeFacts(
  db: OpsDatabase,
  input: {
    workspaceId: string
    facts: ExtractedFact[]
    sourceId: string
    sourceSessionId: string
    sourceTime: string | null
    sourceHash: string
    environments: string[]
    embeddings?: Array<number[] | null>
    embeddingModelKey?: string | null
  },
): number {
  let stored = 0
  for (const [index, fact] of input.facts.entries()) {
    if (fact.environment && !input.environments.includes(fact.environment)) {
      fact.environment = null
    }
    if (
      listSuppressions(db, {
        workspaceId: input.workspaceId,
        sourceType: 'run',
        sourceId: input.sourceId,
      }).length > 0
    ) {
      continue
    }
    const entry = findMemoryEntry(db, {
      workspaceId: input.workspaceId,
      environmentAlias: fact.environment,
      entity: fact.entity,
      predicate: fact.predicate,
    })
    if (entry && entry.status === 'forgotten') continue
    if (
      entry &&
      listSuppressions(db, { workspaceId: input.workspaceId, entryId: entry.id }).length > 0
    ) {
      continue
    }
    const content = redactText(fact.content)
    const digest = hashMemoryValue(content)
    if (entry?.currentRevisionId) {
      const current = getMemoryRevision(db, entry.currentRevisionId)
      if (current?.contentHash === digest) {
        addMemorySource(db, current.id, {
          sourceType: 'run',
          sourceId: input.sourceId,
          sourceSessionId: input.sourceSessionId,
          sourceTime: input.sourceTime,
          sourceContentHash: input.sourceHash,
        })
        stored += 1
        continue
      }
    }
    const source = {
      origin: 'auto',
      sourceType: 'run',
      sourceId: input.sourceId,
      sourceTime: input.sourceTime,
      sourceContentHash: input.sourceHash,
    }
    const embedding = input.embeddings?.[index] ?? null
    const embeddingModelKey = embedding ? (input.embeddingModelKey ?? null) : null
    if (!entry) {
      createMemoryEntry(db, {
        workspaceId: input.workspaceId,
        environmentAlias: fact.environment,
        kind: fact.kind,
        entity: fact.entity,
        predicate: fact.predicate,
        value: content,
        confidence: 0.5,
        sourceSessionId: input.sourceSessionId,
        source: 'auto',
        ...source,
        ...(embedding ? { embedding, embeddingModelKey } : {}),
      })
      stored += 1
      continue
    }
    reviseMemoryEntry(db, entry.id, content, input.sourceSessionId, {
      ...source,
      ...(fact.replaces_previous ? {} : { status: 'conflict' }),
      ...(embedding ? { embedding, embeddingModelKey } : {}),
    })
    stored += 1
  }
  return stored
}

function buildRunDigest(
  db: OpsDatabase,
  run: {
    id: string
    question: string
    error?: string | null
    answer?: string | null
    status: string
  },
): string {
  const events = listRunEvents(db, run.id)
  const results = new Map<string, { ok: boolean; content: string }>()
  for (const event of events) {
    if (event.kind !== 'tool_result') continue
    const payload = (event.payload ?? {}) as Record<string, unknown>
    results.set(String(payload.id ?? payload.call_id ?? ''), {
      ok: payload.ok !== false && payload.is_error !== true,
      content: String(payload.content ?? ''),
    })
  }
  const lines: string[] = []
  let used = 0
  const calls = events.filter((event) => event.kind === 'tool_call').slice(-30)
  for (const event of calls) {
    const payload = (event.payload ?? {}) as Record<string, unknown>
    const name = String(payload.name ?? payload.tool ?? '')
    const callId = String(payload.id ?? '')
    const result = results.get(callId)
    let target = ''
    try {
      target = JSON.stringify(payload.arguments ?? {}).slice(0, 260)
    } catch {
      target = String(payload.arguments ?? '').slice(0, 260)
    }
    const line = `- ${name} ${target} => ${
      result
        ? `${result.ok ? '成功' : '失败'}：${redactText(result.content).slice(0, 420)}`
        : '未完成'
    }`
    if (used + line.length > 9000) break
    lines.push(line)
    used += line.length
  }
  const streamed = events
    .filter((event) => event.kind === 'assistant_delta')
    .map((event) => String(((event.payload ?? {}) as Record<string, unknown>).content ?? ''))
    .join('')
    .trim()
  return [
    `用户问题：\n${run.question.slice(0, 2500)}`,
    lines.length > 0 ? `工具过程：\n${lines.join('\n')}` : '工具过程：无',
    streamed ? `已输出内容：\n${redactText(streamed).slice(-2500)}` : '',
    run.answer ? `最终回答：\n${redactText(run.answer).slice(0, 4000)}` : '',
    run.error ? `失败/中断原因：\n${redactText(run.error).slice(0, 1000)}` : '',
    `运行状态：${run.status}`,
  ]
    .filter(Boolean)
    .join('\n\n')
}

async function extractMemories(
  model: ModelClient,
  input: { digest: string; environments: string[] },
): Promise<MemoryExtraction> {
  const userContent = `已知环境别名：${
    input.environments.length > 0 ? input.environments.join('、') : '无'
  }\n\n任务过程：\n${input.digest}`
  const messages: ChatMessage[] = [
    { role: 'system', content: EXTRACTION_SYSTEM_PROMPT },
    { role: 'user', content: userContent },
  ]
  let response = await model.chat({ messages, temperature: 0, maxOutputTokens: 1800 })
  let parsed = parseMemoryExtraction(response.content ?? '')
  if (!parsed.summary && parsed.facts.length === 0) {
    response = await model.chat({
      messages: [
        ...messages,
        { role: 'assistant', content: String(response.content ?? '') },
        {
          role: 'user',
          content:
            '上一次输出不是合法 JSON。请只输出一个 JSON 对象，包含 task_summary 与 facts；content 内换行用 \\n 转义。',
        },
      ],
      temperature: 0,
      maxOutputTokens: 1800,
    })
    parsed = parseMemoryExtraction(response.content ?? '')
  }
  return parsed
}

async function storeTaskSummary(
  db: OpsDatabase,
  input: {
    workspaceId: string
    runId: string
    sessionId: string
    summary: ExtractedTaskSummary
    sourceTime: string | null
    sourceHash: string
    embedding: number[] | null
    embeddingModelKey: string | null
  },
): Promise<boolean> {
  const content = redactText(input.summary.content)
  if (content.trim().length < 20) return false
  const predicate = `run:${input.runId}`.slice(0, 200)
  const existing = findMemoryEntry(db, {
    workspaceId: input.workspaceId,
    environmentAlias: null,
    entity: 'task',
    predicate,
  })
  if (existing?.status === 'forgotten') return false
  if (
    existing &&
    listSuppressions(db, { workspaceId: input.workspaceId, entryId: existing.id }).length > 0
  ) {
    return false
  }
  const meta = {
    title: redactText(input.summary.title).slice(0, 200),
    usageScenario: input.summary.usage_scenario.map((item) => redactText(item)),
    keywords: input.summary.keywords.map((item) => redactText(item)),
  }
  if (!existing) {
    createMemoryEntry(db, {
      workspaceId: input.workspaceId,
      environmentAlias: null,
      kind: 'task_summary',
      entity: 'task',
      predicate,
      value: content,
      confidence: 0.7,
      sourceSessionId: input.sessionId,
      source: 'auto',
      sourceType: 'run',
      sourceId: input.runId,
      sourceTime: input.sourceTime,
      sourceContentHash: input.sourceHash,
      ...meta,
      ...(input.embedding
        ? { embedding: input.embedding, embeddingModelKey: input.embeddingModelKey }
        : {}),
    })
    return true
  }
  reviseMemoryEntry(db, existing.id, content, input.sessionId, {
    origin: 'auto',
    sourceType: 'run',
    sourceId: input.runId,
    sourceTime: input.sourceTime,
    sourceContentHash: input.sourceHash,
    ...(input.embedding
      ? { embedding: input.embedding, embeddingModelKey: input.embeddingModelKey }
      : {}),
  })
  updateMemoryMetadata(db, existing.id, { ...meta, source: 'auto' })
  return true
}

async function processJob(
  db: OpsDatabase,
  job: MemoryJobRow,
  model: ModelClient,
  memory?: OpsMemoryRuntime,
): Promise<void> {
  const run = getRun(db, job.sourceId)
  const session = run ? getSession(db, run.sessionId) : null
  const workspace = session?.workspaceId ? getWorkspace(db, session.workspaceId) : null
  if (
    !run ||
    !TERMINAL_STATUSES.has(run.status) ||
    !session ||
    !workspace ||
    workspace.archivedAt ||
    !session.shareMemory
  ) {
    finishMemoryJob(db, job.id)
    return
  }
  if (!run.question && !run.answer && !run.error) {
    finishMemoryJob(db, job.id)
    return
  }
  let reflectTaskId: string | null = null
  if (memory) {
    try {
      reflectTaskId = memory.core.enqueueTask(memory.ctx, {
        taskType: 'reflect',
        taskId: run.id,
        scopeId: memory.ensureWorkspace(workspace.id),
      }).id
    } catch {
      reflectTaskId = null
    }
  }
  const environments = listServerTargets(db).map((target) => target.alias)
  const hostAliases = new Set<string>()
  for (const event of listRunEvents(db, run.id)) {
    if (event.kind !== 'tool_call') continue
    const payload = (event.payload ?? {}) as Record<string, unknown>
    const args =
      payload.arguments && typeof payload.arguments === 'object'
        ? (payload.arguments as Record<string, unknown>)
        : payload
    const host = typeof args.host === 'string' ? args.host.trim() : ''
    if (host && environments.includes(host)) hostAliases.add(host)
  }
  const defaultEnvironment = hostAliases.size === 1 ? [...hostAliases][0] : null
  const digest = buildRunDigest(db, run)
  const extraction = await extractMemories(model, { digest, environments })
  if (defaultEnvironment) {
    for (const fact of extraction.facts) {
      if (!fact.environment) fact.environment = defaultEnvironment
    }
  }
  const config = resolveEmbeddingConfig(db)
  let embeddingModelKey: string | null = null
  let summaryEmbedding: number[] | null = null
  if (extraction.summary) {
    if (config) {
      try {
        const [vector] = await embedTexts(config, [
          `${extraction.summary.title}\n${extraction.summary.keywords.join(' ')}\n${extraction.summary.content.slice(0, 1500)}`,
        ])
        summaryEmbedding = vector ?? null
        if (summaryEmbedding) embeddingModelKey = `${config.baseUrl}|${config.model}`
      } catch {
        summaryEmbedding = null
      }
    }
    await storeTaskSummary(db, {
      workspaceId: workspace.id,
      runId: run.id,
      sessionId: session.id,
      summary: extraction.summary,
      sourceTime: run.finishedAt,
      sourceHash: hashMemoryValue(digest),
      embedding: summaryEmbedding,
      embeddingModelKey,
    })
  }
  let factEmbeddings: Array<number[] | null> | undefined
  if (extraction.facts.length > 0) {
    if (config) {
      try {
        factEmbeddings = await embedTexts(
          config,
          extraction.facts.map((fact) => fact.content),
        )
        embeddingModelKey = `${config.baseUrl}|${config.model}`
      } catch {
        factEmbeddings = undefined
      }
    }
    storeFacts(db, {
      workspaceId: workspace.id,
      facts: extraction.facts,
      sourceId: run.id,
      sourceSessionId: session.id,
      sourceTime: run.finishedAt,
      sourceHash: hashMemoryValue(digest),
      environments,
      ...(factEmbeddings ? { embeddings: factEmbeddings, embeddingModelKey } : {}),
    })
  }
  if (memory && (extraction.summary || extraction.facts.length > 0)) {
    try {
      const events = listRunEvents(db, run.id) as unknown as RunEventLike[]
      const bundle = buildRunTranscript(events, {
        id: run.id,
        question: run.question,
        answer: run.answer ?? null,
        error: run.error ?? null,
        status: run.status,
        finishedAt: run.finishedAt ?? null,
      })
      const summary = extraction.summary
      const title = summary ? redactText(summary.title).slice(0, 200) : ''
      memory.reflect(workspace.id, {
        sessionRef: session.id,
        runRef: run.id,
        summary: summary
          ? {
              title,
              digest: redactText(summary.content).slice(0, 2000),
              summary: splitTaskSummary(redactText(summary.content), title),
              completenessState:
                run.status === 'succeeded'
                  ? 'completed'
                  : run.status === 'failed'
                    ? 'failed'
                    : 'partial',
              keywords: summary.keywords.map((item) => redactText(item)),
              transcript: bundle.transcript,
              taskFinishedAt: run.finishedAt ?? null,
              embedding: summaryEmbedding,
              embeddingModel: embeddingModelKey,
            }
          : null,
        facts: extraction.facts.map((fact, index) => ({
          kind: fact.kind,
          category: opsCategoryForKind(fact.kind),
          entity: fact.entity,
          predicate: fact.predicate,
          content: redactText(fact.content),
          environment: fact.environment,
          sourceLevel: 'assistant_inferred' as const,
          evidenceKind: 'assistant' as const,
          verified: false,
          replacesPrevious: fact.replaces_previous,
          confidence: 0.5,
          embedding: factEmbeddings?.[index] ?? null,
        })),
        sourceRef: {
          sourceType: 'run',
          sourceId: run.id,
          sourceSessionId: session.id,
          sourceTime: run.finishedAt ?? null,
          readable: true,
        },
        embeddingModel: embeddingModelKey,
      })
      if (reflectTaskId) memory.core.finishTask(reflectTaskId)
    } catch (error) {
      // 旧表已写入成功；新内核失败不应回滚任务，只记录后继续观察。
      if (reflectTaskId) {
        memory.core.failTask(
          reflectTaskId,
          error instanceof Error ? error.message : String(error),
        )
      }
      console.warn('[memory-core] 反思写入失败', error)
    }
  } else if (reflectTaskId && memory) {
    memory.core.skipTask(reflectTaskId, 'empty_extraction')
  }
  finishMemoryJob(db, job.id)
}

/** 处理至多 maxJobs 个记忆任务；返回处理数量。 */
export async function processMemoryJobs(options: {
  db: OpsDatabase
  model: ModelClient
  maxJobs?: number
  memory?: OpsMemoryRuntime
}): Promise<number> {
  let processed = 0
  for (let index = 0; index < Math.max(1, options.maxJobs ?? 1); index += 1) {
    const job = claimNextMemoryJob(options.db)
    if (!job) break
    try {
      await processJob(options.db, job, options.model, options.memory)
    } catch (error) {
      failMemoryJob(options.db, job.id, {
        errorCode: error instanceof Error ? error.name : 'Error',
        retryDelaySeconds: 120,
      })
    }
    processed += 1
  }
  return processed
}
