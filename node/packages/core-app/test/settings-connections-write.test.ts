import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  getAccessNode,
  getConnectionLink,
  getInteractionProfile,
  getServerTarget,
  listAccessNodes,
  listConnectionLinks,
  listGroupNames,
  listInteractionProfiles,
  listServerTargets,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import {
  createSettingsConnectionsWriteService,
  type SettingsCipher,
} from '../src/services/settings-connections-write'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

/** 假加密器：可断言密文来源，且保证与明文不同。 */
function fakeCipher(): SettingsCipher & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    encrypt(text: string) {
      calls.push(text)
      return `enc:${text}`
    },
  }
}

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-settings-connections-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

/** 断言抛出错误的 statusCode。 */
function expectStatus(fn: () => unknown, status: number): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught, '期望抛出错误但未抛出').toBeInstanceOf(Error)
  expect((caught as { statusCode?: number }).statusCode).toBe(status)
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('settings connections write service / servers', () => {
  it('创建服务器时加密密码且不回显密文', () => {
    const db = createDatabase()
    const cipher = fakeCipher()
    const service = createSettingsConnectionsWriteService(db, cipher)

    const created = service.servers.create({
      alias: 'web-1',
      name: 'Web 1',
      address: '10.0.0.1',
      sshUser: 'root',
      password: 'p@ssw0rd',
    })

    expect(created).toMatchObject({ alias: 'web-1', name: 'Web 1', hasPassword: true })
    expect(created).not.toHaveProperty('passwordCiphertext')
    expect(JSON.stringify(created)).not.toContain('p@ssw0rd')
    expect(JSON.stringify(created)).not.toContain('enc:p@ssw0rd')

    expect(cipher.calls).toEqual(['p@ssw0rd'])
    expect(getServerTarget(db, created.id)?.passwordCiphertext).toBe('enc:p@ssw0rd')
    expect(listServerTargets(db)).toHaveLength(1)
  })

  it('更新服务器时重加密密码，未传密码则保留原密文', () => {
    const db = createDatabase()
    const cipher = fakeCipher()
    const service = createSettingsConnectionsWriteService(db, cipher)

    const created = service.servers.create({ alias: 'db-1', name: 'DB 1', password: 'old' })
    const renamed = service.servers.update(created.id, { name: 'DB 主库' })
    expect(renamed.name).toBe('DB 主库')
    expect(getServerTarget(db, created.id)?.passwordCiphertext).toBe('enc:old')

    const rotated = service.servers.update(created.id, { password: 'new' })
    expect(rotated.hasPassword).toBe(true)
    expect(rotated).not.toHaveProperty('passwordCiphertext')
    expect(getServerTarget(db, created.id)?.passwordCiphertext).toBe('enc:new')

    expect(service.servers.remove(created.id)).toEqual({ id: created.id, deleted: true })
    expect(listServerTargets(db)).toHaveLength(0)
  })

  it('缺少 cipher 时拒绝写入密码', () => {
    const db = createDatabase()
    const service = createSettingsConnectionsWriteService(db)

    expectStatus(() => service.servers.create({ alias: 'x', name: 'X', password: 'secret' }), 422)
    expect(listServerTargets(db)).toHaveLength(0)

    // 不涉及密码时无 cipher 也能写。
    const plain = service.servers.create({ alias: 'y', name: 'Y' })
    expect(plain.hasPassword).toBe(false)
  })
})

describe('settings connections write service / access nodes', () => {
  it('创建接入节点时加密密码', () => {
    const db = createDatabase()
    const cipher = fakeCipher()
    const service = createSettingsConnectionsWriteService(db, cipher)

    const created = service.accessNodes.create({
      name: 'jump-1',
      kind: 'jump',
      address: '10.0.0.2',
      password: 'jump-secret',
    })
    expect(created).toMatchObject({ name: 'jump-1', kind: 'jump', hasPassword: true })
    expect(created).not.toHaveProperty('passwordCiphertext')
    expect(getAccessNode(db, created.id)?.passwordCiphertext).toBe('enc:jump-secret')

    const updated = service.accessNodes.update(created.id, { enabled: false })
    expect(updated.enabled).toBe(false)
    expect(service.accessNodes.remove(created.id)).toEqual({ id: created.id, deleted: true })
    expect(listAccessNodes(db)).toHaveLength(0)
  })
})

