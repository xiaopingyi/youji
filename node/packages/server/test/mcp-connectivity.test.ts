import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createMcpServer,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { createMcpConnectivityService } from '@ops-agent/core-app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-mcp-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

const mockServer = `
const readline = require('node:readline')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message.id === undefined) return
  let result
  if (message.method === 'initialize') {
    result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } }
  } else if (message.method === 'tools/list') {
    result = { tools: [{ name: 'echo', description: '回显', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] }
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n')
})
`

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('mcp connectivity', () => {
  it('discovers tools over a stdio server', async () => {
    const db = createDatabase()
    const dir = mkdtempSync(join(tmpdir(), 'ops-agent-mcp-script-'))
    dirs.push(dir)
    const script = join(dir, 'mock-mcp.cjs')
    writeFileSync(script, mockServer)
    const server = createMcpServer(db, {
      name: 'mock',
      command: process.execPath,
      args: [script],
      timeoutSeconds: 10,
    })
    const service = createMcpConnectivityService(db, {
      encrypt: (value) => value,
      decrypt: (value) => value,
    })
    const tools = (await service['settings.mcp-servers'].discover({
      server_id: server.id,
    })) as Array<{ name: string; read_only: boolean }>
    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({ name: 'mcp__mock__echo', read_only: true })
  })

  it('lists presets and installs one without required fields', () => {
    const db = createDatabase()
    const service = createMcpConnectivityService(db, {
      encrypt: (value) => value,
      decrypt: (value) => value,
    })
    const presets = service['settings.mcp-presets'].list() as Array<{
      id: string
      installed_server_ids: string[]
    }>
    expect(presets.length).toBeGreaterThan(10)
    expect(presets.every((preset) => Array.isArray(preset.installed_server_ids))).toBe(true)
    const installed = service['settings.mcp-presets'].install({ preset_id: 'azure' }) as {
      id: string
      presetId: string
    }
    expect(installed.presetId).toBe('azure')
    const after = service['settings.mcp-presets'].list() as Array<{
      id: string
      installed_server_ids: string[]
    }>
    expect(after.find((preset) => preset.id === 'azure')?.installed_server_ids).toContain(
      installed.id,
    )
    expect(() => service['settings.mcp-presets'].install({ preset_id: 'nope' })).toThrowError(
      /未知的 MCP 预设/,
    )
  })
})
