import { appState, createAgent, listAgents, publishAgent, sqliteNow } from '@ops-agent/core-db'
import type { OpsDatabase } from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import experts from '../../../../../contracts/experts.json'

/**
 * 首次启动播种内置专家（与 Python seed_experts 对齐）：
 * 标记写入 app_state，用户删除后不会复活。
 */

interface ExpertEntry {
  key: string
  name: string
  description: string
  draft_config: Record<string, unknown>
}

const CATALOG = experts as ExpertEntry[]

function seeded(db: OpsDatabase): boolean {
  const row = db.select().from(appState).where(eq(appState.key, 'experts_seeded')).get()
  if (!row) return false
  const value = row.valueJson as unknown
  return (
    value === true ||
    value === 'true' ||
    Boolean(value && typeof value === 'object' && (value as { value?: unknown }).value === true)
  )
}

export function seedBuiltinExperts(db: OpsDatabase): number {
  if (seeded(db)) return 0
  const existing = new Set(
    listAgents(db)
      .map((agent) =>
        String((agent.draftConfig as Record<string, unknown> | null)?.catalog_key ?? ''),
      )
      .filter(Boolean),
  )
  let created = 0
  for (const expert of CATALOG) {
    if (existing.has(expert.key)) continue
    const agent = createAgent(db, {
      name: expert.name,
      description: expert.description,
      draftConfig: expert.draft_config,
    })
    publishAgent(db, agent.id)
    created += 1
  }
  const value = true
  const current = db.select().from(appState).where(eq(appState.key, 'experts_seeded')).get()
  if (current) {
    db.update(appState)
      .set({ valueJson: value, updatedAt: sqliteNow() })
      .where(eq(appState.key, 'experts_seeded'))
      .run()
  } else {
    db.insert(appState)
      .values({ key: 'experts_seeded', valueJson: value, updatedAt: sqliteNow() })
      .run()
  }
  return created
}
