import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

import {
  applySchema,
  listProviderModels,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { createRpcGateway } from '@ops-agent/rpc'

import { registerSettingsRoutes } from '../src/routes/settings'
import { createRpcServices } from '../src/rpc-registry'
import { HttpError } from '../src/views'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const apps: FastifyInstance[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-settings-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

function buildTestApp(db: DatabaseHandle['db']): FastifyInstance {
  const app = Fastify({ logger: false })
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send({ detail: error.message })
    }
    const statusCode =
      typeof (error as { statusCode?: unknown }).statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : 500
    return reply.code(statusCode).send({
      detail: statusCode >= 500 ? 'Internal Server Error' : String((error as Error).message),
    })
  })
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ detail: 'Not Found' }))
  registerSettingsRoutes(app, db)
  apps.push(app)
  return app
}

function setup(): { db: DatabaseHandle['db']; app: FastifyInstance } {
  const { db } = createDatabase()
  return { db, app: buildTestApp(db) }
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function createProvider(app: FastifyInstance, payload: Record<string, unknown> = {}) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/settings/model-providers',
    payload: { name: '主模型', base_url: 'https://api.example.com/v1', ...payload },
  })
  expect(response.statusCode).toBe(201)
  return response.json() as Record<string, any>
}

describe('app settings', () => {
  it('returns the default settings when nothing is persisted', async () => {
    const { app } = setup()
    const response = await app.inject({ method: 'GET', url: '/api/settings/app' })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      id: 'default',
      default_max_iterations: 100,
      default_system_prompt: null,
      approval_ttl_minutes: 30,
      context_max_tokens: 12000,
      context_ref_retention_days: 30,
      run_max_total_tokens: 200000,
      run_max_active_seconds: 0,
      run_max_tool_calls: 0,
      run_max_cost_usd: 0,
      embedding_enabled: false,
      embedding_base_url: null,
      embedding_model: null,
      updated_at: '1970-01-01T00:00:00+00:00',
    })
  })

  it('updates settings and echoes the merged values', async () => {
    const { app } = setup()
    const updated = await app.inject({
      method: 'PUT',
      url: '/api/settings/app',
      payload: {
        default_max_iterations: 24,
        approval_ttl_minutes: 90,
        run_max_cost_usd: 2.5,
        embedding_enabled: true,
        embedding_model: 'text-embedding-3-small',
      },
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json()).toMatchObject({
      id: 'default',
      default_max_iterations: 24,
      approval_ttl_minutes: 90,
      run_max_cost_usd: 2.5,
      embedding_enabled: true,
      embedding_model: 'text-embedding-3-small',
      context_max_tokens: 12000,
    })
    expect(updated.json().updated_at).not.toBe('1970-01-01T00:00:00+00:00')

    const reread = await app.inject({ method: 'GET', url: '/api/settings/app' })
    expect(reread.json()).toMatchObject({ default_max_iterations: 24 })
  })

  it('rejects out-of-range setting values with 422 and a detail field', async () => {
    const { app } = setup()
    const response = await app.inject({
      method: 'PUT',
      url: '/api/settings/app',
      payload: { default_max_iterations: 0 },
    })
    expect(response.statusCode).toBe(422)
    expect(typeof response.json().detail).toBe('string')
  })
})

