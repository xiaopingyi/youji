import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  deleteModelProvider,
  deleteProviderModel,
  getAppSettings,
  getModelProvider,
  getProviderModel,
  listModelProviders,
  listProviderModels,
  openDatabase,
  readSchemaFile,
  upsertAppSettings,
  upsertModelProvider,
  upsertProviderModel,
  type DatabaseHandle,
  type OpsDatabase,
} from '../src'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-settings-'))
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

describe('app settings', () => {
  it('returns defaults when no row exists', () => {
    const db = createDatabase()
    const settings = getAppSettings(db)
    expect(settings).toMatchObject({
      id: 'default',
      defaultMaxIterations: 100,
      approvalTtlMinutes: 30,
      contextMaxTokens: 12000,
      runMaxTotalTokens: 200000,
      runMaxActiveSeconds: 900,
      runMaxToolCalls: 30,
      runMaxCostUsd: 0,
      embeddingEnabled: false,
    })
  })

  it('inserts a row on first update', () => {
    const db = createDatabase()
    const settings = upsertAppSettings(db, { contextMaxTokens: 20000 })
    expect(settings.contextMaxTokens).toBe(20000)
    expect(settings.defaultMaxIterations).toBe(100)
  })

  it('patches only the provided fields', () => {
    const db = createDatabase()
    upsertAppSettings(db, { contextMaxTokens: 20000, defaultMaxIterations: 20 })
    const updated = upsertAppSettings(db, { runMaxToolCalls: 50 })
    expect(updated.contextMaxTokens).toBe(20000)
    expect(updated.defaultMaxIterations).toBe(20)
    expect(updated.runMaxToolCalls).toBe(50)
  })

  it('reads the persisted row', () => {
    const db = createDatabase()
    upsertAppSettings(db, { embeddingEnabled: true, embeddingModel: 'bge' })
    expect(getAppSettings(db)).toMatchObject({ embeddingEnabled: true, embeddingModel: 'bge' })
  })
})

describe('model providers', () => {
  it('creates a provider with safe defaults', () => {
    const db = createDatabase()
    const provider = upsertModelProvider(db, { name: '网关', baseUrl: 'https://llm.example/v1' })
    expect(provider).toMatchObject({
      name: '网关',
      baseUrl: 'https://llm.example/v1',
      protocol: 'openai',
      contextWindow: 32768,
      maxOutputTokens: 4096,
      enabled: true,
      isDefault: false,
    })
    expect(provider.id).toBeTruthy()
  })

  it('lists and reads providers', () => {
    const db = createDatabase()
    const first = upsertModelProvider(db, { name: '一' })
    const second = upsertModelProvider(db, { name: '二' })
    expect(new Set(listModelProviders(db).map((row) => row.id))).toEqual(
      new Set([first.id, second.id]),
    )
    expect(getModelProvider(db, first.id)?.name).toBe('一')
    expect(getModelProvider(db, 'missing')).toBeNull()
  })

  it('updates an existing provider', () => {
    const db = createDatabase()
    const provider = upsertModelProvider(db, { name: '一' })
    const updated = upsertModelProvider(db, { id: provider.id, model: 'qwen3' })
    expect(updated.name).toBe('一')
    expect(updated.model).toBe('qwen3')
  })

  it('deletes a provider', () => {
    const db = createDatabase()
    const provider = upsertModelProvider(db, { name: '一' })
    expect(deleteModelProvider(db, provider.id)).toBe(true)
    expect(deleteModelProvider(db, provider.id)).toBe(false)
  })
})

describe('provider models', () => {
  it('creates a provider model with defaults', () => {
    const db = createDatabase()
    const provider = upsertModelProvider(db, { name: '一' })
    const model = upsertProviderModel(db, { providerId: provider.id, modelId: 'qwen3' })
    expect(model).toMatchObject({
      providerId: provider.id,
      modelId: 'qwen3',
      protocol: 'openai',
      contextWindow: 32768,
      reasoningMode: 'none',
      enabled: true,
    })
  })

  it('filters models by provider', () => {
    const db = createDatabase()
    const first = upsertModelProvider(db, { name: '一' })
    const second = upsertModelProvider(db, { name: '二' })
    upsertProviderModel(db, { providerId: first.id, modelId: 'a' })
    upsertProviderModel(db, { providerId: first.id, modelId: 'b' })
    upsertProviderModel(db, { providerId: second.id, modelId: 'c' })
    expect(listProviderModels(db, first.id)).toHaveLength(2)
    expect(listProviderModels(db)).toHaveLength(3)
  })

  it('enforces the provider/model uniqueness', () => {
    const db = createDatabase()
    const provider = upsertModelProvider(db, { name: '一' })
    upsertProviderModel(db, { providerId: provider.id, modelId: 'a' })
    expect(() => upsertProviderModel(db, { providerId: provider.id, modelId: 'a' })).toThrow()
  })

  it('deletes a provider model', () => {
    const db = createDatabase()
    const provider = upsertModelProvider(db, { name: '一' })
    const model = upsertProviderModel(db, { providerId: provider.id, modelId: 'a' })
    expect(getProviderModel(db, model.id)?.modelId).toBe('a')
    expect(deleteProviderModel(db, model.id)).toBe(true)
    expect(getProviderModel(db, model.id)).toBeNull()
  })

  it('cascades model deletion with the provider', () => {
    const db = createDatabase()
    const provider = upsertModelProvider(db, { name: '一' })
    upsertProviderModel(db, { providerId: provider.id, modelId: 'a' })
    deleteModelProvider(db, provider.id)
    expect(listProviderModels(db)).toHaveLength(0)
  })
})
