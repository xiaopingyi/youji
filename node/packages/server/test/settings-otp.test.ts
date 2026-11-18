import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { applySchema, openDatabase, readSchemaFile, type DatabaseHandle } from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const previousDataDir = process.env.OPS_AGENT_DATA_DIR

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-otp-'))
  dirs.push(dir)
  process.env.OPS_AGENT_DATA_DIR = join(dir, 'data')
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (previousDataDir === undefined) delete process.env.OPS_AGENT_DATA_DIR
  else process.env.OPS_AGENT_DATA_DIR = previousDataDir
})

const secret = 'JBSWY3DPEHPK3PXP'
const payload = {
  name: '运维账号',
  issuer: 'hw',
  account: 'ubuntu',
  secret,
}

describe('otp credentials api', () => {
  it('creates a credential without leaking the secret', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/settings/otp-credentials',
      payload,
    })
    expect(created.statusCode).toBe(201)
    const row = created.json()
    expect(row).toMatchObject({ name: '运维账号', issuer: 'hw', enabled: true })
    expect(row.secret_ciphertext).toBeUndefined()
    const listed = await app.inject({ method: 'GET', url: '/api/settings/otp-credentials' })
    expect(listed.json()).toHaveLength(1)
    expect(listed.json()[0].secret_ciphertext).toBeUndefined()
    await app.close()
  })

  it('generates a totp code and otpauth uri', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const row = (
      await app.inject({ method: 'POST', url: '/api/settings/otp-credentials', payload })
    ).json()
    const code = await app.inject({
      method: 'GET',
      url: `/api/settings/otp-credentials/${row.id}/code`,
    })
    expect(code.json().code).toMatch(/^\d{6}$/)
    const uri = await app.inject({
      method: 'GET',
      url: `/api/settings/otp-credentials/${row.id}/uri`,
    })
    expect(uri.json().uri).toContain('otpauth://totp/')
    expect(uri.json().uri).toContain(secret)
    await app.close()
  })

  it('updates and deletes a credential', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const row = (
      await app.inject({ method: 'POST', url: '/api/settings/otp-credentials', payload })
    ).json()
    const updated = await app.inject({
      method: 'PUT',
      url: `/api/settings/otp-credentials/${row.id}`,
      payload: { enabled: false, name: '改名' },
    })
    expect(updated.json()).toMatchObject({ name: '改名', enabled: false })
    const disabledCode = await app.inject({
      method: 'GET',
      url: `/api/settings/otp-credentials/${row.id}/code`,
    })
    expect(disabledCode.statusCode).toBe(409)
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/settings/otp-credentials/${row.id}`,
    })
    expect(deleted.json()).toEqual({ id: row.id, deleted: true })
    await app.close()
  })

  it('imports otpauth uris', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const uri = `otpauth://totp/hw:ubuntu?secret=${secret}&issuer=hw&digits=6&period=30`
    const response = await app.inject({
      method: 'POST',
      url: '/api/settings/otp-credentials/import',
      payload: { entries: [uri] },
    })
    expect(response.statusCode).toBe(201)
    expect(response.json().imported).toBe(1)
    await app.close()
  })

  it('exports and imports an encrypted backup', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    await app.inject({ method: 'POST', url: '/api/settings/otp-credentials', payload })
    const backup = await app.inject({
      method: 'POST',
      url: '/api/settings/otp-credentials/export-backup',
    })
    expect(backup.json().credentials[0].secret_ciphertext).toBeTruthy()
    const imported = await app.inject({
      method: 'POST',
      url: '/api/settings/otp-credentials/import-backup',
      payload: { credentials: backup.json().credentials },
    })
    expect(imported.json()).toEqual({ imported: 1 })
    await app.close()
  })

  it('validates and 404s', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/settings/otp-credentials',
      payload: { name: 'x' },
    })
    expect(invalid.statusCode).toBe(422)
    const missing = await app.inject({
      method: 'GET',
      url: '/api/settings/otp-credentials/missing/code',
    })
    expect(missing.statusCode).toBe(404)
    await app.close()
  })
})
