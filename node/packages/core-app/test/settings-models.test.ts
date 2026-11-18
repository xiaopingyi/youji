import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  getAppSettings,
  listModelProviders,
  listProviderModels,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { createSettingsModelsService } from '../src/services/settings-models'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-settings-models-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('settings models service', () => {
  it('creates a provider with safe defaults', () => {
    const { db } = createDatabase()
    const service = createSettingsModelsService(db)

    const provider = service.providers.create({
      name: '网关',
      baseUrl: 'https://llm.example/v1',
    })
    expect(provider).toMatchObject({
      name: '网关',
      baseUrl: 'https://llm.example/v1',
      protocol: 'openai',
      enabled: true,
      isDefault: false,
    })
    expect(service.providers.list()).toHaveLength(1)
  })

  it('updates an existing provider and returns null for unknown ids', () => {
    const { db } = createDatabase()
    const service = createSettingsModelsService(db)

    const provider = service.providers.create({ name: '一' })
    const updated = service.providers.update(provider.id, {
      name: '二',
      model: 'qwen3',
      enabled: false,
    })
    expect(updated).toMatchObject({ id: provider.id, name: '二', model: 'qwen3', enabled: false })

    expect(service.providers.update('missing', { name: 'x' })).toBeNull()
  })

  it('removes a provider together with its models', () => {
    const { db } = createDatabase()
    const service = createSettingsModelsService(db)

    const provider = service.providers.create({ name: '一' })
    service.models.create({ providerId: provider.id, modelId: 'a' })
    expect(listProviderModels(db)).toHaveLength(1)

    expect(service.providers.remove(provider.id)).toBe(true)
    expect(listProviderModels(db)).toHaveLength(0)
    expect(service.providers.remove(provider.id)).toBe(false)
  })

  it('creates a provider model and rejects unknown providers', () => {
    const { db } = createDatabase()
    const service = createSettingsModelsService(db)

    const provider = service.providers.create({ name: '一' })
    const model = service.models.create({
      providerId: provider.id,
      modelId: 'qwen3',
      displayName: 'Qwen3',
      contextWindow: 65536,
    })
    expect(model).toMatchObject({
      providerId: provider.id,
      modelId: 'qwen3',
      displayName: 'Qwen3',
      contextWindow: 65536,
      reasoningMode: 'none',
      enabled: true,
      isDefault: false,
    })
    expect(service.models.list(provider.id)).toHaveLength(1)

    expect(() => service.models.create({ providerId: 'missing', modelId: 'x' })).toThrow()

    expect(service.models.update(model.id, { displayName: 'Qwen3 Max' })).toMatchObject({
      displayName: 'Qwen3 Max',
      modelId: 'qwen3',
    })
    expect(service.models.remove(model.id)).toBe(true)
    expect(service.models.remove(model.id)).toBe(false)
  })

  it('switches the default provider and the default model exclusively', () => {
    const { db } = createDatabase()
    const service = createSettingsModelsService(db)

    const first = service.providers.create({ name: '一' })
    const second = service.providers.create({ name: '二' })

    expect(service.providers.setDefault(second.id)).toMatchObject({ isDefault: true })
    expect(service.providers.setDefault(first.id)).toMatchObject({ isDefault: true })
    const providers = listModelProviders(db)
    expect(providers.filter((row) => row.isDefault).map((row) => row.id)).toEqual([first.id])
    expect(service.providers.setDefault('missing')).toBeNull()

    const a = service.models.create({ providerId: first.id, modelId: 'a' })
    const b = service.models.create({ providerId: first.id, modelId: 'b' })

    expect(service.models.setDefault(b.id)).toMatchObject({ isDefault: true })
    expect(service.models.setDefault(a.id)).toMatchObject({ isDefault: true })
    const models = listProviderModels(db)
    expect(models.filter((row) => row.isDefault).map((row) => row.id)).toEqual([a.id])
    expect(service.models.setDefault('missing')).toBeNull()
  })

  it('updates agent defaults through app settings', () => {
    const { db } = createDatabase()
    const service = createSettingsModelsService(db)

    const updated = service.defaults.update({
      defaultMaxIterations: 20,
      runMaxToolCalls: 50,
    })
    expect(updated).toMatchObject({ defaultMaxIterations: 20, runMaxToolCalls: 50 })

    const patched = service.defaults.update({ contextMaxTokens: 24000 })
    expect(patched).toMatchObject({
      defaultMaxIterations: 20,
      runMaxToolCalls: 50,
      contextMaxTokens: 24000,
    })
    expect(getAppSettings(db).contextMaxTokens).toBe(24000)
  })

  it('updates embedding settings and keeps unrelated fields', () => {
    const { db } = createDatabase()
    const service = createSettingsModelsService(db)

    service.defaults.update({ contextMaxTokens: 16000 })
    const enabled = service.embedding.update({
      enabled: true,
      baseUrl: 'https://embed.example/v1',
      model: 'bge-m3',
    })
    expect(enabled).toMatchObject({
      embeddingEnabled: true,
      embeddingBaseUrl: 'https://embed.example/v1',
      embeddingModel: 'bge-m3',
      contextMaxTokens: 16000,
    })

    const cleared = service.embedding.update({ enabled: false, baseUrl: null })
    expect(cleared).toMatchObject({
      embeddingEnabled: false,
      embeddingBaseUrl: null,
      embeddingModel: 'bge-m3',
    })
    expect(getAppSettings(db).embeddingModel).toBe('bge-m3')
  })
})
