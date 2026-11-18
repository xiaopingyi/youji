import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createDataSource,
  createWorkspace,
  getDataSource,
  listQueryExecutions,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { SqlSourceError, bindNamedParams, sqlSourceDefaults } from '../src/services/data-source-sql'
import { createRpcBatchFServices } from '../src/services/rpc-batch-f'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-sql-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const db: OpsDatabase = handle.db
  const workspace = createWorkspace(db, { name: '项目', folders: [] })
  return { db, workspace }
}

function source(db: OpsDatabase, workspaceId: string, kind: 'postgres' | 'mysql') {
  return createDataSource(db, {
    workspaceId,
    name: kind,
    kind,
    endpoint: '127.0.0.1',
    port: 1,
    database: kind === 'postgres' ? 'postgres' : 'app',
    username: 'reader',
    passwordCiphertext: 'cipher',
  })
}

describe('bindNamedParams', () => {
  it('converts named parameters for postgres and mysql', () => {
    expect(
      bindNamedParams('SELECT * FROM t WHERE a = :a AND b = :b', { a: 1, b: 'x' }, 'postgres'),
    ).toEqual({ sql: 'SELECT * FROM t WHERE a = $1 AND b = $2', values: [1, 'x'] })
    expect(
      bindNamedParams('SELECT * FROM t WHERE a = :a AND b = :b', { a: 1, b: 'x' }, 'mysql'),
    ).toEqual({ sql: 'SELECT * FROM t WHERE a = ? AND b = ?', values: [1, 'x'] })
  })

  it('leaves quoted text and type casts untouched', () => {
    expect(
      bindNamedParams("SELECT ':a', x::text FROM t WHERE y = :y", { y: 2 }, 'postgres'),
    ).toEqual({ sql: "SELECT ':a', x::text FROM t WHERE y = $1", values: [2] })
    expect(bindNamedParams('SELECT "col:x" FROM t WHERE y = :y', { y: 2 }, 'postgres')).toEqual({
      sql: 'SELECT "col:x" FROM t WHERE y = $1',
      values: [2],
    })
  })

  it('rejects missing parameters', () => {
    expect(() => bindNamedParams('SELECT :missing', {}, 'postgres')).toThrow(SqlSourceError)
  })

  it('exposes documented defaults', () => {
    expect(sqlSourceDefaults('postgres')).toEqual({ port: 5432, database: 'postgres' })
    expect(sqlSourceDefaults('mysql')).toEqual({ port: 3306, database: null })
  })
})

describe('data source RPC for postgres/mysql', () => {
  it('reports unreachable postgres and records the error state', async () => {
    const { db, workspace } = setup()
    const row = source(db, workspace.id, 'postgres')
    const services = createRpcBatchFServices(db, undefined, { decrypt: () => 'secret' })
    await expect(services['ops.data-sources']!.test!({ source_id: row.id })).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(getDataSource(db, row.id)?.lastStatus).toBe('error')
    expect(getDataSource(db, row.id)?.lastError).toContain('PostgreSQL')
  })

  it('reports unreachable mysql and records the error state', async () => {
    const { db, workspace } = setup()
    const row = source(db, workspace.id, 'mysql')
    const services = createRpcBatchFServices(db, undefined, { decrypt: () => 'secret' })
    await expect(services['ops.data-sources']!.test!({ source_id: row.id })).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(getDataSource(db, row.id)?.lastError).toContain('MySQL')
  })

  it('blocks write statements before opening a connection', async () => {
    const { db, workspace } = setup()
    const row = source(db, workspace.id, 'postgres')
    const services = createRpcBatchFServices(db, undefined, { decrypt: () => 'secret' })
    await expect(
      services['ops.data-sources.query']!.create!({
        source_id: row.id,
        statement: 'UPDATE users SET admin = true',
      }),
    ).rejects.toMatchObject({ code: 'invalid_argument' })
    expect(listQueryExecutions(db, row.id)).toHaveLength(0)
  })

  it('records failed query executions for unreachable databases', async () => {
    const { db, workspace } = setup()
    const row = source(db, workspace.id, 'postgres')
    const services = createRpcBatchFServices(db, undefined, { decrypt: () => 'secret' })
    await expect(
      services['ops.data-sources.query']!.create!({
        source_id: row.id,
        statement: 'SELECT 1 AS ok',
        params: {},
      }),
    ).rejects.toMatchObject({ code: 'unavailable' })
    const executions = listQueryExecutions(db, row.id)
    expect(executions).toHaveLength(1)
    expect(executions[0]).toMatchObject({ status: 'failed', kind: 'postgres' })
  })
})
