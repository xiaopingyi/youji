import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { parseOtpauthUri, totp, verifyTotp } from '@ops-agent/core-connect'

import {
  SettingsOtpError,
  createSettingsOtpService,
  type OtpCipher,
} from '../src/services/settings-otp'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const SECRET = 'JBSWY3DPEHPK3PXP'

const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-settings-otp-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

/** 假 cipher：前缀 + base64，便于断言密文不等于明文。 */
const fakeCipher: OtpCipher = {
  encrypt: (text) => `enc:${Buffer.from(text, 'utf8').toString('base64')}`,
  decrypt: (text) => {
    if (!text.startsWith('enc:')) throw new Error('密文格式无效')
    return Buffer.from(text.slice(4), 'base64').toString('utf8')
  },
}

function aesCipher(key: Buffer): OtpCipher {
  return {
    encrypt(text) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
    },
    decrypt(text) {
      const raw = Buffer.from(text, 'base64')
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
      decipher.setAuthTag(raw.subarray(12, 28))
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
    },
  }
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('settings otp service', () => {
  it('creates a credential from secret and never echoes the secret in list()', () => {
    const db = createDatabase()
    const service = createSettingsOtpService(db, fakeCipher)

    const created = service.create({
      name: '堡垒机',
      secret: 'jbswy3dp ehpk3pxp',
      issuer: 'Bastion',
      account: 'ops',
      groupName: '生产',
    })
    expect(created).toMatchObject({
      name: '堡垒机',
      issuer: 'Bastion',
      account: 'ops',
      groupName: '生产',
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      enabled: true,
    })

    const rows = service.list()
    expect(rows).toHaveLength(1)
    const serialized = JSON.stringify(rows)
    expect(serialized).not.toContain(SECRET)
    expect(serialized).not.toContain('secret')
    expect(Object.keys(rows[0]!)).not.toContain('secretCiphertext')

    const stored = db.get(
      sql`SELECT secret_ciphertext FROM otp_credentials WHERE id = ${created.id}`,
    ) as { secret_ciphertext: string }
    expect(stored.secret_ciphertext).toBe(fakeCipher.encrypt(SECRET))
    expect(stored.secret_ciphertext).not.toContain(SECRET)
  })

  it('creates a credential from an otpauth uri and keeps parsed parameters', () => {
    const db = createDatabase()
    const service = createSettingsOtpService(db, fakeCipher)

    const uri = `otpauth://totp/Acme:alice?secret=${SECRET}&issuer=Acme&algorithm=SHA256&digits=8&period=60`
    const created = service.create({ uri })
    expect(created).toMatchObject({
      name: 'Acme',
      issuer: 'Acme',
      account: 'alice',
      algorithm: 'SHA256',
      digits: 8,
      period: 60,
    })

    expect(() => service.create({})).toThrow(SettingsOtpError)
    expect(() => service.create({ uri: 'https://example.com' })).toThrow(SettingsOtpError)
  })

  it('generates a 6-digit code that verifies against the stored secret', () => {
    const db = createDatabase()
    const service = createSettingsOtpService(db, fakeCipher)
    const created = service.create({ name: 'code', secret: SECRET })

    const result = service.code(created.id)
    expect(result.code).toMatch(/^\d{6}$/)
    expect(result).toMatchObject({ id: created.id, digits: 6, period: 30 })
    expect(result.code).toBe(totp(SECRET))
    expect(verifyTotp(SECRET, result.code)).toBe(true)

    service.update(created.id, { enabled: false })
    expect(() => service.code(created.id)).toThrow(/停用/)
    expect(() => service.code('missing')).toThrow(/不存在/)
  })

  it('builds a round-trippable otpauth uri', () => {
    const db = createDatabase()
    const service = createSettingsOtpService(db, fakeCipher)
    const created = service.create({ name: 'uri', secret: SECRET, issuer: 'Acme', account: 'bob' })

    const uri = service.uri(created.id)
    expect(uri.startsWith('otpauth://totp/')).toBe(true)
    const parsed = parseOtpauthUri(uri)
    expect(parsed).toMatchObject({
      secret: SECRET,
      issuer: 'Acme',
      account: 'bob',
      digits: 6,
      period: 30,
      algorithm: 'SHA1',
    })
    expect(() => service.uri('missing')).toThrow(/不存在/)
  })

  it('updates and removes credentials', () => {
    const db = createDatabase()
    const service = createSettingsOtpService(db, fakeCipher)
    const created = service.create({ name: 'old', secret: SECRET })

    const updated = service.update(created.id, {
      name: 'new',
      secret: 'GEZDGNBVGY3TQOJQ',
      digits: 8,
      enabled: false,
    })
    expect(updated).toMatchObject({ name: 'new', digits: 8, enabled: false })

    service.update(created.id, { enabled: true })
    const result = service.code(created.id)
    expect(result.code).toMatch(/^\d{8}$/)
    expect(result.code).toBe(totp('GEZDGNBVGY3TQOJQ', { digits: 8 }))
  })

  it('rejects invalid patches and returns null for unknown ids', () => {
    const db = createDatabase()
    const service = createSettingsOtpService(db, fakeCipher)
    const created = service.create({ name: 'patch', secret: SECRET })

    expect(service.update('missing', { name: 'x' })).toBeNull()
    expect(() => service.update(created.id, { digits: 5 })).toThrow(/6 或 8/)
    expect(() => service.update(created.id, { period: 0 })).toThrow(/大于 0/)
    expect(() => service.update(created.id, { algorithm: 'MD5' })).toThrow(/算法/)
    expect(() => service.update(created.id, { secret: 'not-base32!' })).toThrow()

    expect(service.remove(created.id)).toBe(true)
    expect(service.remove(created.id)).toBe(false)
    expect(service.list()).toHaveLength(0)
  })

  it('imports uris in bulk', () => {
    const db = createDatabase()
    const service = createSettingsOtpService(db, fakeCipher)

    const result = service.importUris([
      `otpauth://totp/Acme:alice?secret=${SECRET}&issuer=Acme`,
      `otpauth://totp/Beta:bob?secret=GEZDGNBVGY3TQOJQ&issuer=Beta&digits=8`,
    ])
    expect(result.imported).toBe(2)
    expect(result.credentials.map((row) => row.name)).toEqual(['Acme', 'Beta'])
    expect(result.credentials[1]).toMatchObject({ digits: 8, account: 'bob' })
    expect(JSON.stringify(result)).not.toContain(SECRET)
    expect(service.list()).toHaveLength(2)

    expect(() => service.importUris([])).toThrow(/不能为空/)
    expect(() => service.importUris(['not-a-uri'])).toThrow()
  })

  it('exports and re-imports a backup with ciphertext only', () => {
    const db = createDatabase()
    const service = createSettingsOtpService(db, fakeCipher)
    service.create({ name: 'a', secret: SECRET, issuer: 'Acme' })

    const backup = service.exportBackup()
    expect(backup.credentials).toHaveLength(1)
    expect(backup.credentials[0]).toMatchObject({ name: 'a', issuer: 'Acme' })
    expect(backup.credentials[0]!.secretCiphertext).toBe(fakeCipher.encrypt(SECRET))
    expect(JSON.stringify(backup)).not.toContain(SECRET)

    const target = createSettingsOtpService(createDatabase(), fakeCipher)
    expect(target.importBackup(backup.credentials)).toEqual({ imported: 1 })
    expect(target.list()).toHaveLength(1)
    expect(target.code(target.list()[0]!.id).code).toBe(totp(SECRET))

    expect(() => target.importBackup([])).toThrow(/不能为空/)
    expect(target.importBackup([{ name: 'empty' }])).toEqual({ imported: 0 })
  })

  it('works with a real AES-256-GCM cipher', () => {
    const db = createDatabase()
    const cipher = aesCipher(randomBytes(32))
    const service = createSettingsOtpService(db, cipher)

    const created = service.create({ name: 'aes', secret: SECRET })
    expect(service.code(created.id).code).toBe(totp(SECRET))
    expect(parseOtpauthUri(service.uri(created.id)).secret).toBe(SECRET)

    const backup = service.exportBackup()
    const target = createSettingsOtpService(createDatabase(), cipher)
    target.importBackup(backup.credentials)
    expect(target.code(target.list()[0]!.id).code).toBe(totp(SECRET))
  })
})
