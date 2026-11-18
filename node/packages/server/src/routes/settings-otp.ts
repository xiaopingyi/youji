import { listServerTargets, type OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
import {
  createSettingsOtpService,
  SettingsOtpError,
  type OtpBackupCredential,
  type OtpCreateInput,
  type OtpCredentialView,
  type OtpUpdatePatch,
} from '@ops-agent/core-app'

import { HttpError, iso } from '../views'
import { decryptSecret, encryptSecret } from '../secret-box'

type Body = Record<string, unknown>
const bodyOf = (request: any): Body => (request.body ?? {}) as Body

/** 把服务视图映射回 HTTP 层字段（snake_case），保持响应结构不变。 */
function view(
  row: OtpCredentialView,
  secretCiphertext?: string | null,
  linkedServers: string[] = [],
) {
  return {
    id: row.id,
    name: row.name,
    issuer: row.issuer ?? null,
    account: row.account ?? null,
    group_name: row.groupName ?? null,
    algorithm: row.algorithm,
    digits: row.digits,
    period: row.period,
    enabled: row.enabled,
    linked_servers: linkedServers,
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
    ...(secretCiphertext ? { secret_ciphertext: secretCiphertext } : {}),
  }
}

/** 把服务错误收敛为 HTTP 错误，保留状态码。 */
function toHttpError(error: unknown): never {
  if (error instanceof SettingsOtpError) throw new HttpError(error.status, error.message)
  throw error
}

function createInput(body: Body): OtpCreateInput {
  return {
    ...(body.name !== undefined ? { name: String(body.name) } : {}),
    ...(body.uri !== undefined ? { uri: String(body.uri) } : {}),
    ...(body.secret !== undefined ? { secret: String(body.secret) } : {}),
    ...(body.issuer !== undefined ? { issuer: body.issuer as string | null } : {}),
    ...(body.account !== undefined ? { account: body.account as string | null } : {}),
    ...(body.group_name !== undefined ? { groupName: body.group_name as string | null } : {}),
    ...(body.algorithm !== undefined ? { algorithm: String(body.algorithm) } : {}),
    ...(body.digits !== undefined ? { digits: Number(body.digits) } : {}),
    ...(body.period !== undefined ? { period: Number(body.period) } : {}),
    ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
  }
}

function updatePatch(body: Body): OtpUpdatePatch {
  return {
    ...(body.name !== undefined ? { name: String(body.name) } : {}),
    ...(body.issuer !== undefined ? { issuer: body.issuer as string | null } : {}),
    ...(body.account !== undefined ? { account: body.account as string | null } : {}),
    ...(body.group_name !== undefined ? { groupName: body.group_name as string | null } : {}),
    ...(body.secret !== undefined ? { secret: String(body.secret) } : {}),
    ...(body.algorithm !== undefined ? { algorithm: String(body.algorithm) } : {}),
    ...(body.digits !== undefined ? { digits: Number(body.digits) } : {}),
    ...(body.period !== undefined ? { period: Number(body.period) } : {}),
    ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
  }
}

export function registerOtpRoutes(app: FastifyInstance, db: OpsDatabase): void {
  const service = createSettingsOtpService(db, {
    encrypt: encryptSecret,
    decrypt: decryptSecret,
  })

  app.get('/api/settings/otp-credentials', async () => {
    const servers = listServerTargets(db)
    return service.list().map((row) =>
      view(
        row,
        null,
        servers
          .filter((server) => server.otpCredentialId === row.id)
          .map((server) => server.alias),
      ),
    )
  })

  app.post('/api/settings/otp-credentials', async (request: any, reply: any) => {
    let created: OtpCredentialView
    try {
      created = service.create(createInput(bodyOf(request)))
    } catch (error) {
      toHttpError(error)
    }
    reply.code(201)
    return view(created)
  })

  app.put('/api/settings/otp-credentials/:credentialId', async (request: any) => {
    const id = String(request.params.credentialId)
    let updated: OtpCredentialView | null
    try {
      updated = service.update(id, updatePatch(bodyOf(request)))
    } catch (error) {
      toHttpError(error)
    }
    if (!updated) throw new HttpError(404, '口令不存在')
    return view(updated)
  })

  app.delete('/api/settings/otp-credentials/:credentialId', async (request: any) => {
    const id = String(request.params.credentialId)
    if (!service.remove(id)) {
      throw new HttpError(404, '口令不存在')
    }
    return { id, deleted: true }
  })

  app.get('/api/settings/otp-credentials/:credentialId/code', async (request: any) => {
    try {
      return service.code(String(request.params.credentialId))
    } catch (error) {
      toHttpError(error)
    }
  })

  app.get('/api/settings/otp-credentials/:credentialId/uri', async (request: any) => {
    const id = String(request.params.credentialId)
    let uri: string
    try {
      uri = service.uri(id)
    } catch (error) {
      toHttpError(error)
    }
    return { id, uri }
  })

  app.post('/api/settings/otp-credentials/import', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const entries = Array.isArray(body.entries) ? (body.entries as string[]) : []
    try {
      const result = service.importUris(entries)
      reply.code(201)
      return {
        imported: result.imported,
        credentials: result.credentials.map((row) => view(row)),
      }
    } catch (error) {
      toHttpError(error)
    }
  })

  app.post('/api/settings/otp-credentials/export-backup', async () => {
    const result = service.exportBackup()
    return {
      exported_at: result.exportedAt,
      credentials: result.credentials.map((row) => view(row, row.secretCiphertext)),
    }
  })

  app.post('/api/settings/otp-credentials/import-backup', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const raw = Array.isArray(body.credentials) ? (body.credentials as any[]) : []
    const credentials: Array<Partial<OtpBackupCredential>> = raw.map((item) => ({
      ...(item.name !== undefined ? { name: String(item.name) } : {}),
      ...(item.issuer !== undefined ? { issuer: item.issuer as string | null } : {}),
      ...(item.account !== undefined ? { account: item.account as string | null } : {}),
      ...(item.group_name !== undefined || item.groupName !== undefined
        ? { groupName: (item.group_name ?? item.groupName) as string | null }
        : {}),
      ...(item.secret_ciphertext !== undefined || item.secretCiphertext !== undefined
        ? { secretCiphertext: String(item.secret_ciphertext ?? item.secretCiphertext) }
        : {}),
      ...(item.algorithm !== undefined
        ? { algorithm: String(item.algorithm) as OtpBackupCredential['algorithm'] }
        : {}),
      ...(item.digits !== undefined ? { digits: Number(item.digits) } : {}),
      ...(item.period !== undefined ? { period: Number(item.period) } : {}),
      ...(item.enabled !== undefined ? { enabled: Boolean(item.enabled) } : {}),
    }))
    try {
      const result = service.importBackup(credentials)
      reply.code(201)
      return { imported: result.imported }
    } catch (error) {
      toHttpError(error)
    }
  })
}
