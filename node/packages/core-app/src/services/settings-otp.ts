import { randomUUID } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'

import { otpCredentials, sqliteNow, type OpsDatabase } from '@ops-agent/core-db'
import {
  decodeBase32,
  normalizeSecret,
  parseOtpauthUri,
  totp,
  type OtpAlgorithm,
} from '@ops-agent/core-connect'

/** 由主 Agent 注入的加解密实现（本模块不持有密钥）。 */
export interface OtpCipher {
  encrypt(text: string): string
  decrypt(text: string): string
}

export interface OtpCredentialView {
  id: string
  name: string
  issuer: string | null
  account: string | null
  groupName: string | null
  algorithm: OtpAlgorithm
  digits: number
  period: number
  enabled: boolean
  createdAt: string
  updatedAt: string
}

export interface OtpBackupCredential extends OtpCredentialView {
  secretCiphertext: string
}

export interface OtpCreateInput {
  name?: string
  uri?: string
  secret?: string
  issuer?: string | null
  account?: string | null
  groupName?: string | null
  algorithm?: string
  digits?: number
  period?: number
  enabled?: boolean
}

export interface OtpUpdatePatch {
  name?: string
  issuer?: string | null
  account?: string | null
  groupName?: string | null
  secret?: string
  algorithm?: string
  digits?: number
  period?: number
  enabled?: boolean
}

export interface OtpCodeResult {
  id: string
  code: string
  period: number
  digits: number
}

export interface OtpImportResult {
  imported: number
  credentials: OtpCredentialView[]
}

export interface OtpBackupResult {
  exportedAt: string
  credentials: OtpBackupCredential[]
}

export class SettingsOtpError extends Error {
  constructor(
    message: string,
    readonly status: number = 422,
  ) {
    super(message)
    this.name = 'SettingsOtpError'
  }
}

export interface SettingsOtpService {
  list(): OtpCredentialView[]
  create(input: OtpCreateInput): OtpCredentialView
  update(id: string, patch: OtpUpdatePatch): OtpCredentialView | null
  remove(id: string): boolean
  code(id: string): OtpCodeResult
  uri(id: string): string
  importUris(entries: string[]): OtpImportResult
  exportBackup(): OtpBackupResult
  importBackup(credentials: Array<Partial<OtpBackupCredential>>): { imported: number }
}

type OtpRow = typeof otpCredentials.$inferSelect

const ALGORITHMS: OtpAlgorithm[] = ['SHA1', 'SHA256', 'SHA512']

