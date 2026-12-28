import {
  appState,
  createAgent,
  listAgents,
  publishAgent,
  sqliteNow,
  updateAgent,
} from '@ops-agent/core-db'
import type { OpsDatabase } from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import experts from '../../../../../contracts/experts.json'

/**
 * 首次启动播种内置专家（与 Python seed_experts 对齐）：
 * 标记写入 app_state，用户删除后不会复活。
 * 同时对已播种的旧库执行一次性目录升级：补充「模型配置专家」，并将未改名的「配置助手」升级为「连接配置专家」。
 */

interface ExpertEntry {
  key: string
  name: string
  description: string
  draft_config: Record<string, unknown>
}

const CATALOG = experts as ExpertEntry[]
const MODEL_SPLIT_STATE_KEY = 'experts_model_split_v1'
const MODEL_DELETE_TOOL_STATE_KEY = 'experts_model_delete_tool_v1'
const CONFIG_UPDATE_STATE_KEY = 'experts_config_update_v1'

function flagEnabled(db: OpsDatabase, key: string): boolean {
  const row = db.select().from(appState).where(eq(appState.key, key)).get()
  if (!row) return false
  const value = row.valueJson as unknown
  return (
    value === true ||
    value === 'true' ||
    Boolean(value && typeof value === 'object' && (value as { value?: unknown }).value === true)
  )
}

function setFlag(db: OpsDatabase, key: string): void {
  const current = db.select().from(appState).where(eq(appState.key, key)).get()
  if (current) {
    db.update(appState)
      .set({ valueJson: true, updatedAt: sqliteNow() })
      .where(eq(appState.key, key))
      .run()
  } else {
    db.insert(appState).values({ key, valueJson: true, updatedAt: sqliteNow() }).run()
  }
}

export function seedBuiltinExperts(db: OpsDatabase): number {
  const initialSeeded = flagEnabled(db, 'experts_seeded')
  const agents = listAgents(db)
  const byCatalogKey = new Map(
    agents
      .map((agent) => [
        String((agent.draftConfig as Record<string, unknown> | null)?.catalog_key ?? ''),
        agent,
      ] as const)
      .filter(([key]) => Boolean(key)),
  )

  let created = 0
  if (!initialSeeded) {
    for (const expert of CATALOG) {
      if (byCatalogKey.has(expert.key)) continue
      const agent = createAgent(db, {
        name: expert.name,
        description: expert.description,
        draftConfig: expert.draft_config,
      })
      publishAgent(db, agent.id)
      byCatalogKey.set(expert.key, agent)
      created += 1
    }
    setFlag(db, 'experts_seeded')
    setFlag(db, MODEL_SPLIT_STATE_KEY)
    setFlag(db, MODEL_DELETE_TOOL_STATE_KEY)
    setFlag(db, CONFIG_UPDATE_STATE_KEY)
    return created
  }

  // 老库增量迁移：补种「模型配置专家」并把未修改的旧「配置助手」重命名为「连接配置专家」
  if (!flagEnabled(db, MODEL_SPLIT_STATE_KEY)) {
    const modelExpert = CATALOG.find((item) => item.key === 'model-config-assistant')
    if (modelExpert && !byCatalogKey.has(modelExpert.key)) {
      const agent = createAgent(db, {
        name: modelExpert.name,
        description: modelExpert.description,
        draftConfig: modelExpert.draft_config,
      })
      publishAgent(db, agent.id)
      byCatalogKey.set(modelExpert.key, agent)
      created += 1
    }

    const connCatalog = CATALOG.find((item) => item.key === 'config-assistant')
    const existingConn = byCatalogKey.get('config-assistant')
    if (connCatalog && existingConn && existingConn.name === '配置助手') {
      updateAgent(db, existingConn.id, {
        name: connCatalog.name,
        description: connCatalog.description,
        draftConfig: connCatalog.draft_config,
      })
      publishAgent(db, existingConn.id)
    }

    setFlag(db, MODEL_SPLIT_STATE_KEY)
  }

  // 为已存在的内置「模型配置专家」补齐 model_provider_delete 工具并重新发布版本
  if (!flagEnabled(db, MODEL_DELETE_TOOL_STATE_KEY)) {
    const modelCatalog = CATALOG.find((item) => item.key === 'model-config-assistant')
    const existingModel = byCatalogKey.get('model-config-assistant')
    if (modelCatalog && existingModel) {
      const draft = (existingModel.draftConfig ?? {}) as Record<string, unknown>
      const currentTools = Array.isArray(draft.tools) ? draft.tools.map(String) : []
      if (!currentTools.includes('model_provider_delete')) {
        updateAgent(db, existingModel.id, {
          description: modelCatalog.description,
          draftConfig: {
            ...draft,
            ...modelCatalog.draft_config,
            tools: [...new Set([...currentTools, 'model_provider_delete'])],
          },
        })
        publishAgent(db, existingModel.id)
      }
    }
    setFlag(db, MODEL_DELETE_TOOL_STATE_KEY)
  }

  // 内置「连接配置专家」升级为支持修改已有配置；仅替换仍为旧版内置提示词的专家，保留用户自定义。
  if (!flagEnabled(db, CONFIG_UPDATE_STATE_KEY)) {
    const connCatalog = CATALOG.find((item) => item.key === 'config-assistant')
    const existingConn = byCatalogKey.get('config-assistant')
    if (connCatalog && existingConn) {
      const draft = (existingConn.draftConfig ?? {}) as Record<string, unknown>
      const prompt = typeof draft.base_prompt === 'string' ? draft.base_prompt : ''
      if (prompt.includes('第一版只支持新建')) {
        updateAgent(db, existingConn.id, {
          description: connCatalog.description,
          draftConfig: { ...draft, ...connCatalog.draft_config },
        })
        publishAgent(db, existingConn.id)
      }
    }
    setFlag(db, CONFIG_UPDATE_STATE_KEY)
  }

  return created
}
