import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createRun,
  listRunEvents,
  openDatabase,
  readSchemaFile,
  sessions,
  usageRecords,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { createUsageReporter } from '../src/usage-reporter'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup(): { db: OpsDatabase; runId: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-usage-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const db = handle.db
  db.insert(sessions)
    .values({
      id: 's-1',
      title: 's-1',
      permissionMode: 'auto',
      planApproval: false,
      goalMode: false,
      goalMaxRounds: 5,
      shareMemory: true,
      pinned: false,
      unread: false,
    })
    .run()
  const run = createRun(db, { sessionId: 's-1', question: '检查' })
  return { db, runId: run.id }
}

describe('usage reporter', () => {
  it('每轮写入 usage 与 context_usage，累计 run_tokens', () => {
    const { db, runId } = setup()
    const report = createUsageReporter({
      db,
      runId,
      sessionId: 's-1',
      model: 'm-1',
      contextBudgetTokens: 1000,
    })
    report({ inputTokens: 100, outputTokens: 50 }, 120)
    report({ inputTokens: 200, outputTokens: 10 }, 80)

    expect(db.select().from(usageRecords).all()).toHaveLength(2)
    const usage = listRunEvents(db, runId).filter((event) => event.kind === 'context_usage')
    expect(usage).toHaveLength(2)
    expect(usage[0]?.payload).toMatchObject({
      prompt_tokens: 100,
      budget_tokens: 1000,
      percent: 10,
      run_tokens: 150,
    })
    expect(usage[1]?.payload).toMatchObject({
      prompt_tokens: 200,
      percent: 20,
      run_tokens: 360,
    })
  })

  it('恢复运行时从已有 usage 继续累计', () => {
    const { db, runId } = setup()
    db.insert(usageRecords)
      .values({
        runId,
        sessionId: 's-1',
        model: 'm-1',
        promptTokens: 300,
        completionTokens: 100,
        totalTokens: 400,
        usageSource: 'provider',
        latencyMs: 0,
        costUsd: 0,
      })
      .run()
    const report = createUsageReporter({
      db,
      runId,
      sessionId: 's-1',
      model: 'm-1',
      contextBudgetTokens: 1000,
    })
    report({ inputTokens: 100, outputTokens: 0 }, 10)
    const usage = listRunEvents(db, runId).filter((event) => event.kind === 'context_usage')
    expect(usage.at(-1)?.payload).toMatchObject({ run_tokens: 500 })
  })

  it('恢复运行时活动时长从累计值继续，不从零重新计时', () => {
    const { db, runId } = setup()
    const report = createUsageReporter({
      db,
      runId,
      sessionId: 's-1',
      model: 'm-1',
      contextBudgetTokens: 1000,
      baselineActiveSeconds: 120,
    })
    report({ inputTokens: 10, outputTokens: 5 }, 10)
    const usage = listRunEvents(db, runId).filter((event) => event.kind === 'context_usage')
    expect(Number(usage.at(-1)?.payload.run_active_seconds)).toBeGreaterThanOrEqual(120)
  })
})
