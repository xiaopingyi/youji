import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  getProviderModel,
  openDatabase,
  readSchemaFile,
  upsertModelProvider,
  upsertProviderModel,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { createRpcGateway } from '@ops-agent/rpc'

import { createRpcServices } from '../src/rpc-registry'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-model-entries-rpc-'))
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

describe('settings.model-entries RPC', () => {
  it('把 REST 桥的蛇形字段写入模型条目', async () => {
    const { db } = setup()
    const provider = upsertModelProvider(db, {
      name: 'rhythm',
      baseUrl: 'https://rhythm.example/v1',
      model: 'deepseek-v4.1-flash-1017',
    })
    const entry = upsertProviderModel(db, {
      providerId: provider.id,
      modelId: 'deepseek-v4.1-flash-1017',
    })
    const gateway = createRpcGateway({ services: createRpcServices(db) })

    await gateway.invoke('settings.model-entries.update', {
      entry_id: entry.id,
      reasoning_mode: 'effort',
      reasoning_effort: 'medium',
      context_budget_tokens: 20000,
      extra_body: { enable_thinking: true },
    })

    const saved = getProviderModel(db, entry.id)
    expect(saved?.reasoningMode).toBe('effort')
    expect(saved?.reasoningEffort).toBe('medium')
    expect(saved?.contextBudgetTokens).toBe(20000)
    expect(saved?.extraBodyJson).toBe(JSON.stringify({ enable_thinking: true }))
  })

  it('条目不存在时返回 not_found', async () => {
    const { db } = setup()
    const gateway = createRpcGateway({ services: createRpcServices(db) })
    await expect(
      gateway.invoke('settings.model-entries.update', { entry_id: 'missing', enabled: false }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })
})
