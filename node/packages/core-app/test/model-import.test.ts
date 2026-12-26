import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  getSecret,
  listModelProviders,
  listProviderModels,
  openDatabase,
  readSchemaFile,
  upsertSecret,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import {
  createModelImportService,
  normalizeBaseUrl,
  parseJsonc,
  parseToml,
} from '../src/services/model-import'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-model-import-'))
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

const HOME = '/tmp/ops-agent-import-home'

function files(entries: Record<string, string>) {
  return {
    homeDir: HOME,
    readTextFile: (path: string) => entries[path.slice(HOME.length + 1)] ?? null,
  }
}

const qoderSettings = JSON.stringify({
  providers: {
    'qoder-custom-1': {
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-qoder-secret-abcd',
      protocol: 'openai',
      type: 'openai-compatible',
      model: 'model-one',
      models: [
        {
          model: 'model-one',
          displayName: 'Model One',
          contextWindow: 200000,
          maxOutputTokens: 8192,
          capabilities: { thinking: { supportsEffort: true } },
        },
      ],
    },
  },
})

const workBuddyModels = JSON.stringify([
  {
    id: 'wb-model',
    name: 'WB Model',
    vendor: 'Custom',
    url: 'https://wb.example.com/v1/chat/completions',
    apiKey: 'wb-secret-key',
    supportsToolCall: true,
    supportsReasoning: true,
    maxInputTokens: 128000,
    maxOutputTokens: 8192,
  },
])

const openCodeJsonc = `{
  // comment
  "provider": {
    "oc": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "OC Gateway",
      "options": { "baseURL": "https://oc.example.com/v1", "apiKey": "oc-key" },
      "models": {
        "oc-model": { "name": "OC Model", "limit": { "context": 64000, "output": 4096 } },
      },
    },
  },
  "plugin": ["demo"],
  // trailing comment after the last property
}`

const claudeSettings = JSON.stringify({
  env: {
    ANTHROPIC_BASE_URL: 'https://claude.example.com/anthropic',
    ANTHROPIC_AUTH_TOKEN: 'claude-secret',
    ANTHROPIC_MODEL: 'claude-sonnet-4-5',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku',
  },
})

const codexToml = `
model = "gpt-x"
model_provider = "custom"

[model_providers.custom]
name = "Codex Custom"
base_url = "https://codex.example.com/v1"
env_key = "CUSTOM_KEY"
wire_api = "responses"
`

describe('config parsers', () => {
  it('normalizes base urls per protocol', () => {
    expect(normalizeBaseUrl('https://x.test', 'openai')).toBe('https://x.test/v1')
    expect(normalizeBaseUrl('https://x.test/v1/chat/completions', 'openai')).toBe(
      'https://x.test/v1',
    )
    expect(normalizeBaseUrl('https://x.test/api/anthropic', 'anthropic')).toBe(
      'https://x.test/api/anthropic/v1',
    )
    expect(normalizeBaseUrl('https://x.test/api/anthropic/v1', 'anthropic')).toBe(
      'https://x.test/api/anthropic/v1',
    )
  })

  it('accepts jsonc comments and trailing commas', () => {
    expect(parseJsonc(openCodeJsonc)).toMatchObject({ provider: { oc: { name: 'OC Gateway' } } })
  })

  it('reads codex toml tables, strings and inline tables', () => {
    const parsed = parseToml(codexToml)
    expect(parsed.model).toBe('gpt-x')
    expect(parsed.model_provider).toBe('custom')
    expect(parsed.model_providers).toMatchObject({
      custom: { name: 'Codex Custom', env_key: 'CUSTOM_KEY' },
    })
  })
})

describe('model import scan', () => {
  it('is desktop-only by default', () => {
    const service = createModelImportService(createDatabase(), {
      isDesktop: false,
      ...files({}),
    })
    const result = service.scan()
    expect(result.available).toBe(false)
    expect(result.sources).toEqual([])
  })

  it('groups models by client and never returns plaintext keys', () => {
    const service = createModelImportService(createDatabase(), {
      isDesktop: true,
      env: { CUSTOM_KEY: 'codex-secret' },
      ...files({
        '.qoder/settings.json': qoderSettings,
        '.workbuddy/models.json': workBuddyModels,
        '.config/opencode/opencode.jsonc': openCodeJsonc,
        '.claude/settings.json': claudeSettings,
        '.codex/config.toml': codexToml,
      }),
    })
    const result = service.scan()
    expect(result.available).toBe(true)
    expect(result.sources.map((group) => group.source)).toEqual([
      'qoder',
      'workbuddy',
      'opencode',
      'claude',
      'codex',
    ])
    const firstModel = (source: string) =>
      result.sources.find((group) => group.source === source)?.models[0]
    expect(firstModel('qoder')?.base_url).toBe('https://api.example.com/v1')
    expect(firstModel('qoder')?.api_key_hint).toBe('••••abcd')
    expect(firstModel('qoder')?.model_id).toBe('model-one')
    expect(firstModel('workbuddy')?.base_url).toBe('https://wb.example.com/v1')
    expect(firstModel('opencode')?.provider_name).toBe('OC Gateway')
    expect(firstModel('claude')?.base_url).toBe('https://claude.example.com/anthropic/v1')
    expect(
      result.sources
        .find((group) => group.source === 'claude')
        ?.models.map((model) => model.model_id),
    ).toEqual(['claude-sonnet-4-5', 'claude-haiku'])
    expect(firstModel('codex')?.warnings.join(' ')).toContain('Responses')
    expect(firstModel('codex')?.has_api_key).toBe(true)
    const serialized = JSON.stringify(result)
    for (const secret of [
      'sk-qoder-secret-abcd',
      'wb-secret-key',
      'oc-key',
      'claude-secret',
      'codex-secret',
    ]) {
      expect(serialized).not.toContain(secret)
    }
  })

  it('keeps the same endpoint split per client and warns on key mismatch', () => {
    const sharedQoder = JSON.stringify({
      providers: {
        a: { baseUrl: 'https://shared.test/v1', apiKey: 'key-a', model: 'a' },
      },
    })
    const sharedWorkBuddy = JSON.stringify([
      {
        id: 'b',
        name: 'B',
        vendor: 'Custom',
        url: 'https://shared.test/v1',
        apiKey: 'key-b',
      },
    ])
    const service = createModelImportService(createDatabase(), {
      isDesktop: true,
      ...files({
        '.qoder/settings.json': sharedQoder,
        '.workbuddy/models.json': sharedWorkBuddy,
      }),
    })
    const result = service.scan()
    expect(result.sources).toHaveLength(2)
    const qoder = result.sources.find((group) => group.source === 'qoder')
    const workBuddy = result.sources.find((group) => group.source === 'workbuddy')
    expect(qoder?.models.map((model) => model.model_id)).toEqual(['a'])
    expect(workBuddy?.models.map((model) => model.model_id)).toEqual(['b'])
    expect(qoder?.models[0]?.warnings.join(' ')).toContain('不同 API Key')
    expect(qoder?.models[0]?.id).not.toBe(workBuddy?.models[0]?.id)
  })
})

