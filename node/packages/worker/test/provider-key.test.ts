import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  openDatabase,
  readSchemaFile,
  upsertSecret,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { resolveProviderApiKey } from '../src/runtime'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-provider-key-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('model provider api key', () => {
  it('优先使用数据库密钥并解密', () => {
    const db = createDatabase()
    upsertSecret(db, 'secret://model/provider-1/apiKey', 'cipher:sk-db')
    const key = resolveProviderApiKey(db, 'provider-1', {
      decrypt: (value) => value.replace('cipher:', ''),
    })
    expect(key).toBe('sk-db')
  })

  it('解密失败或未配置时回退显式值', () => {
    const db = createDatabase()
    upsertSecret(db, 'secret://model/provider-1/apiKey', 'broken')
    expect(
      resolveProviderApiKey(db, 'provider-1', {
        apiKey: 'sk-fallback',
        decrypt: () => {
          throw new Error('bad key')
        },
      }),
    ).toBe('sk-fallback')
    expect(resolveProviderApiKey(db, 'provider-2', { apiKey: 'sk-explicit' })).toBe('sk-explicit')
  })

  it('解密失败且无显式回退值时明确报错，避免伪装成上游 401', () => {
    const db = createDatabase()
    upsertSecret(db, 'secret://model/provider-1/apiKey', 'broken')
    expect(() =>
      resolveProviderApiKey(db, 'provider-1', {
        decrypt: () => {
          throw new Error('bad key')
        },
      }),
    ).toThrow(/解密失败/)
  })
})
