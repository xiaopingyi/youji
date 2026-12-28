import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { messages, runEvents, runs, sessionEvents, sessions } from '../schema'
import { runInjections } from '../schema.generated'

export const ACTIVE_STATUSES = ['running', 'waiting_approval', 'waiting_client_tool'] as const
export const TERMINAL_STATUSES = ['succeeded', 'failed', 'cancelled', 'budget_exceeded'] as const

export type RunRow = typeof runs.$inferSelect
export type RunEventRow = typeof runEvents.$inferSelect

export interface CreateRunInput {
  sessionId: string
  question: string
  agentVersionId?: string | null
  parentRunId?: string | null
  scheduledTaskId?: string | null
  attachmentIds?: string[]
  autoContinue?: boolean
  readOnly?: boolean
  recordUserMessage?: boolean
}

export function sqliteNow(): string {
  return new Date()
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
}

function markSession(
  tx: any,
  sessionId: string,
  status: string,
  options: { unread?: boolean; keepActive?: boolean } = {},
): void {
  const row = tx
    .select({ lastRunStatus: sessions.lastRunStatus })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .get() as { lastRunStatus: string | null } | undefined
  if (!row) return
  if (
    options.keepActive &&
    row.lastRunStatus &&
    (ACTIVE_STATUSES as readonly string[]).includes(row.lastRunStatus)
  ) {
    return
  }
  tx.update(sessions)
    .set({
      lastRunStatus: status,
      lastRunAt: sqliteNow(),
      ...(options.unread ? { unread: true } : {}),
    })
    .where(eq(sessions.id, sessionId))
    .run()
}

function nextSeq(tx: any, runId: string): number {
  const row = tx
    .select({ value: sql<number>`coalesce(max(${runEvents.seq}), 0)` })
    .from(runEvents)
    .where(eq(runEvents.runId, runId))
    .get() as { value: number } | undefined
  return Number(row?.value ?? 0) + 1
}

function appendEventTx(
  tx: any,
  runId: string,
  kind: string,
  payload: Record<string, unknown>,
): number {
  // 思考是累计快照：连续快照只更新上一条，避免每个 token 一行把历史挤爆。
  if (kind === 'assistant_thinking') {
    const last = tx
      .select({ id: runEvents.id, seq: runEvents.seq, kind: runEvents.kind })
      .from(runEvents)
      .where(eq(runEvents.runId, runId))
      .orderBy(desc(runEvents.seq))
      .limit(1)
      .get() as { id: number; seq: number; kind: string } | undefined
    if (last?.kind === 'assistant_thinking') {
      tx.update(runEvents).set({ payload }).where(eq(runEvents.id, last.id)).run()
      return Number(last.seq)
    }
  }
  const seq = nextSeq(tx, runId)
  tx.insert(runEvents).values({ runId, seq, kind, payload }).run()
  return seq
}

export function appendRunEvent(
  db: OpsDatabase,
  runId: string,
  kind: string,
  payload: Record<string, unknown>,
): number {
  return db.transaction((tx) => appendEventTx(tx, runId, kind, payload))
}

export function createRun(db: OpsDatabase, input: CreateRunInput): RunRow {
  const runId = randomUUID()
  const attachmentIds = [...(input.attachmentIds ?? [])]
  return db.transaction((tx) => {
    let messageId: number | null = null
    if (input.recordUserMessage !== false) {
      const inserted = tx
        .insert(messages)
        .values({
          sessionId: input.sessionId,
          role: 'user',
          content: input.question,
          attachmentIds,
        })
        .run()
      messageId = Number(inserted.lastInsertRowid)
      tx.insert(sessionEvents)
        .values({
          sessionId: input.sessionId,
          runId,
          kind: 'message',
          role: 'user',
          content: input.question,
          callId: null,
          toolName: null,
          payload: { message_id: messageId },
        })
        .run()
    }
    tx.insert(runs)
      .values({
        id: runId,
        sessionId: input.sessionId,
        questionMessageId: messageId,
        agentVersionId: input.agentVersionId ?? null,
        parentRunId: input.parentRunId ?? null,
        scheduledTaskId: input.scheduledTaskId ?? null,
        status: 'queued',
        cancelRequested: false,
        autoContinue: Boolean(input.autoContinue),
        readOnly: Boolean(input.readOnly),
        question: input.question,
        attachmentIds,
        answer: null,
        error: null,
        startedAt: null,
        finishedAt: null,
      })
      .run()
    appendEventTx(tx, runId, 'status', { status: 'queued' })
    markSession(tx, input.sessionId, 'queued', { keepActive: true })
    return tx.select().from(runs).where(eq(runs.id, runId)).get() as RunRow
  }) as RunRow
}

