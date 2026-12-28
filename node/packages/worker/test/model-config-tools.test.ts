import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  applySchema,
  createAgent,
  getSecret,
  listAgents,
  openDatabase,
  publishAgent,
  appState,
} from '@ops-agent/core-db'
import { seedBuiltinExperts } from '@ops-agent/core-app'
import { describe, expect, it } from 'vitest'

import { buildModelConfigTools } from '../src/model-config-tools'

const SCHEMA_PATH = resolve(import.meta.dirname, '../../../../contracts/schema.sql')

function createTestDb() {
  const handle = openDatabase(':memory:')
  applySchema(handle.sqlite, readFileSync(SCHEMA_PATH, 'utf8'))
  return handle
}

describe('buildModelConfigTools', () => {
  it('lists, upserts (with encrypted API key), and masks key without echoing plaintext', async () => {
    const { db, sqlite } = createTestDb()
    try {
      const tools = buildModelConfigTools(db, {
        encrypt: (plain) => `enc:${plain}`,
        decrypt: (cipher) => cipher.replace(/^enc:/, ''),
      })

      const emptyRes = JSON.parse(await tools.execute.model_provider_list!({}))
      expect(emptyRes.ok).toBe(true)
      expect(emptyRes.count).toBe(0)

      const upsertRaw = await tools.execute.model_provider_upsert!({
        name: '国产模型',
        base_url: 'https://sub.example.com/v1/',
        protocol: 'openai',
        api_key: 'gx-secret-key-90ef',
        models: ['deepseek-v4', { model_id: 'qwen3-27b', display_name: 'Qwen3 27B' }],
        set_as_default: true,
      })
      expect(upsertRaw).not.toContain('gx-secret-key-90ef')
      const upsertRes = JSON.parse(upsertRaw)
      expect(upsertRes.ok).toBe(true)
      expect(upsertRes.action).toBe('created')
      expect(upsertRes.provider).toMatchObject({
        name: '国产模型',
        base_url: 'https://sub.example.com/v1',
        protocol: 'openai',
        is_default: true,
        has_api_key: true,
        api_key_saved: true,
        api_key_masked: '****90ef',
      })
      expect(upsertRes.models).toHaveLength(2)

      const storedSecret = getSecret(db, `secret://model/${upsertRes.provider.id}/apiKey`)
      expect(storedSecret?.ciphertext).toBe('enc:gx-secret-key-90ef')

      const listRes = JSON.parse(await tools.execute.model_provider_list!({ query: '国产' }))
      expect(listRes.ok).toBe(true)
      expect(listRes.count).toBe(1)
      expect(
        listRes.providers[0].models.map((m: { model_id: string }) => m.model_id).sort(),
      ).toEqual(['deepseek-v4', 'qwen3-27b'])

      // 删除单个模型条目
      const delOne = JSON.parse(
        await tools.execute.model_provider_delete!({
          provider_id: upsertRes.provider.id,
          model_ids: ['qwen3-27b'],
        }),
      )
      expect(delOne).toMatchObject({
        ok: true,
        action: 'deleted_models',
        remaining_count: 1,
      })
      const afterOne = JSON.parse(await tools.execute.model_provider_list!({}))
      expect(afterOne.providers[0].models).toHaveLength(1)

      // 删除整个模型服务及其加密密钥
      const delAll = JSON.parse(
        await tools.execute.model_provider_delete!({
          provider_id: upsertRes.provider.id,
        }),
      )
      expect(delAll).toMatchObject({
        ok: true,
        action: 'deleted_provider',
        deleted_model_count: 1,
      })
      expect(getSecret(db, `secret://model/${upsertRes.provider.id}/apiKey`)).toBeNull()
      const afterAll = JSON.parse(await tools.execute.model_provider_list!({}))
      expect(afterAll.count).toBe(0)
    } finally {
      sqlite.close()
    }
  })

  it('requires approval for write tool and keeps read tools read-only', () => {
    const { db, sqlite } = createTestDb()
    try {
      const tools = buildModelConfigTools(db)
      const byName = new Map(tools.definitions.map((item) => [item.name, item]))
      expect(byName.get('model_provider_list')).toMatchObject({
        read_only: true,
        requires_approval: false,
      })
      expect(byName.get('model_provider_probe')).toMatchObject({
        read_only: true,
        requires_approval: false,
      })
      expect(byName.get('model_provider_upsert')).toMatchObject({
        read_only: false,
        requires_approval: true,
        always_ask: false,
      })
      expect(byName.get('model_provider_test')).toMatchObject({
        read_only: true,
        requires_approval: false,
      })
      expect(byName.get('model_provider_delete')).toMatchObject({
        read_only: false,
        destructive: true,
        requires_approval: true,
        always_ask: false,
      })
    } finally {
      sqlite.close()
    }
  })
})

describe('seedBuiltinExperts catalog split migration', () => {
  it('seeds both 连接配置专家 and 模型配置专家 on fresh DB', () => {
    const { db, sqlite } = createTestDb()
    try {
      const created = seedBuiltinExperts(db)
      expect(created).toBeGreaterThanOrEqual(2)
      const names = listAgents(db).map((a) => a.name)
      expect(names).toContain('连接配置专家')
      expect(names).toContain('模型配置专家')
      expect(names).not.toContain('配置助手')
    } finally {
      sqlite.close()
    }
  })

  it('upgrades existing seeded DB: adds 模型配置专家 and renames unmodified 配置助手', () => {
    const { db, sqlite } = createTestDb()
    try {
      const legacy = createAgent(db, {
        name: '配置助手',
        description: '旧描述',
        draftConfig: { catalog_key: 'config-assistant', tools: ['config_list'] },
      })
      publishAgent(db, legacy.id)
      db.insert(appState).values({ key: 'experts_seeded', valueJson: true }).run()

      const created = seedBuiltinExperts(db)
      expect(created).toBe(1)
      const agents = listAgents(db)
      expect(agents.find((a) => a.id === legacy.id)?.name).toBe('连接配置专家')
      expect(agents.some((a) => a.name === '模型配置专家')).toBe(true)

      // 再次调用幂等，不重复创建
      expect(seedBuiltinExperts(db)).toBe(0)
    } finally {
      sqlite.close()
    }
  })

  it('upgrades existing 连接配置专家 prompt to support updates', () => {
    const { db, sqlite } = createTestDb()
    try {
      const legacy = createAgent(db, {
        name: '连接配置专家',
        description: '旧描述',
        draftConfig: {
          catalog_key: 'config-assistant',
          base_prompt: '旧提示词：第一版只支持新建；修改、删除和凭据轮换引导用户去设置页操作。',
          tools: ['config_list', 'config_plan', 'config_apply'],
        },
      })
      publishAgent(db, legacy.id)
      for (const key of [
        'experts_seeded',
        'experts_model_split_v1',
        'experts_model_delete_tool_v1',
      ]) {
        db.insert(appState).values({ key, valueJson: true }).run()
      }

      seedBuiltinExperts(db)
      const updated = listAgents(db).find((agent) => agent.id === legacy.id)
      const draft = (updated?.draftConfig ?? {}) as Record<string, unknown>
      expect(String(draft.base_prompt)).toContain('update_')
      expect(String(draft.base_prompt)).not.toContain('第一版只支持新建')
    } finally {
      sqlite.close()
    }
  })
})
