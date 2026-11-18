import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { ChatRequest, ChatResponse, ModelClient } from '@ops-agent/core-agent'
import {
  applySchema,
  createAgent,
  createLibraryItem,
  createRun,
  createSession,
  getRun,
  listRunEvents,
  openDatabase,
  publishAgent,
  publishLibraryItem,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { buildRunRuntime } from '../src/runtime'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-skill-policy-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scriptedModel(commands: string[]): { model: ModelClient; calls: ChatRequest[] } {
  const calls: ChatRequest[] = []
  const model: ModelClient = {
    async chat(request) {
      calls.push(request)
      const command = commands.shift()
      if (command === undefined) {
        return { content: '完成', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } }
      }
      return {
        content: null,
        toolCalls: [
          { id: `call-${calls.length}`, name: 'run_command', arguments: { host: 'srv', command } },
        ],
        usage: { inputTokens: 1, outputTokens: 1 },
      }
    },
  }
  return { model, calls }
}

function setupAgent(db: OpsDatabase) {
  const skill = createLibraryItem(db, {
    kind: 'skill',
    name: 'ZSpace 技能',
    draftContent: '技能正文',
    permissions: {
      commandPolicies: [
        {
          executable: 'zspace-cli',
          optionsWithValues: ['--profile'],
          denyFlags: ['--yes'],
          readOnlyCommands: [['catalog'], ['system', 'info']],
        },
      ],
    },
  })
  publishLibraryItem(db, skill.id, '技能正文')
  const agent = createAgent(db, {
    name: 'ZSpace 专家',
    draftConfig: { skill_item_ids: [skill.id], tools: ['run_command'] },
  })
  return publishAgent(db, agent.id)
}

function fakeRemoteTools() {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  return {
    calls,
    tools: {
      tools: [
        {
          name: 'run_command',
          description: '只读命令',
          parameters: { type: 'object', properties: {} },
          read_only: true,
          destructive: false,
          requires_approval: false,
          executor: 'server' as const,
        },
      ],
      call: async (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args })
        return { content: 'ok', isError: false }
      },
    },
  }
}

describe('skill command policies in run_command', () => {
  it('Skill 声明的只读子命令可直接执行', async () => {
    const db = createDatabase()
    const version = setupAgent(db)
    const session = createSession(db, { title: '技能会话' })
    const run = createRun(db, {
      sessionId: session.id,
      question: '查看 catalog',
      agentVersionId: version?.id as string,
    })
    const { model } = scriptedModel(['zspace-cli --profile prod catalog'])
    const fake = fakeRemoteTools()
    const runtime = buildRunRuntime({
      db,
      model,
      permissionMode: 'auto',
      remoteTools: fake.tools,
    })
    await runtime.execute(run.id)
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]?.args.command).toBe('zspace-cli --profile prod catalog')
    expect(getRun(db, run.id)?.status).toBe('succeeded')
  })

  it('未声明子命令或带拒绝 flag 时拒绝执行', async () => {
    const db = createDatabase()
    const version = setupAgent(db)
    const session = createSession(db, { title: '技能会话' })
    const run = createRun(db, {
      sessionId: session.id,
      question: '删除文件',
      agentVersionId: version?.id as string,
    })
    const { model } = scriptedModel(['zspace-cli catalog --yes'])
    const fake = fakeRemoteTools()
    const runtime = buildRunRuntime({
      db,
      model,
      permissionMode: 'auto',
      remoteTools: fake.tools,
    })
    await runtime.execute(run.id)
    expect(fake.calls).toEqual([])
    const events = listRunEvents(db, run.id)
    expect(
      events.some(
        (event) =>
          event.kind === 'tool_result' &&
          String((event.payload as Record<string, unknown>).content ?? '').includes(
            '只允许只读白名单',
          ),
      ),
    ).toBe(true)
  })
})
