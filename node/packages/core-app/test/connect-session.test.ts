import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createAccessNode,
  createConnectionLink,
  createServerTarget,
  openDatabase,
  otpCredentials,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { buildConnectSpec } from '../src/services/connect-session'
import { createRpcBatchHServices } from '../src/services/rpc-batch-h'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-connect-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const db: OpsDatabase = handle.db
  const dataDir = join(dir, 'data')
  const deps = {
    decrypt: (value: string) => (value === 'otp-cipher' ? 'JBSWY3DPEHPK3PXP' : 'password'),
    dataDir,
  }
  return { db, deps, dataDir }
}

function tmpFile(dir: string, name: string): string {
  return join(dir, name)
}

describe('buildConnectSpec', () => {
  it('builds a system ssh script for key authentication', () => {
    const { db, deps, dataDir } = setup()
    const target = createServerTarget(db, {
      alias: 'web-1',
      name: 'web-1',
      address: '10.0.0.11',
      sshUser: 'ops',
      sshPort: 2222,
      identityFile: tmpFile(dataDir, 'id_ed25519'),
      authMethod: 'key',
    })

    const spec = buildConnectSpec(db, deps, { targetId: target.id, launch: false })

    expect(spec).toMatchObject({
      mode: 'system_ssh',
      agent_managed: false,
      launched: false,
      target_alias: 'web-1',
    })
    expect(spec.inner_command).toContain('-i')
    expect(spec.inner_command).toContain("'-p' '2222'")
    expect(spec.inner_command).toContain('ops@10.0.0.11')
    expect(spec.capabilities.sftp).toBe(true)
    expect(spec.script.startsWith('#!/bin/zsh')).toBe(true)
    const scriptPath = /bash '([^']+)'/.exec(spec.command)?.[1]
    expect(scriptPath).toBeTruthy()
    expect(statSync(scriptPath as string).mode & 0o777).toBe(0o700)
  })

  it('uses ssh -J for jump chains and disables sftp', () => {
    const { db, deps } = setup()
    const jump = createServerTarget(db, {
      alias: 'bastion',
      name: 'bastion',
      address: '10.0.0.1',
      sshUser: 'ops',
      sshPort: 2200,
      authMethod: 'agent',
    })
    const target = createServerTarget(db, {
      alias: 'web-2',
      name: 'web-2',
      address: '10.0.0.12',
      sshUser: 'ops',
      authMethod: 'agent',
      jumpTargetId: jump.id,
    })

    const spec = buildConnectSpec(db, deps, { targetId: target.id, launch: false })

    expect(spec.mode).toBe('system_ssh')
    expect(spec.inner_command).toContain("'-J' 'ops@10.0.0.1:2200'")
    expect(spec.capabilities.sftp).toBe(false)
  })

  it('builds a tssh config with encrypted credentials and OTP expect rules', () => {
    const { db, deps, dataDir } = setup()
    db.insert(otpCredentials)
      .values({
        id: 'otp-1',
        name: 'OTP',
        secretCiphertext: 'otp-cipher',
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        enabled: true,
      })
      .run()
    const target = createServerTarget(db, {
      alias: 'legacy',
      name: 'legacy',
      address: '10.0.0.20',
      sshUser: 'root',
      authMethod: 'password',
      passwordCiphertext: 'cipher',
      compatMode: 'tssh',
      otpMode: 'totp',
      otpCredentialId: 'otp-1',
      compatMenuPattern: 'OTP',
      compatMenuChoice: '2',
    })

    const spec = buildConnectSpec(
      db,
      { ...deps, tsshPath: '/bin/echo' },
      { targetId: target.id, launch: false },
    )

    expect(spec.mode).toBe('agent_hosted')
    expect(spec.agent_managed).toBe(true)
    expect(spec.inner_command.startsWith("'/bin/echo' '-F'")).toBe(true)

    const directory = join(dataDir, 'connections')
    const configName = readdirSync(directory).find((name) => name.startsWith('ssh-'))
    expect(configName).toBeTruthy()
    const config = readFileSync(join(directory, configName as string), 'utf8')
    expect(config).toContain('Host ops-target-')
    expect(config).toContain('#!! encPassword ')
    expect(config).toContain('#!! ExpectPattern1 OTP')
    expect(config).toContain('#!! ExpectSendText1 2\\|\\|\\|\\|\\r\\|')
    expect(statSync(join(directory, configName as string)).mode & 0o777).toBe(0o600)
  })

  it('fails clearly when tssh is required but missing', () => {
    const { db, deps } = setup()
    const target = createServerTarget(db, {
      alias: 'legacy',
      name: 'legacy',
      address: '10.0.0.20',
      sshUser: 'root',
      authMethod: 'password',
      passwordCiphertext: 'cipher',
      compatMode: 'tssh',
    })
    expect(() =>
      buildConnectSpec(db, { ...deps, tsshPath: null }, { targetId: target.id, launch: false }),
    ).toThrow(/未找到 tssh/)
  })

  it('builds a jump-node chain from a connection link', () => {
    const { db, deps } = setup()
    const target = createServerTarget(db, {
      alias: 'web-3',
      name: 'web-3',
      address: '10.0.0.13',
      sshUser: 'ops',
      authMethod: 'agent',
    })
    const node = createAccessNode(db, {
      name: '跳板一',
      kind: 'jump',
      address: '10.0.0.2',
      sshUser: 'ops',
      sshPort: 2200,
      authMethod: 'agent',
      enabled: true,
    })
    const link = createConnectionLink(db, {
      name: '链路',
      targetId: target.id,
      nodeIds: [node.id],
      enabled: true,
    })

    const spec = buildConnectSpec(db, deps, {
      targetId: target.id,
      linkId: link.id,
      launch: false,
    })
    expect(spec.mode).toBe('system_ssh')
    expect(spec.inner_command).toContain("'-J' 'ops@10.0.0.2:2200'")
    expect(spec.capabilities.sftp).toBe(false)
    expect(spec.capabilities.default_terminal).toBe(true)
  })

  it('builds a bastion link with MFA, resource, account and password expect stages', () => {
    const { db, deps, dataDir } = setup()
    db.insert(otpCredentials)
      .values({
        id: 'otp-b',
        name: '堡垒机 OTP',
        secretCiphertext: 'otp-cipher',
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        enabled: true,
      })
      .run()
    const target = createServerTarget(db, {
      alias: 'web-5',
      name: 'web-5',
      address: '10.0.0.15',
      sshUser: 'deploy',
      authMethod: 'password',
      passwordCiphertext: 'target-cipher',
    })
    const bastion = createAccessNode(db, {
      name: '堡垒机',
      kind: 'bastion',
      address: '10.0.0.3',
      sshUser: 'ops',
      sshPort: 22,
      authMethod: 'password',
      passwordCiphertext: 'bastion-cipher',
      otpCredentialId: 'otp-b',
      flow: { mfa_pattern: 'OTP', mfa_choice: '2' },
      enabled: true,
    })
    const link = createConnectionLink(db, {
      name: '堡垒机链路',
      targetId: target.id,
      nodeIds: [bastion.id],
      resourcePattern: '选择资源',
      resourceValue: 'web-5',
      accountPrompt: 'User:',
      passwordPrompt: 'Password:',
      enabled: true,
    })

    const spec = buildConnectSpec(
      db,
      { ...deps, tsshPath: '/bin/echo' },
      { targetId: target.id, linkId: link.id, launch: false },
    )

    expect(spec.mode).toBe('agent_hosted')
    expect(spec.inner_command.startsWith("'/bin/echo' '-F'")).toBe(true)
    const directory = join(dataDir, 'connections')
    const configName = readdirSync(directory).find((name) => name.startsWith('ssh-'))
    const config = readFileSync(join(directory, configName as string), 'utf8')
    expect(config).toContain('HostName 10.0.0.3')
    expect(config).toContain('#!! ExpectCount 4')
    expect(config).toContain('#!! ExpectPattern1 OTP')
    expect(config).toContain('#!! ExpectPattern2 选择资源')
    expect(config).toContain('#!! ExpectPattern3 User:')
    expect(config).toContain('#!! ExpectPattern4 Password:')
    expect(config).toContain('#!! ExpectSendText2')
  })
})

describe('settings.servers.connect RPC', () => {
  it('returns a spec without writing when launch is false', async () => {
    const { db, deps } = setup()
    const target = createServerTarget(db, {
      alias: 'web-4',
      name: 'web-4',
      address: '10.0.0.14',
      sshUser: 'ops',
      authMethod: 'agent',
    })
    const services = createRpcBatchHServices(db, {
      encrypt: (value) => value,
      decrypt: deps.decrypt,
    })
    const spec = (await services['settings.servers']!.connect!({
      target_id: target.id,
      launch: false,
    })) as any
    expect(spec.launched).toBe(false)
    expect(spec.mode).toBe('system_ssh')
    expect(spec.script).toContain("exec 'ssh'")
  })
})
