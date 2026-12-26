import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createMcpServer,
  openDatabase,
  readSchemaFile,
  updateMcpServer,
  upsertSecret,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { closeMcpPool, loadMcpTools, type McpToolSet } from '../src/mcp-runtime'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const toolSets: McpToolSet[] = []

const FAKE_SERVER = `
const readline = require('node:readline')
const rl = readline.createInterface({ input: process.stdin })
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
rl.on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize') {
    reply(message.id, { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake' } })
  } else if (message.method === 'tools/list') {
    reply(message.id, {
      tools: [
        { name: 'peek', description: 'read', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
        { name: 'poke', description: 'write', inputSchema: { type: 'object' } },
      ],
    })
  } else if (message.method === 'tools/call') {
    const env = { token: process.env.FAKE_TOKEN ?? null, leak: process.env.OPS_AGENT_TEST_LEAK ?? null }
    reply(message.id, { content: [{ type: 'text', text: JSON.stringify(env) }] })
  }
})
`

function setup(): { db: OpsDatabase; script: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-mcp-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const script = join(dir, 'fake-mcp.cjs')
  writeFileSync(script, FAKE_SERVER)
  return { db: handle.db, script }
}

async function load(db: OpsDatabase): Promise<McpToolSet> {
  const set = await loadMcpTools(db, { decrypt: (value) => value })
  toolSets.push(set)
  return set
}

afterEach(() => {
  for (const set of toolSets.splice(0)) set.close()
  closeMcpPool()
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  delete process.env.OPS_AGENT_TEST_LEAK
})

describe('loadMcpTools', () => {
  it('工具定义摘要覆盖 Server 进程配置，command/args 变化后审批应失效', async () => {
    const { db, script } = setup()
    const server = createMcpServer(db, {
      name: 'fake',
      command: process.execPath,
      args: [script],
    })
    const before = (await load(db)).tools.find((tool) => tool.name === 'mcp__fake__peek')!
    expect(before.config_digest).toMatch(/^[0-9a-f]{64}$/)

    updateMcpServer(db, server.id, { args: [script, '--changed'] })
    const after = (await load(db)).tools.find((tool) => tool.name === 'mcp__fake__peek')!
    expect(after.name).toBe(before.name)
    expect(after.config_digest).not.toBe(before.config_digest)
  })

  it('环境变量变化同样改变工具定义摘要', async () => {
    const { db, script } = setup()
    const server = createMcpServer(db, {
      name: 'fake',
      command: process.execPath,
      args: [script],
    })
    upsertSecret(db, `secret://mcp/${server.id}/env`, JSON.stringify({ FAKE_TOKEN: 'test' }))
    const before = (await load(db)).tools.find((tool) => tool.name === 'mcp__fake__peek')!

    upsertSecret(db, `secret://mcp/${server.id}/env`, JSON.stringify({ FAKE_TOKEN: 'prod' }))
    const after = (await load(db)).tools.find((tool) => tool.name === 'mcp__fake__peek')!
    expect(after.name).toBe(before.name)
    expect(after.config_digest).not.toBe(before.config_digest)
  })

  it('默认不采信 Server 自报的只读注解', async () => {
    const { db, script } = setup()
    createMcpServer(db, { name: 'fake', command: process.execPath, args: [script] })
    const { tools } = await load(db)
    const peek = tools.find((tool) => tool.name === 'mcp__fake__peek')!
    expect(peek).toMatchObject({ read_only: false, requires_approval: true, source: 'mcp' })
  })

  it('显式信任后只读注解生效，approval_mode=always 时仍每次审批', async () => {
    const { db, script } = setup()
    createMcpServer(db, {
      name: 'trusted',
      command: process.execPath,
      args: [script],
      trustReadonlyAnnotations: true,
    })
    createMcpServer(db, {
      name: 'strict',
      command: process.execPath,
      args: [script],
      trustReadonlyAnnotations: true,
      approvalMode: 'always',
    })
    const { tools } = await load(db)
    expect(tools.find((tool) => tool.name === 'mcp__trusted__peek')).toMatchObject({
      read_only: true,
      requires_approval: false,
    })
    expect(tools.find((tool) => tool.name === 'mcp__trusted__poke')).toMatchObject({
      read_only: false,
      requires_approval: true,
    })
    expect(tools.find((tool) => tool.name === 'mcp__strict__peek')).toMatchObject({
      read_only: false,
      requires_approval: true,
      always_ask: true,
    })
  })

  it('子进程拿到配置的环境变量，但不继承本进程的其他变量', async () => {
    process.env.OPS_AGENT_TEST_LEAK = 'should-not-leak'
    const { db, script } = setup()
    const server = createMcpServer(db, {
      name: 'envcheck',
      command: process.execPath,
      args: [script],
    })
    upsertSecret(db, `secret://mcp/${server.id}/env`, JSON.stringify({ FAKE_TOKEN: 'configured' }))
    const set = await load(db)
    const result = await set.call('mcp__envcheck__peek', {})
    expect(JSON.parse(result.content)).toEqual({ token: 'configured', leak: null })
  })
})