describe('settings connections write service / links and profiles', () => {
  it('为已存在服务器创建连接', () => {
    const db = createDatabase()
    const service = createSettingsConnectionsWriteService(db, fakeCipher())

    const server = service.servers.create({ alias: 'web-2', name: 'Web 2' })
    const link = service.links.create({
      name: 'web-link',
      targetId: server.id,
      nodeIds: [],
      isDefault: true,
    })
    expect(link).toMatchObject({ name: 'web-link', targetId: server.id, isDefault: true })
    expect(listConnectionLinks(db)).toHaveLength(1)

    const updated = service.links.update(link.id, { description: '主入口' })
    expect(updated.description).toBe('主入口')
    expect(getConnectionLink(db, link.id)?.description).toBe('主入口')

    expect(service.links.remove(link.id)).toEqual({ id: link.id, deleted: true })
    expect(listConnectionLinks(db)).toHaveLength(0)
  })

  it('创建与更新交互配置', () => {
    const db = createDatabase()
    const service = createSettingsConnectionsWriteService(db, fakeCipher())

    const profile = service.profiles.create({
      name: 'baota',
      steps: 'send: username',
      timeoutSeconds: 30,
    })
    expect(profile).toMatchObject({ name: 'baota', timeoutSeconds: 30, enabled: true })

    const updated = service.profiles.update(profile.id, { timeoutSeconds: 45, enabled: false })
    expect(updated).toMatchObject({ timeoutSeconds: 45, enabled: false })
    expect(getInteractionProfile(db, profile.id)?.timeoutSeconds).toBe(45)

    expect(service.profiles.remove(profile.id)).toEqual({ id: profile.id, deleted: true })
    expect(listInteractionProfiles(db)).toHaveLength(0)
  })
})

describe('settings connections write service / groups', () => {
  it('重命名分组后条目跟随，删除分组则清空归属', () => {
    const db = createDatabase()
    const service = createSettingsConnectionsWriteService(db, fakeCipher())

    const server = service.servers.create({ alias: 'a-1', name: 'A 1', groupName: '生产' })
    const node = service.accessNodes.create({ name: 'jump-a', groupName: '生产' })
    expect(listGroupNames(db)).toEqual(['生产'])

    expect(service.groups.rename('生产', '核心生产')).toEqual({ from: '生产', to: '核心生产' })
    expect(listGroupNames(db)).toEqual(['核心生产'])
    expect(getServerTarget(db, server.id)?.groupName).toBe('核心生产')
    expect(getAccessNode(db, node.id)?.groupName).toBe('核心生产')

    expect(service.groups.remove('核心生产')).toEqual({ name: '核心生产', deleted: true })
    expect(listGroupNames(db)).toEqual([])
    expect(getServerTarget(db, server.id)?.groupName).toBeNull()
    expect(getAccessNode(db, node.id)?.groupName).toBeNull()
  })
})

describe('settings connections write service / errors', () => {
  it('不存在的行返回 404，必填缺失返回 422', () => {
    const db = createDatabase()
    const service = createSettingsConnectionsWriteService(db, fakeCipher())

    expectStatus(() => service.servers.update('missing', { name: 'X' }), 404)
    expectStatus(() => service.servers.remove('missing'), 404)
    expectStatus(() => service.accessNodes.update('missing', { name: 'X' }), 404)
    expectStatus(() => service.accessNodes.remove('missing'), 404)
    expectStatus(() => service.links.update('missing', { name: 'X' }), 404)
    expectStatus(() => service.links.remove('missing'), 404)
    expectStatus(() => service.profiles.update('missing', { name: 'X' }), 404)
    expectStatus(() => service.profiles.remove('missing'), 404)
    expectStatus(() => service.groups.rename('无此分组', '新分组'), 404)
    expectStatus(() => service.groups.remove('无此分组'), 404)

    expectStatus(() => service.servers.create({ alias: '  ', name: 'X' }), 422)
    expectStatus(() => service.servers.create({ alias: 'x', name: '' }), 422)
    expectStatus(() => service.accessNodes.create({ name: '' }), 422)
    expectStatus(() => service.links.create({ name: 'link', targetId: 'missing' }), 404)
    expectStatus(() => service.links.create({ name: '  ', targetId: 'missing' }), 422)
    expectStatus(() => service.profiles.create({ name: '' }), 422)
    expectStatus(() => service.groups.rename('', 'x'), 422)
    expectStatus(() => service.servers.update('missing', { password: 'p' }), 404)

    expect(listServerTargets(db)).toHaveLength(0)
    expect(listConnectionLinks(db)).toHaveLength(0)
    expect(listInteractionProfiles(db)).toHaveLength(0)
  })
})
