import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  approvals,
  createApproval,
  createRun,
  openDatabase,
  readSchemaFile,
  sessions,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import {
  COMMAND_PLAN_TOOL,
  acknowledgePlan,
  matchPlannedCommand,
  parsePlannedCommands,
} from '../src/command-plan'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-plan-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const db: OpsDatabase = handle.db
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
  const run = createRun(db, { sessionId: 's-1', question: '部署' })
  return { db, run }
}

function seedPlan(
  db: OpsDatabase,
  runId: string,
  commands: unknown[],
  status = 'approved',
): void {
  const approval = createApproval(db, {
    runId,
    sessionId: 's-1',
    callId: `call-plan-${Math.random().toString(36).slice(2)}`,
    toolName: COMMAND_PLAN_TOOL,
    arguments: { commands },
    summary: '执行计划',
  })
  db.update(approvals).set({ status }).where(eq(approvals.id, approval.id)).run()
}

describe('command plan', () => {
  it('parses and filters planned commands', () => {
    const parsed = parsePlannedCommands({
      commands: [
        { tool: 'workspace_shell', command: 'ls -la', purpose: '查看目录' },
        { tool: 'workspace_shell', command: '', purpose: '空命令丢弃' },
        { tool: 'remote_file_write', path: '/tmp/a.yml', purpose: '写配置' },
        { tool: 'unknown_tool', command: 'x', purpose: '未知工具丢弃' },
      ],
    })
    expect(parsed.map((item) => item.tool)).toEqual(['workspace_shell', 'remote_file_write'])
    expect(acknowledgePlan({ commands: [{ tool: 'workspace_shell', command: 'pwd' }] })).toContain(
      '执行计划已通过',
    )
    expect(() => acknowledgePlan({ commands: [] })).toThrow('至少包含一条')
  })

  it('allows exactly matched shell command and write path only after approval', () => {
    const { db, run } = setup()
    seedPlan(db, run.id, [
      { tool: 'workspace_shell', command: 'docker compose up -d', purpose: '启动服务' },
      { tool: 'remote_file_write', path: '/tmp/a.yml', purpose: '写 compose' },
    ])
    expect(
      matchPlannedCommand(db, run.id, 'workspace_shell', { command: 'docker compose up -d' })
        ?.purpose,
    ).toBe('启动服务')
    expect(
      matchPlannedCommand(db, run.id, 'remote_file_write', { path: '/tmp/a.yml' })?.purpose,
    ).toBe('写 compose')
    expect(
      matchPlannedCommand(db, run.id, 'workspace_shell', { command: 'docker compose down' }),
    ).toBeNull()
    expect(
      matchPlannedCommand(db, run.id, 'remote_file_write', { path: '/tmp/b.yml' }),
    ).toBeNull()
  })

  it('does not match pending plans, other runs, other hosts or dangerous commands', () => {
    const { db, run } = setup()
    seedPlan(db, run.id, [{ tool: 'workspace_shell', command: 'ls -la', purpose: '列目录' }], 'pending')
    expect(matchPlannedCommand(db, run.id, 'workspace_shell', { command: 'ls -la' })).toBeNull()

    seedPlan(db, run.id, [
      { tool: 'run_shell', host: 'web-1', command: 'uptime', purpose: '查看负载' },
      { tool: 'workspace_shell', command: 'rm -rf /', purpose: '危险' },
    ])
    expect(
      matchPlannedCommand(db, run.id, 'run_shell', { host: 'web-1', command: 'uptime' })?.purpose,
    ).toBe('查看负载')
    expect(
      matchPlannedCommand(db, run.id, 'run_shell', { host: 'web-2', command: 'uptime' }),
    ).toBeNull()
    expect(matchPlannedCommand(db, run.id, 'workspace_shell', { command: 'rm -rf /' })).toBeNull()
    expect(matchPlannedCommand(db, null, 'workspace_shell', { command: 'ls -la' })).toBeNull()
  })
})