export function getRun(db: OpsDatabase, runId: string): RunRow | null {
  return (db.select().from(runs).where(eq(runs.id, runId)).get() as RunRow | undefined) ?? null
}

export function listRuns(db: OpsDatabase, sessionId: string): RunRow[] {
  return db
    .select()
    .from(runs)
    .where(eq(runs.sessionId, sessionId))
    .orderBy(sql`${runs.createdAt} desc`)
    .all() as RunRow[]
}

export function listActiveRunSessionIds(db: OpsDatabase): Set<string> {
  const rows = db
    .select({ sessionId: runs.sessionId })
    .from(runs)
    .where(inArray(runs.status, [...ACTIVE_STATUSES]))
    .all() as Array<{ sessionId: string }>
  return new Set(rows.map((row) => row.sessionId))
}

const SQLITE_BUSY_CODES = new Set(['SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT', 'SQLITE_LOCKED'])

function isBusy(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code
  return Boolean(code && SQLITE_BUSY_CODES.has(code))
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * 领取下一条运行。外部进程（如种子脚本、第二个后端）写库时 WAL 可能返回
 * SQLITE_BUSY_SNAPSHOT；busy_timeout 不覆盖这种错误，需要在事务层重试。
 */
export function claimNextRun(db: OpsDatabase): RunRow | null {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return claimNextRunOnce(db)
    } catch (error) {
      if (!isBusy(error) || attempt === 4) throw error
      sleepSync(50)
    }
  }
  return null
}

function claimNextRunOnce(db: OpsDatabase): RunRow | null {
  return db.transaction((tx) => {
    const active = new Set(
      (
        tx
          .select({ sessionId: runs.sessionId })
          .from(runs)
          .where(inArray(runs.status, [...ACTIVE_STATUSES]))
          .all() as Array<{ sessionId: string }>
      ).map((row) => row.sessionId),
    )
    const queued = tx
      .select()
      .from(runs)
      .where(eq(runs.status, 'queued'))
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .all() as RunRow[]
    const target = queued.find((run) => !active.has(run.sessionId))
    if (!target) return null
    const updated = tx
      .update(runs)
      .set({ status: 'running', startedAt: sqliteNow() })
      .where(and(eq(runs.id, target.id), eq(runs.status, 'queued')))
      .run()
    if (updated.changes === 0) return null
    appendEventTx(tx, target.id, 'status', { status: 'running' })
    markSession(tx, target.sessionId, 'running')
    return tx.select().from(runs).where(eq(runs.id, target.id)).get() as RunRow
  }) as RunRow | null
}

export function updateRunStatus(db: OpsDatabase, runId: string, status: string): void {
  db.transaction((tx) => {
    const row = tx.select().from(runs).where(eq(runs.id, runId)).get() as RunRow | undefined
    if (!row) return
    tx.update(runs)
      .set({
        status,
        ...(status === 'running' && !row.startedAt ? { startedAt: sqliteNow() } : {}),
      })
      .where(eq(runs.id, runId))
      .run()
    appendEventTx(tx, runId, 'status', { status })
    markSession(tx, row.sessionId, status, {
      unread: (TERMINAL_STATUSES as readonly string[]).includes(status),
    })
  })
}

export function finishRun(
  db: OpsDatabase,
  runId: string,
  options: { status: string; answer?: string | null; error?: string | null },
): void {
  db.transaction((tx) => {
    const row = tx.select().from(runs).where(eq(runs.id, runId)).get() as RunRow | undefined
    if (!row) return
    // CAS 守卫：已进入终态的运行不可被延迟收尾覆写（例如看门狗已判 failed 后旧循环返回 succeeded）。
    if ((TERMINAL_STATUSES as readonly string[]).includes(row.status)) return
    tx.update(runs)
      .set({
        status: options.status,
        answer: options.answer ?? null,
        error: options.error ?? null,
        finishedAt: sqliteNow(),
      })
      .where(eq(runs.id, runId))
      .run()
    appendEventTx(tx, runId, 'status', { status: options.status })
    markSession(tx, row.sessionId, options.status, {
      unread: (TERMINAL_STATUSES as readonly string[]).includes(options.status),
    })
  })
}

