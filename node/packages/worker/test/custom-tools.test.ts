import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatRequest, ChatResponse } from '@ops-agent/core-agent'
import {
  applySchema,
  createCustomTool,
  createRun,
  openDatabase,
  readSchemaFile,
  sessions,
  upsertSecret,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { loadCustomTools } from '../src/custom-tools'
import { buildRunRuntime } from '../src/runtime'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-custom-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

function addSession(db: OpsDatabase): void {
  db.insert(sessions)
    .values({
      id: 's-1',
      title: '自定义工具',
      permissionMode: 'auto',
      planApproval: false,
      goalMode: false,
      goalMaxRounds: 5,
      shareMemory: true,
      pinned: false,
      unread: false,
    })
    .run()
}

afterEach(() => {
  vi.unstubAllGlobals()
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function addTool(db: OpsDatabase, overrides: Record<string, unknown> = {}) {
  return createCustomTool(db, {
    name: 'weather',
    description: '查询天气',
    method: 'GET',
    url: 'https://api.example.com/weather/{city}',
    allowedHosts: ['api.example.com'],
    inputSchema: {
      type: 'object',
      properties: { city: { type: 'string' }, unit: { type: 'string' } },
      required: ['city'],
    },
    readOnly: true,
    approvalMode: 'auto',
    enabled: true,
    ...overrides,
  })
}

describe('custom http tools', () => {
  it('renders URL/query and executes through fetch', async () => {
    const db = createDatabase()
    addTool(db)
    let captured = ''
    const set = loadCustomTools(db, {
      fetchImpl: (async (url: string) => {
        captured = url
        return new Response('晴 25C', { status: 200 })
      }) as typeof fetch,
    })
    expect(set.tools[0]).toMatchObject({
      name: 'custom__weather',
      read_only: true,
      requires_approval: false,
    })
    const result = await set.call('custom__weather', { city: '北京/海淀', unit: 'c' })
    expect(result.isError).toBeUndefined()
    expect(result.content).toBe('晴 25C')
    const parsed = new URL(captured)
    expect(parsed.pathname).toBe('/weather/%E5%8C%97%E4%BA%AC%2F%E6%B5%B7%E6%B7%80')
    expect(parsed.searchParams.get('unit')).toBe('c')
  })

  it('sends POST body, decrypts headers and rejects redirects', async () => {
    const db = createDatabase()
    const tool = addTool(db, {
      method: 'POST',
      url: 'https://api.example.com/weather',
      readOnly: false,
      approvalMode: 'always',
    })
    upsertSecret(db, `secret://custom_tool/${tool.id}/headers`, 'cipher')
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const set = loadCustomTools(db, {
      decrypt: () => JSON.stringify({ Authorization: 'Bearer token' }),
      fetchImpl: (async (url: string, init?: RequestInit) => {
        calls.push({ url, init })
        return new Response('', { status: 302, headers: { location: '/elsewhere' } })
      }) as typeof fetch,
    })
    const result = await set.call('custom__weather', { city: '北京', unit: 'c' })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('不允许重定向')
    const headers = calls[0]?.init?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer token')
    expect(headers['content-type']).toBe('application/json')
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ city: '北京', unit: 'c' })
  })

  it('rejects hosts outside the allow list', async () => {
    const db = createDatabase()
    addTool(db)
    const set = loadCustomTools(db, {
      fetchImpl: (async () => new Response('should not run')) as typeof fetch,
    })
    const result = await set.call('custom__weather', { city: '../../evil' })
    expect(result.isError).toBeUndefined()
    addTool(db, { name: 'evil', url: 'https://evil.example/x', allowedHosts: ['api.example.com'] })
    const denied = await loadCustomTools(db).call('custom__evil', {})
    expect(denied.isError).toBe(true)
    expect(denied.content).toContain('不在允许列表')
  })

  it('injects custom tools into the agent runtime', async () => {
    const db = createDatabase()
    addSession(db)
    addTool(db)
    const run = createRun(db, { sessionId: 's-1', question: '查天气' })
    vi.stubGlobal('fetch', async () => new Response('晴 25C', { status: 200 }))
    const requests: ChatRequest[] = []
    const model = {
      chat: async (request: ChatRequest): Promise<ChatResponse> => {
        requests.push(request)
        if (requests.length === 1) {
          return {
            content: null,
            toolCalls: [{ id: 'c1', name: 'custom__weather', arguments: { city: '北京' } }],
            usage: { inputTokens: 1, outputTokens: 1 },
          }
        }
        return { content: '完成', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } }
      },
    }
    const runtime = buildRunRuntime({
      db,
      model,
      exec: async () => ({ stdout: '', stderr: '', code: 0 }),
      permissionMode: 'auto',
    })
    const result = (await runtime.execute(run.id)) as { status: string }
    expect(result.status).toBe('succeeded')
    expect(requests[0]?.tools?.map((tool) => tool.name)).toContain('custom__weather')
    const toolMessage = requests[1]?.messages.find((message) => message.role === 'tool')
    expect(toolMessage?.content).toContain('晴 25C')
  })
})