describe('model providers', () => {
  it('creates a provider with defaults and echoes submitted fields', async () => {
    const provider = await createProvider(setup().app, {
      model: 'gpt-4o',
      context_window: 64000,
      supports_tool_list_change: true,
    })
    expect(provider).toMatchObject({
      name: '主模型',
      base_url: 'https://api.example.com/v1',
      protocol: 'openai',
      model: 'gpt-4o',
      context_window: 64000,
      max_output_tokens: 4096,
      context_budget_tokens: 0,
      context_source: 'default',
      supports_tool_list_change: true,
      proxy_mode: 'inherit',
      is_default: false,
      enabled: true,
    })
    expect(provider.id).toMatch(/[0-9a-f-]{36}/)
    expect(provider.created_at).toMatch(/\+00:00$/)
  })

  it('lists providers created through the api', async () => {
    const { app } = setup()
    const first = await createProvider(app, { name: 'A' })
    const second = await createProvider(app, { name: 'B' })
    const response = await app.inject({ method: 'GET', url: '/api/settings/model-providers' })
    expect(response.statusCode).toBe(200)
    const ids = response.json().map((item: { id: string }) => item.id)
    expect(ids).toHaveLength(2)
    expect(ids).toEqual(expect.arrayContaining([first.id, second.id]))
  })

  it('patches a provider without clobbering untouched fields', async () => {
    const { app } = setup()
    const provider = await createProvider(app, { protocol: 'anthropic', model: 'claude-3' })
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/settings/model-providers/${provider.id}`,
      payload: { name: '改名模型', enabled: false },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      id: provider.id,
      name: '改名模型',
      protocol: 'anthropic',
      model: 'claude-3',
      enabled: false,
    })
  })

  it('persists per-provider proxy mode through REST and RPC', async () => {
    const { db, app } = setup()
    const provider = await createProvider(app, { proxy_mode: 'direct' })
    expect(provider.proxy_mode).toBe('direct')

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/settings/model-providers/${provider.id}`,
      payload: { proxy_mode: 'proxy' },
    })
    expect(patched.statusCode).toBe(200)
    expect(patched.json().proxy_mode).toBe('proxy')

    const reset = await app.inject({
      method: 'PATCH',
      url: `/api/settings/model-providers/${provider.id}`,
      payload: { proxy_mode: 'inherit' },
    })
    expect(reset.statusCode).toBe(200)
    expect(reset.json().proxy_mode).toBe('inherit')

    const listed = await app.inject({ method: 'GET', url: '/api/settings/model-providers' })
    expect(
      listed.json().find((item: { id: string }) => item.id === provider.id),
    ).toMatchObject({ proxy_mode: 'inherit' })

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/settings/model-providers',
      payload: {
        name: '非法代理模式',
        base_url: 'https://invalid.example.com/v1',
        proxy_mode: 'bogus',
      },
    })
    expect(invalid.statusCode).toBe(422)

    const gateway = createRpcGateway({ services: createRpcServices(db) })
    const rpcCreated = (await gateway.invoke('settings.model-providers.create', {
      name: 'RPC 模型',
      base_url: 'https://rpc.example.com/v1',
      protocol: 'openai',
      proxy_mode: 'direct',
    })) as Record<string, any>
    expect(rpcCreated).toMatchObject({
      name: 'RPC 模型',
      base_url: 'https://rpc.example.com/v1',
      proxy_mode: 'direct',
    })

    const rpcUpdated = (await gateway.invoke('settings.model-providers.update', {
      provider_id: rpcCreated.id,
      proxy_mode: 'proxy',
    })) as Record<string, any>
    expect(rpcUpdated).toMatchObject({ id: rpcCreated.id, proxy_mode: 'proxy' })
  })

  it('returns 404 when patching an unknown provider', async () => {
    const { app } = setup()
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/settings/model-providers/missing',
      payload: { name: 'x' },
    })
    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ detail: '模型服务不存在' })
  })

  it('deletes a provider and its models', async () => {
    const { db, app } = setup()
    const provider = await createProvider(app)
    const model = await app.inject({
      method: 'POST',
      url: `/api/settings/model-providers/${provider.id}/models`,
      payload: { model_id: 'gpt-4o-mini' },
    })
    expect(model.statusCode).toBe(201)
    expect(listProviderModels(db, provider.id)).toHaveLength(1)

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/settings/model-providers/${provider.id}`,
    })
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json()).toEqual({ id: provider.id, deleted: true })
    expect(listProviderModels(db, provider.id)).toHaveLength(0)
  })

  it('returns 404 when deleting an unknown provider', async () => {
    const { app } = setup()
    const response = await app.inject({
      method: 'DELETE',
      url: '/api/settings/model-providers/missing',
    })
    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ detail: '模型服务不存在' })
  })

  it('rejects providers without a name or with a bad protocol', async () => {
    const { app } = setup()
    const missingName = await app.inject({
      method: 'POST',
      url: '/api/settings/model-providers',
      payload: { base_url: 'https://api.example.com/v1' },
    })
    expect(missingName.statusCode).toBe(422)

    const badProtocol = await app.inject({
      method: 'POST',
      url: '/api/settings/model-providers',
      payload: { name: 'x', base_url: 'https://api.example.com/v1', protocol: 'grpc' },
    })
    expect(badProtocol.statusCode).toBe(422)
    expect(typeof badProtocol.json().detail).toBe('string')
  })
})

describe('provider models', () => {
  async function setupProvider() {
    const context = setup()
    const provider = await createProvider(context.app)
    return { ...context, provider }
  }

  it('creates models and lists them under the provider', async () => {
    const { app, provider } = await setupProvider()
    const created = await app.inject({
      method: 'POST',
      url: `/api/settings/model-providers/${provider.id}/models`,
      payload: {
        model_id: 'gpt-4o-mini',
        display_name: 'Mini',
        context_window: 128000,
        reasoning_mode: 'effort',
        supports_tools: true,
      },
    })
    expect(created.statusCode).toBe(201)
    expect(created.json()).toMatchObject({
      provider_id: provider.id,
      model_id: 'gpt-4o-mini',
      display_name: 'Mini',
      protocol: 'openai',
      context_window: 128000,
      context_source: 'default',
      reasoning_mode: 'effort',
      supports_tools: true,
      enabled: true,
      is_default: false,
    })

    const listed = await app.inject({
      method: 'GET',
      url: `/api/settings/model-providers/${provider.id}/models`,
    })
    expect(listed.statusCode).toBe(200)
    expect(listed.json()).toHaveLength(1)
    expect(listed.json()[0].model_id).toBe('gpt-4o-mini')
  })

  it('returns 409 when the same model id is added twice to a provider', async () => {
    const { app, provider } = await setupProvider()
    const first = await app.inject({
      method: 'POST',
      url: `/api/settings/model-providers/${provider.id}/models`,
      payload: { model_id: 'gpt-4o' },
    })
    expect(first.statusCode).toBe(201)

    const duplicate = await app.inject({
      method: 'POST',
      url: `/api/settings/model-providers/${provider.id}/models`,
      payload: { model_id: 'gpt-4o' },
    })
    expect(duplicate.statusCode).toBe(409)
    expect(duplicate.json()).toEqual({ detail: '该模型已存在于当前模型服务' })
  })

  it('returns 404 when adding a model to an unknown provider', async () => {
    const { app } = setup()
    const response = await app.inject({
      method: 'POST',
      url: '/api/settings/model-providers/missing/models',
      payload: { model_id: 'gpt-4o' },
    })
    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ detail: '模型服务不存在' })
  })

  it('rejects a model payload without model_id', async () => {
    const { app, provider } = await setupProvider()
    const response = await app.inject({
      method: 'POST',
      url: `/api/settings/model-providers/${provider.id}/models`,
      payload: { display_name: '无 id' },
    })
    expect(response.statusCode).toBe(422)
    expect(typeof response.json().detail).toBe('string')
  })

  it('deletes a model by row id and reports missing models', async () => {
    const { app, provider } = await setupProvider()
    const created = await app.inject({
      method: 'POST',
      url: `/api/settings/model-providers/${provider.id}/models`,
      payload: { model_id: 'gpt-4o' },
    })
    const model = created.json()

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/settings/model-providers/${provider.id}/models/${model.id}`,
    })
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json()).toEqual({ id: model.id, deleted: true })

    const again = await app.inject({
      method: 'DELETE',
      url: `/api/settings/model-providers/${provider.id}/models/${model.id}`,
    })
    expect(again.statusCode).toBe(404)
    expect(again.json()).toEqual({ detail: '模型不存在' })
  })

  it('deletes a model addressed by its model_id', async () => {
    const { app, provider } = await setupProvider()
    await app.inject({
      method: 'POST',
      url: `/api/settings/model-providers/${provider.id}/models`,
      payload: { model_id: 'gpt-4o' },
    })
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/settings/model-providers/${provider.id}/models/gpt-4o`,
    })
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json().deleted).toBe(true)
  })

  it('returns 404 for models of an unknown provider', async () => {
    const { app } = setup()
    const listed = await app.inject({
      method: 'GET',
      url: '/api/settings/model-providers/missing/models',
    })
    expect(listed.statusCode).toBe(404)
    const deleted = await app.inject({
      method: 'DELETE',
      url: '/api/settings/model-providers/missing/models/m-1',
    })
    expect(deleted.statusCode).toBe(404)
  })
})