describe('model import apply', () => {
  it('creates providers and models, stores the key, then skips duplicates', () => {
    const db = createDatabase()
    const service = createModelImportService(db, {
      isDesktop: true,
      ...files({ '.qoder/settings.json': qoderSettings }),
      storeApiKey: (providerId, apiKey) => {
        upsertSecret(db, `secret://model/${providerId}/apiKey`, apiKey)
      },
    })
    const id = service.scan().sources[0]?.models[0]?.id
    expect(id).toBeTruthy()
    const result = service.apply({ ids: [id as string] })
    expect(result.imported_providers).toBe(1)
    expect(result.imported_models).toBe(1)
    expect(result.errors).toEqual([])
    const provider = listModelProviders(db)[0]
    expect(provider).toMatchObject({
      name: 'Qoder · api.example.com',
      baseUrl: 'https://api.example.com/v1',
      protocol: 'openai',
      isDefault: true,
    })
    expect(getSecret(db, `secret://model/${provider?.id}/apiKey`)?.ciphertext).toBe(
      'sk-qoder-secret-abcd',
    )
    const models = listProviderModels(db, provider?.id)
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({
      modelId: 'model-one',
      displayName: 'Model One',
      contextWindow: 200000,
      maxOutputTokens: 8192,
      reasoningMode: 'effort',
    })
    const second = service.apply({ ids: [id as string] })
    expect(second.imported_providers).toBe(0)
    expect(second.imported_models).toBe(0)
    expect(second.skipped_providers).toBe(1)
    expect(second.skipped_models).toBe(1)
  })

  it('imports only the selected models of one client', () => {
    const db = createDatabase()
    const service = createModelImportService(db, {
      isDesktop: true,
      ...files({
        '.qoder/settings.json': JSON.stringify({
          providers: {
            a: {
              baseUrl: 'https://api.example.com/v1',
              apiKey: 'new-key',
              models: [{ model: 'm1' }, { model: 'm2' }, { model: 'm3' }],
            },
          },
        }),
      }),
      storeApiKey: (providerId, apiKey) => {
        upsertSecret(db, `secret://model/${providerId}/apiKey`, apiKey)
      },
    })
    const models = service.scan().sources[0]?.models ?? []
    expect(models.map((model) => model.model_id)).toEqual(['m1', 'm2', 'm3'])
    const picked = models.filter((model) => model.model_id !== 'm2')
    const result = service.apply({ ids: picked.map((model) => model.id) })
    expect(result.imported_models).toBe(2)
    const provider = listModelProviders(db)[0]
    expect(
      listProviderModels(db, provider?.id)
        .map((model) => model.modelId)
        .sort(),
    ).toEqual(['m1', 'm3'])
  })

  it('adds missing models to an already imported endpoint and keeps the existing key', () => {
    const db = createDatabase()
    const service = createModelImportService(db, {
      isDesktop: true,
      ...files({
        '.qoder/settings.json': JSON.stringify({
          providers: {
            a: {
              baseUrl: 'https://api.example.com/v1',
              apiKey: 'new-key',
              models: [{ model: 'm1' }, { model: 'm2' }],
            },
          },
        }),
      }),
      storeApiKey: (providerId, apiKey) => {
        upsertSecret(db, `secret://model/${providerId}/apiKey`, apiKey)
      },
    })
    const ids = (service.scan().sources[0]?.models ?? []).map((model) => model.id)
    service.apply({ ids })
    const provider = listModelProviders(db)[0]
    const again = service.apply({ ids })
    expect(again.imported_models).toBe(0)
    expect(again.skipped_models).toBe(2)
    expect(again.candidates[0]?.warnings.join(' ')).toContain('保留现有 API Key')
    expect(getSecret(db, `secret://model/${provider?.id}/apiKey`)?.ciphertext).toBe('new-key')
  })
})