export function cancelRun(db: OpsDatabase, runId: string): RunRow | null {
  return db.transaction((tx) => {
    const row = tx.select().from(runs).where(eq(runs.id, runId)).get() as RunRow | undefined
    if (!row) return null
    if (row.status === 'running') {
      tx.update(runs).set({ cancelRequested: true }).where(eq(runs.id, runId)).run()
      return tx.select().from(runs).where(eq(runs.id, runId)).get() as RunRow
    }
    if ((ACTIVE_STATUSES as readonly string[]).includes(row.status) || row.status === 'queued') {
      tx.update(runs)
        .set({ status: 'cancelled', finishedAt: sqliteNow() })
        .where(eq(runs.id, runId))
        .run()
      appendEventTx(tx, runId, 'status', { status: 'cancelled' })
      markSession(tx, row.sessionId, 'cancelled', { unread: true })
    }
    return tx.select().from(runs).where(eq(runs.id, runId)).get() as RunRow
  }) as RunRow | null
}

export function listRunEvents(db: OpsDatabase, runId: string, afterSeq = 0): RunEventRow[] {
  return db
    .select()
    .from(runEvents)
    .where(and(eq(runEvents.runId, runId), sql`${runEvents.seq} > ${afterSeq}`))
    .orderBy(asc(runEvents.seq))
    .all() as RunEventRow[]
}

export function listActiveRuns(db: OpsDatabase): RunRow[] {
  return db
    .select()
    .from(runs)
    .where(inArray(runs.status, [...ACTIVE_STATUSES]))
    .orderBy(asc(runs.createdAt))
    .all() as RunRow[]
}

export function listChildRuns(db: OpsDatabase, parentRunId: string): RunRow[] {
  return db
    .select()
    .from(runs)
    .where(eq(runs.parentRunId, parentRunId))
    .orderBy(asc(runs.createdAt))
    .all() as RunRow[]
}

export interface RunInjectionRow {
  id: string
  runId: string
  sessionId: string
  sourceRunId: string | null
  content: string
  status: string
  createdAt: string
  deliveredAt: string | null
}

/** 写入一条运行中实时纠偏指令（供 /steer 与 /interject 共用）。 */
export function enqueueRunInjection(
  db: OpsDatabase,
  input: { runId: string; sessionId: string; content: string; sourceRunId?: string | null },
): RunInjectionRow {
  const id = randomUUID()
  const now = sqliteNow()
  db.insert(runInjections)
    .values({
      id,
      runId: input.runId,
      sessionId: input.sessionId,
      sourceRunId: input.sourceRunId ?? null,
      content: input.content,
      status: 'pending',
      createdAt: now,
      deliveredAt: null,
    })
    .run()
  return db
    .select()
    .from(runInjections)
    .where(eq(runInjections.id, id))
    .get() as RunInjectionRow
}

/** 原子消费并标记某次运行所有待送达的插话/纠偏指令（status: pending -> delivered）。 */
export function consumePendingRunInjections(db: OpsDatabase, runId: string): RunInjectionRow[] {
  return db.transaction((tx) => {
    const pending = tx
      .select()
      .from(runInjections)
      .where(and(eq(runInjections.runId, runId), eq(runInjections.status, 'pending')))
      .orderBy(asc(runInjections.createdAt), asc(runInjections.id))
      .all() as RunInjectionRow[]
    if (pending.length === 0) return []
    const now = sqliteNow()
    tx.update(runInjections)
      .set({ status: 'delivered', deliveredAt: now })
      .where(
        inArray(
          runInjections.id,
          pending.map((item) => item.id),
        ),
      )
      .run()
    return pending.map((item) => ({ ...item, status: 'delivered', deliveredAt: now }))
  })
}

/** 会话最近一次 context_usage 运行事件（跨 run 取最新），用于展示真实上下文占用。 */
export function latestContextUsageEvent(db: OpsDatabase, sessionId: string): RunEventRow | null {
  const row = db
    .select({
      id: runEvents.id,
      runId: runEvents.runId,
      seq: runEvents.seq,
      kind: runEvents.kind,
      payload: runEvents.payload,
      createdAt: runEvents.createdAt,
    })
    .from(runEvents)
    .innerJoin(runs, eq(runEvents.runId, runs.id))
    .where(and(eq(runs.sessionId, sessionId), eq(runEvents.kind, 'context_usage')))
    .orderBy(desc(runEvents.id))
    .limit(1)
    .get() as RunEventRow | undefined
  return row ?? null
}

/** 运行最近一条事件的创建时间（用于卡死检测）。 */
export function latestRunEventAt(db: OpsDatabase, runId: string): string | null {
  const row = db
    .select({ createdAt: runEvents.createdAt })
    .from(runEvents)
    .where(eq(runEvents.runId, runId))
    .orderBy(desc(runEvents.id))
    .limit(1)
    .get() as { createdAt: string } | undefined
  return row?.createdAt ?? null
}
