import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  openDatabase,
  readSchemaFile,
  upsertModelProvider,
  upsertProviderModel,
  upsertSecret,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { createModelConnectivityService, fetchModels } from '@ops-agent/core-app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const servers: Server[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-model-conn-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

async function mockServer(routes: Record<string, (body: unknown) => unknown>): Promise<string> {
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      const url = request.url ?? ''
      const key = Object.keys(routes).find((path) => url === path || url.endsWith(path))
      if (!key) {
        response.writeHead(404).end()
        return
      }
      const body = raw ? JSON.parse(raw) : null
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(routes[key]!(body)))
    })
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mock server 启动失败')
  return `http://127.0.0.1:${address.port}`
}

afterEach(async () => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))),
  )
})

describe('fetchModels', () => {
  it('falls back to /v1 and normalizes capability fields', async () => {
    const base = await mockServer({
      '/v1/models': () => ({
        data: [
          { id: 'demo-large', max_model_len: 131072, max_output_tokens: 8192, owned_by: 'demo' },
          { id: 'demo-small' },
        ],
      }),
    })
    const result = await fetchModels({ baseUrl: base, apiKey: 'k' })
    expect(result.base_url).toBe(`${base}/v1`)
    expect(result.models[0]).toMatchObject({
      id: 'demo-large',
      context_window: 131072,
      max_output_tokens: 8192,
      context_source: 'detected',
    })
    expect(result.models[1]?.context_source).toBe('default')
  })

  it('reports auth failures without falling through', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(401).end()
    })
    servers.push(server)
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
    const port = (server.address() as { port: number }).port
    await expect(
      fetchModels({ baseUrl: `http://127.0.0.1:${port}`, apiKey: 'bad' }),
    ).rejects.toThrow(/认证失败/)
  })
})

describe('model connectivity service', () => {
  it('lists fetched models with already_added markers', async () => {
    const db = createDatabase()
    const base = await mockServer({
      '/v1/models': () => ({ data: [{ id: 'demo-large' }, { id: 'demo-small' }] }),
    })
    const provider = upsertModelProvider(db, { name: 'Demo', baseUrl: base, protocol: 'openai' })
    upsertProviderModel(db, { providerId: provider.id, modelId: 'demo-large', displayName: 'Demo' })
    upsertSecret(db, `secret://model/${provider.id}/apiKey`, 'sk-test')
    const service = createModelConnectivityService(db, { decrypt: (value) => value })
    const result = (await service['settings.model-providers.models'].fetch({
      provider_id: provider.id,
    })) as { base_url: string; models: Array<{ id: string; already_added: boolean }> }
    expect(result.base_url).toBe(`${base}/v1`)
    expect(result.models.find((model) => model.id === 'demo-large')?.already_added).toBe(true)
    expect(result.models.find((model) => model.id === 'demo-small')?.already_added).toBe(false)
  })

  it('tests chat connectivity against an OpenAI-compatible endpoint', async () => {
    const db = createDatabase()
    const base = await mockServer({
      '/v1/chat/completions': () => ({ choices: [{ message: { content: 'OK' } }] }),
    })
    const provider = upsertModelProvider(db, {
      name: 'Demo',
      baseUrl: `${base}/v1`,
      protocol: 'openai',
    })
    const entry = upsertProviderModel(db, {
      providerId: provider.id,
      modelId: 'demo-large',
      displayName: 'Demo',
    })
    upsertSecret(db, `secret://model/${provider.id}/apiKey`, 'sk-test')
    const service = createModelConnectivityService(db, { decrypt: (value) => value })
    const result = (await service['settings.model-providers'].test({
      provider_id: provider.id,
    })) as { chat: { ok: boolean; reply?: string } }
    expect(result.chat).toMatchObject({ ok: true, reply: 'OK' })
    const entryResult = (await service['settings.model-entries'].test({
      entry_id: entry.id,
    })) as { ok: boolean }
    expect(entryResult.ok).toBe(true)
  })

  it('reports provider proxy resolution in connectivity results', async () => {
    const db = createDatabase()
    const base = await mockServer({
      '/v1/chat/completions': () => ({ choices: [{ message: { content: 'OK' } }] }),
    })
    const provider = upsertModelProvider(db, {
      name: 'Direct',
      baseUrl: `${base}/v1`,
      protocol: 'openai',
      proxyMode: 'direct',
    })
    upsertProviderModel(db, {
      providerId: provider.id,
      modelId: 'demo-large',
      displayName: 'Demo',
    })
    upsertSecret(db, `secret://model/${provider.id}/apiKey`, 'sk-test')
    const service = createModelConnectivityService(db, { decrypt: (value) => value })
    const result = (await service['settings.model-providers'].test({
      provider_id: provider.id,
    })) as {
      chat: { ok: boolean }
      proxy: { mode: string; bypassed: boolean; effective_proxy: string | null; reason: string }
    }
    expect(result.chat.ok).toBe(true)
    expect(result.proxy).toMatchObject({
      mode: 'direct',
      bypassed: true,
      effective_proxy: null,
      reason: 'provider_direct',
    })
  })

  it('reports embedding dimension and mismatch warning', async () => {
    const db = createDatabase()
    const base = await mockServer({
      '/embeddings': () => ({ data: [{ embedding: new Array(8).fill(0.1) }] }),
    })
    const service = createModelConnectivityService(db, { decrypt: (value) => value })
    const result = (await service['settings.embedding'].test({
      base_url: base,
      model: 'embed-demo',
      api_key: 'sk-test',
    })) as { ok: boolean; dimension: number; warning: string | null }
    expect(result.ok).toBe(true)
    expect(result.dimension).toBe(8)
    expect(result.warning).toContain('维度 8')
  })
})
