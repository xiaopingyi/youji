import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createServerTarget,
  getPolicyState,
  listCommandPolicyRules,
  listCustomTools,
  listMcpServers,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { createWriteSettingsService } from '../src/services/write-settings'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-write-settings-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('write settings service', () => {
  it('creates and removes a custom tool', () => {
    const { db } = createDatabase()
    const service = createWriteSettingsService(db)

    const tool = service.customTools.create({
      name: 'weather',
      description: '查询天气',
      method: 'get',
      url: 'https://api.example/weather',
      allowedHosts: ['api.example'],
    })
    expect(tool).toMatchObject({ name: 'weather', method: 'GET', enabled: true })
    expect(listCustomTools(db)).toHaveLength(1)

    expect(service.customTools.remove(tool.id)).toBe(true)
    expect(listCustomTools(db)).toHaveLength(0)
    expect(service.customTools.remove(tool.id)).toBe(false)
  })

  it('creates and removes an MCP server', () => {
    const { db } = createDatabase()
    const service = createWriteSettingsService(db)

    const server = service.mcpServers.create({
      name: 'filesystem',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
      allowedTools: ['read_file'],
    })
    expect(server).toMatchObject({ name: 'filesystem', command: 'npx', enabled: true })
    expect(listMcpServers(db)).toHaveLength(1)

    expect(service.mcpServers.remove(server.id)).toBe(true)
    expect(listMcpServers(db)).toHaveLength(0)
  })

  it('creates a connection link for an existing target', () => {
    const { db } = createDatabase()
    const service = createWriteSettingsService(db)

    const target = createServerTarget(db, { alias: 'web-1', name: 'Web 1' })
    const link = service.connections.create({
      name: 'web-link',
      targetId: target.id,
      nodeIds: [],
    })
    expect(link).toMatchObject({ name: 'web-link', targetId: target.id, enabled: true })
    expect(service.connections.remove(link.id)).toBe(true)
  })

  it('creates an interaction profile', () => {
    const { db } = createDatabase()
    const service = createWriteSettingsService(db)

    const profile = service.profiles.create({
      name: 'baota',
      steps: 'send: username',
      timeoutSeconds: 30,
    })
    expect(profile).toMatchObject({ name: 'baota', timeoutSeconds: 30, enabled: true })
    expect(service.profiles.update(profile.id, { enabled: false })).toMatchObject({
      enabled: false,
    })
    expect(service.profiles.remove(profile.id)).toBe(true)
  })

  it('toggles a policy rule and sets enforcement', () => {
    const { db } = createDatabase()
    const service = createWriteSettingsService(db)

    const rule = service.policy.createRule({
      name: 'block rm -rf',
      effect: 'deny',
      matcher: { command_regex: 'rm\\s+-rf' },
      reason: '危险命令',
    })
    expect(rule.enabled).toBe(true)

    const disabled = service.policy.toggleRule(rule.id, false)
    expect(disabled).toMatchObject({ enabled: false })
    const enabled = service.policy.toggleRule(rule.id)
    expect(enabled).toMatchObject({ enabled: true })

    expect(service.policy.toggleRule('missing')).toBeNull()

    const state = service.policy.setEnforcement({
      enforcement: 'observe',
      strict: true,
      enabled: true,
    })
    expect(state).toEqual({ enforcement: 'observe', strict: true, enabled: true })
    expect(getPolicyState(db)).toEqual(state)

    expect(listCommandPolicyRules(db)).toHaveLength(1)
    expect(service.policy.removeRule(rule.id)).toBe(true)
  })

})
