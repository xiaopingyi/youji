import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  listServerTargets,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { createSettingsMiscService } from '../src/services/settings-misc'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const envBackup = process.env.OPS_AGENT_SSH_CONFIG

const SSH_CONFIG_FIXTURE = [
  '# 测试用 SSH 配置',
  'Host alpha',
  '  HostName 10.0.0.1',
  '  User root',
  '  Port 2201',
  '  IdentityFile ~/.ssh/id_alpha',
  '',
  'Host beta gamma',
  '  HostName beta.example.com',
  '  User deploy',
  '',
  'Host *',
  '  ServerAliveInterval 30',
  '',
  'Host web-?',
  '  HostName ignored.example.com',
  '',
].join('\n')

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-settings-misc-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

function createSshConfig(text: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-ssh-config-'))
  dirs.push(dir)
  const path = join(dir, 'config')
  writeFileSync(path, text, 'utf8')
  process.env.OPS_AGENT_SSH_CONFIG = path
  return path
}

afterEach(() => {
  if (envBackup === undefined) delete process.env.OPS_AGENT_SSH_CONFIG
  else process.env.OPS_AGENT_SSH_CONFIG = envBackup
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('settings misc service', () => {
  it('reads defaults and persists local tools patch', () => {
    const { db } = createDatabase()
    const service = createSettingsMiscService(db)

    const initial = service.local.get()
    expect(initial.mode).toBe('ask')
    expect(initial.roots).toEqual([])

    const root = { path: '/tmp', read: true, write: false, upload: false }
    const updated = service.local.update({ mode: 'readonly', roots: [root] })
    expect(updated).toMatchObject({ enabled: true, mode: 'readonly', roots: [root] })
    expect(service.local.get()).toMatchObject({ mode: 'readonly', roots: [root] })

    const merged = service.local.update({ enabled: false })
    expect(merged).toMatchObject({ enabled: false, mode: 'readonly', roots: [root] })
  })

  it('parses ssh config hosts and ignores wildcards', () => {
    createSshConfig(SSH_CONFIG_FIXTURE)
    const { db } = createDatabase()
    const service = createSettingsMiscService(db)

    const hosts = service.sshConfig.listHosts()
    expect(hosts.map((host) => host.alias)).toEqual(['alpha', 'beta', 'gamma'])

    const alpha = hosts.find((host) => host.alias === 'alpha')
    expect(alpha).toMatchObject({
      hostname: '10.0.0.1',
      user: 'root',
      port: 2201,
    })
    expect(alpha?.identityFile?.endsWith('.ssh/id_alpha')).toBe(true)

    const beta = hosts.find((host) => host.alias === 'beta')
    expect(beta).toMatchObject({ hostname: 'beta.example.com', user: 'deploy', port: 22 })
  })

  it('imports selected aliases as server targets', () => {
    createSshConfig(SSH_CONFIG_FIXTURE)
    const { db } = createDatabase()
    const service = createSettingsMiscService(db)

    const result = service.sshConfig.import(['alpha', 'beta'])
    expect(result).toEqual({ imported: 2, skipped: 0 })

    const targets = listServerTargets(db)
    expect(targets.map((row) => row.alias).sort()).toEqual(['alpha', 'beta'])
    const alpha = targets.find((row) => row.alias === 'alpha')
    expect(alpha).toMatchObject({
      address: '10.0.0.1',
      sshUser: 'root',
      sshPort: 2201,
      configAlias: 'alpha',
    })
  })

  it('skips duplicated and unknown aliases on import', () => {
    createSshConfig(SSH_CONFIG_FIXTURE)
    const { db } = createDatabase()
    const service = createSettingsMiscService(db)

    expect(service.sshConfig.import(['alpha'])).toEqual({ imported: 1, skipped: 0 })
    expect(service.sshConfig.import(['alpha', 'alpha', 'missing'])).toEqual({
      imported: 0,
      skipped: 2,
    })
    expect(listServerTargets(db)).toHaveLength(1)
  })

  it('returns no mcp presets', () => {
    const { db } = createDatabase()
    const service = createSettingsMiscService(db)

    expect(service.mcpPresets.list()).toEqual([])
  })

  it('reports custom tool test as unsupported', () => {
    const { db } = createDatabase()
    const service = createSettingsMiscService(db)

    expect(service.customTools.test('any-id')).toEqual({
      ok: false,
      reason: 'HTTP 测试需要真实网络，当前未接入',
    })
  })
})