function view(row: OtpRow): OtpCredentialView {
  return {
    id: row.id,
    name: row.name,
    issuer: row.issuer ?? null,
    account: row.account ?? null,
    groupName: row.groupName ?? null,
    algorithm: row.algorithm as OtpAlgorithm,
    digits: row.digits,
    period: row.period,
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function assertAlgorithm(value: string): OtpAlgorithm {
  const algorithm = value.trim().toUpperCase()
  if (!ALGORITHMS.includes(algorithm as OtpAlgorithm)) {
    throw new SettingsOtpError('不支持的动态口令算法')
  }
  return algorithm as OtpAlgorithm
}

function assertDigits(value: number): number {
  if (!Number.isInteger(value) || (value !== 6 && value !== 8)) {
    throw new SettingsOtpError('digits 必须是 6 或 8')
  }
  return value
}

function assertPeriod(value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new SettingsOtpError('period 必须大于 0')
  }
  return value
}

/** 归一化并校验 Base32 密钥。 */
function cleanSecret(secret: string): string {
  try {
    const normalized = normalizeSecret(secret)
    decodeBase32(normalized)
    return normalized
  } catch (error) {
    throw new SettingsOtpError(error instanceof Error ? error.message : '动态口令密钥无效')
  }
}

function nameOf(name: string | undefined, issuer: string | null, account: string | null): string {
  const candidate = name ?? issuer ?? account ?? '未命名口令'
  return String(candidate).slice(0, 200)
}

function uriFor(row: OtpRow, cipher: OtpCipher): string {
  const secret = cipher.decrypt(row.secretCiphertext)
  const label = encodeURIComponent(
    row.issuer ? `${row.issuer}:${row.account ?? ''}` : (row.account ?? row.name),
  )
  const params = new URLSearchParams({
    secret,
    algorithm: row.algorithm,
    digits: String(row.digits),
    period: String(row.period),
  })
  if (row.issuer) params.set('issuer', row.issuer)
  return `otpauth://totp/${label}?${params.toString()}`
}

/** 统一把 core-connect 的解析异常收敛为本服务的错误类型。 */
function parseUri(uri: string): ReturnType<typeof parseOtpauthUri> {
  try {
    return parseOtpauthUri(uri)
  } catch (error) {
    throw new SettingsOtpError(error instanceof Error ? error.message : 'otpauth 链接无效')
  }
}

function getRow(db: OpsDatabase, id: string): OtpRow | null {
  return (
    (db.select().from(otpCredentials).where(eq(otpCredentials.id, id)).get() as
      OtpRow | undefined) ?? null
  )
}

/**
 * 动态口令服务：密钥密文由注入的 cipher 处理，列表与视图不回显 secret。
 */
export function createSettingsOtpService(db: OpsDatabase, cipher: OtpCipher): SettingsOtpService {
  const insert = (values: {
    name: string
    issuer: string | null
    account: string | null
    groupName: string | null
    secret: string
    algorithm: OtpAlgorithm
    digits: number
    period: number
    enabled: boolean
  }): OtpRow => {
    const id = randomUUID()
    db.insert(otpCredentials)
      .values({
        id,
        name: values.name,
        issuer: values.issuer,
        account: values.account,
        groupName: values.groupName,
        secretCiphertext: cipher.encrypt(values.secret),
        algorithm: values.algorithm,
        digits: values.digits,
        period: values.period,
        enabled: values.enabled,
        updatedAt: sqliteNow(),
      })
      .run()
    const row = getRow(db, id)
    if (!row) throw new SettingsOtpError('口令写入失败', 500)
    return row
  }

  return {
    list() {
      return db
        .select()
        .from(otpCredentials)
        .orderBy(asc(otpCredentials.name))
        .all()
        .map((row) => view(row as OtpRow))
    },

    create(input) {
      let secret = String(input.secret ?? '').trim()
      let issuer = input.issuer ?? null
      let account = input.account ?? null
      let algorithm: OtpAlgorithm = 'SHA1'
      let digits = 6
      let period = 30
      if (input.uri) {
        const parsed = parseUri(input.uri)
        secret = parsed.secret
        issuer = parsed.issuer ?? issuer
        account = parsed.account ?? account
        algorithm = parsed.algorithm
        digits = parsed.digits
        period = parsed.period
      }
      if (!secret) throw new SettingsOtpError('secret 不能为空')
      return view(
        insert({
          name: nameOf(input.name, issuer, account),
          issuer,
          account,
          groupName: input.groupName ?? null,
          secret: cleanSecret(secret),
          algorithm: input.algorithm ? assertAlgorithm(input.algorithm) : algorithm,
          digits: input.digits === undefined ? digits : assertDigits(input.digits),
          period: input.period === undefined ? period : assertPeriod(input.period),
          enabled: input.enabled === undefined ? true : Boolean(input.enabled),
        }),
      )
    },

    update(id, patch) {
      const existing = getRow(db, id)
      if (!existing) return null
      const values: Partial<typeof otpCredentials.$inferInsert> = { updatedAt: sqliteNow() }
      if (patch.name !== undefined) values.name = String(patch.name).slice(0, 200)
      if (patch.issuer !== undefined) values.issuer = patch.issuer
      if (patch.account !== undefined) values.account = patch.account
      if (patch.groupName !== undefined) values.groupName = patch.groupName
      if (patch.secret !== undefined)
        values.secretCiphertext = cipher.encrypt(cleanSecret(patch.secret))
      if (patch.algorithm !== undefined) values.algorithm = assertAlgorithm(patch.algorithm)
      if (patch.digits !== undefined) values.digits = assertDigits(patch.digits)
      if (patch.period !== undefined) values.period = assertPeriod(patch.period)
      if (patch.enabled !== undefined) values.enabled = Boolean(patch.enabled)
      db.update(otpCredentials).set(values).where(eq(otpCredentials.id, id)).run()
      const row = getRow(db, id)
      return row ? view(row) : null
    },

    remove(id) {
      return db.delete(otpCredentials).where(eq(otpCredentials.id, id)).run().changes > 0
    },

    code(id) {
      const row = getRow(db, id)
      if (!row) throw new SettingsOtpError('口令不存在', 404)
      if (!row.enabled) throw new SettingsOtpError('口令已停用', 409)
      return {
        id: row.id,
        code: totp(cipher.decrypt(row.secretCiphertext), {
          digits: row.digits,
          period: row.period,
          algorithm: row.algorithm as OtpAlgorithm,
        }),
        period: row.period,
        digits: row.digits,
      }
    },

    uri(id) {
      const row = getRow(db, id)
      if (!row) throw new SettingsOtpError('口令不存在', 404)
      return uriFor(row, cipher)
    },

    importUris(entries) {
      if (!Array.isArray(entries) || entries.length === 0) {
        throw new SettingsOtpError('entries 不能为空')
      }
      const created = entries.map((uri) => {
        const parsed = parseUri(uri)
        return view(
          insert({
            name: nameOf(undefined, parsed.issuer ?? null, parsed.account ?? null),
            issuer: parsed.issuer ?? null,
            account: parsed.account ?? null,
            groupName: null,
            secret: cleanSecret(parsed.secret),
            algorithm: parsed.algorithm,
            digits: parsed.digits,
            period: parsed.period,
            enabled: true,
          }),
        )
      })
      return { imported: created.length, credentials: created }
    },

    exportBackup() {
      const rows = db
        .select()
        .from(otpCredentials)
        .orderBy(asc(otpCredentials.name))
        .all() as OtpRow[]
      return {
        exportedAt: new Date().toISOString(),
        credentials: rows.map((row) => ({ ...view(row), secretCiphertext: row.secretCiphertext })),
      }
    },

    importBackup(credentials) {
      if (!Array.isArray(credentials) || credentials.length === 0) {
        throw new SettingsOtpError('credentials 不能为空')
      }
      let imported = 0
      for (const item of credentials) {
        const ciphertext = item.secretCiphertext
        if (!ciphertext) continue
        db.insert(otpCredentials)
          .values({
            id: randomUUID(),
            name: String(item.name ?? '导入口令').slice(0, 200),
            issuer: item.issuer ?? null,
            account: item.account ?? null,
            groupName: item.groupName ?? null,
            secretCiphertext: String(ciphertext),
            algorithm: assertAlgorithm(String(item.algorithm ?? 'SHA1')),
            digits: assertDigits(Number(item.digits ?? 6)),
            period: assertPeriod(Number(item.period ?? 30)),
            enabled: item.enabled === undefined ? true : Boolean(item.enabled),
            updatedAt: sqliteNow(),
          })
          .run()
        imported += 1
      }
      return { imported }
    },
  }
}
