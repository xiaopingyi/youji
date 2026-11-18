/**
 * 大会话播种（Node 版）：直接写隔离库，避免用真实模型跑几百轮。
 * 由 e2e/lib/seed.mjs 通过 tsx 调用；输出最后一行 JSON 给调用方。
 */
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { parseArgs } from 'node:util'

import {
  applySchema,
  countTables,
  createPage,
  createRun,
  createSession,
  finishRun,
  messages as messagesTable,
  openDatabase,
  readSchemaFile,
  runEvents,
  updateRunStatus,
} from '../../node/packages/core-db/src/index.ts'

const THINKING_BLOCK = 10
const TOOL_BLOCK = 10
const EVENT_BATCH = 800

const { values } = parseArgs({
  options: {
    'data-dir': { type: 'string' },
    title: { type: 'string' },
    messages: { type: 'string', default: '0' },
    events: { type: 'string', default: '0' },
    'workspace-id': { type: 'string' },
    'wiki-title': { type: 'string' },
    'wiki-content': { type: 'string', default: '' },
  },
})

const dataDir = String(values['data-dir'] || '')
const title = String(values.title || '')
if (!dataDir || !title) {
  console.error('用法：seed-db.ts --data-dir DIR --title T [--messages N] [--events N]')
  process.exit(2)
}

const dbPath = path.join(dataDir, 'ops-agent.db')
const { sqlite, db } = openDatabase(dbPath)
const schemaPath = path.resolve(import.meta.dirname, '..', '..', 'contracts', 'schema.sql')
if (countTables(sqlite) === 0) applySchema(sqlite, readSchemaFile(schemaPath))

const workspaceId = values['workspace-id'] ? String(values['workspace-id']) : null
const session = createSession(db, {
  title,
  permissionMode: 'full',
  workspaceId,
})

let messageCount = 0
const requestedMessages = Number(values.messages || 0)
if (requestedMessages > 0) {
  const turns = Math.max(1, Math.floor(requestedMessages / 2))
  for (let index = 0; index < turns; index += 1) {
    const run = createRun(db, {
      sessionId: session.id,
      question: `E2E-D3-MSG-${index * 2} 压测消息正文，用于验证长会话的虚拟化与切换耗时。`,
    })
    db.insert(messagesTable)
      .values({
        sessionId: session.id,
        role: 'assistant',
        content: `E2E-D3-MSG-${index * 2 + 1} 压测回答正文，用于验证长会话的虚拟化与切换耗时。`,
        attachmentIds: [],
      })
      .run()
    finishRun(db, run.id, { status: 'succeeded', answer: 'E2E-D3 播种回答' })
  }
  messageCount = turns * 2
}

let runId: string | null = null
let eventCount = 0
const requestedEvents = Number(values.events || 0)
if (requestedEvents > 0) {
  const run = createRun(db, {
    sessionId: session.id,
    question: 'E2E-D4 大会话事件压测',
  })
  // 先置为终态，避免常驻 Worker 抢占这条播种运行后写入 run_events.seq 冲突。
  updateRunStatus(db, run.id, 'succeeded')
  runId = run.id
  const thinkingText = `思考快照：${'排查思路与命令输出分析 '.repeat(80)}`
  const existingSeq = (
    sqlite
      .prepare('SELECT coalesce(max(seq), 0) AS n FROM run_events WHERE run_id = ?')
      .get(run.id) as { n: number }
  ).n
  db.transaction((tx) => {
    let seq = Number(existingSeq)
    let pending: Array<{ runId: string; seq: number; kind: string; payload: Record<string, unknown> }> = []
    const flush = () => {
      if (pending.length === 0) return
      tx.insert(runEvents).values(pending).run()
      pending = []
    }
    while (eventCount < requestedEvents) {
      for (let index = 0; index < THINKING_BLOCK && eventCount < requestedEvents; index += 1) {
        seq += 1
        eventCount += 1
        pending.push({
          runId: run.id,
          seq,
          kind: 'assistant_thinking',
          payload: { content: thinkingText },
        })
      }
      for (let index = 0; index < TOOL_BLOCK && eventCount < requestedEvents; index += 1) {
        seq += 1
        eventCount += 1
        pending.push({
          runId: run.id,
          seq,
          kind: 'tool_result',
          payload: {
            id: `call_${randomUUID()}_${seq}`,
            name: 'run_shell',
            content: `E2E-D4-TOOL-${seq} 输出片段`,
          },
        })
      }
      if (pending.length >= EVENT_BATCH) flush()
    }
    flush()
  })
  finishRun(db, run.id, { status: 'succeeded', answer: 'E2E-D4 播种完成' })
}

let wikiPageId: string | null = null
if (values['wiki-title']) {
  if (!workspaceId) {
    console.error('--wiki-title 需要同时提供 --workspace-id')
    process.exit(2)
  }
  const page = createPage(db, {
    workspaceId,
    scopeType: 'project',
    scopeId: workspaceId,
    category: 'manual',
    title: String(values['wiki-title']),
    content: String(values['wiki-content'] || ''),
  })
  wikiPageId = page.id
}

sqlite.close()
console.log(
  JSON.stringify({
    session_id: session.id,
    run_id: runId,
    messages: messageCount,
    events: eventCount,
    wiki_page_id: wikiPageId,
  }),
)
