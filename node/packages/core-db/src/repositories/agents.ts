import { randomUUID } from 'node:crypto'
import { asc, desc, eq } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { agentVersions, agents } from '../schema.generated'
import { getLibraryItem, latestLibraryVersion } from './library'
import { sqliteNow } from './runs'

export type AgentRow = typeof agents.$inferSelect
export type AgentVersionRow = typeof agentVersions.$inferSelect

export interface AgentInput {
  name: string
  description?: string | null
  draftConfig?: Record<string, unknown> | null
}

export function listAgents(db: OpsDatabase): AgentRow[] {
  return db.select().from(agents).orderBy(desc(agents.createdAt)).all() as AgentRow[]
}

export function getAgent(db: OpsDatabase, id: string): AgentRow | null {
  return (db.select().from(agents).where(eq(agents.id, id)).get() as AgentRow | undefined) ?? null
}

export function createAgent(db: OpsDatabase, input: AgentInput): AgentRow {
  const id = randomUUID()
  db.insert(agents)
    .values({
      id,
      name: input.name,
      description: input.description ?? null,
      draftConfig: input.draftConfig ?? {},
      updatedAt: sqliteNow(),
    })
    .run()
  return getAgent(db, id) as AgentRow
}

export function updateAgent(
  db: OpsDatabase,
  id: string,
  patch: Partial<AgentInput>,
): AgentRow | null {
  const existing = getAgent(db, id)
  if (!existing) return null
  db.update(agents)
    .set({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.draftConfig !== undefined ? { draftConfig: patch.draftConfig ?? {} } : {}),
      updatedAt: sqliteNow(),
    })
    .where(eq(agents.id, id))
    .run()
  return getAgent(db, id)
}

export function deleteAgent(db: OpsDatabase, id: string): boolean {
  return db.delete(agents).where(eq(agents.id, id)).run().changes > 0
}

export function listAgentVersions(db: OpsDatabase, agentId: string): AgentVersionRow[] {
  return db
    .select()
    .from(agentVersions)
    .where(eq(agentVersions.agentId, agentId))
    .orderBy(desc(agentVersions.version))
    .all() as AgentVersionRow[]
}

export function getAgentVersion(db: OpsDatabase, versionId: string): AgentVersionRow | null {
  return (
    (db.select().from(agentVersions).where(eq(agentVersions.id, versionId)).get() as
      AgentVersionRow | undefined) ?? null
  )
}

const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,128}$/
const DEFAULT_MAX_ITERATIONS = 12

/**
 * 发布时合成系统提示词与 Skill 文本（对齐 Python core/workshop.py）。
 * 引用的提示词/Skill 必须有已发布版本，否则拒绝发布。
 */
export function composeAgentVersionConfig(
  db: OpsDatabase,
  draft: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const config = { ...(draft ?? {}) }
  const promptItemId = typeof config.prompt_item_id === 'string' ? config.prompt_item_id.trim() : ''
  let promptItem = null as ReturnType<typeof getLibraryItem>
  let promptVersion = null as ReturnType<typeof latestLibraryVersion>
  if (promptItemId) {
    promptItem = getLibraryItem(db, promptItemId)
    if (!promptItem) throw new Error('引用的提示词不存在')
    promptVersion = latestLibraryVersion(db, promptItem.id)
    if (!promptVersion) throw new Error(`提示词《${promptItem.name}》还没有已发布版本`)
  }
  const skills: Array<{
    item: NonNullable<ReturnType<typeof getLibraryItem>>
    version: NonNullable<ReturnType<typeof latestLibraryVersion>>
  }> = []
  for (const raw of Array.isArray(config.skill_item_ids) ? config.skill_item_ids : []) {
    const item = getLibraryItem(db, String(raw))
    if (!item) continue
    const version = latestLibraryVersion(db, item.id)
    if (!version) throw new Error(`Skill《${item.name}》还没有已发布版本`)
    skills.push({ item, version })
  }
  const parts: string[] = []
  const basePrompt = typeof config.base_prompt === 'string' ? config.base_prompt.trim() : ''
  if (basePrompt) parts.push(basePrompt)
  if (promptItem && promptVersion) parts.push(promptVersion.content.trim())
  for (const { item, version } of skills) {
    parts.push(`## 技能：${item.name}\n${version.content.trim()}`)
  }
  const systemPrompt = parts.filter(Boolean).join('\n\n').trim()

  const tools: string[] = []
  for (const raw of Array.isArray(config.tools) ? config.tools : []) {
    const name = String(raw).trim()
    if (TOOL_NAME_RE.test(name) && !tools.includes(name)) tools.push(name)
  }
  const maxIterations = Number(config.max_iterations)
  return {
    system_prompt: systemPrompt,
    prompt:
      promptItem && promptVersion
        ? {
            item_id: promptItem.id,
            name: promptItem.name,
            version: promptVersion.version,
          }
        : null,
    skills: skills.map(({ item, version }) => ({
      item_id: item.id,
      name: item.name,
      version: version.version,
    })),
    tools: tools.slice(0, 50),
    model: typeof config.model === 'string' ? config.model.trim() : '',
    knowledge_scope:
      typeof config.knowledge_scope === 'string' && config.knowledge_scope.trim()
        ? config.knowledge_scope.trim()
        : 'public',
    max_iterations:
      Number.isFinite(maxIterations) && maxIterations > 0
        ? Math.trunc(maxIterations)
        : DEFAULT_MAX_ITERATIONS,
    category: String(config.category ?? '')
      .trim()
      .slice(0, 64),
    tags: (Array.isArray(config.tags) ? config.tags : [])
      .map((tag: unknown) => String(tag).trim())
      .filter(Boolean)
      .slice(0, 12),
    icon: String(config.icon ?? '')
      .trim()
      .slice(0, 32),
    suggested_prompts: (Array.isArray(config.suggested_prompts) ? config.suggested_prompts : [])
      .map((item: unknown) => String(item).trim())
      .filter(Boolean)
      .slice(0, 4),
    catalog_key: String(config.catalog_key ?? '')
      .trim()
      .slice(0, 64),
    builtin: Boolean(config.builtin),
  }
}

export function publishAgent(db: OpsDatabase, agentId: string): AgentVersionRow | null {
  const agent = getAgent(db, agentId)
  if (!agent) return null
  const frozen = composeAgentVersionConfig(db, agent.draftConfig as Record<string, unknown>)
  const latest = db
    .select()
    .from(agentVersions)
    .where(eq(agentVersions.agentId, agentId))
    .orderBy(desc(agentVersions.version))
    .get() as AgentVersionRow | undefined
  const version = (latest?.version ?? 0) + 1
  const id = randomUUID()
  return db.transaction((tx: any) => {
    ;(tx.insert(agentVersions).values({ id, agentId, version, config: frozen }).run(),
      tx
        .update(agents)
        .set({ publishedVersionId: id, updatedAt: sqliteNow() })
        .where(eq(agents.id, agentId))
        .run())
    return tx.select().from(agentVersions).where(eq(agentVersions.id, id)).get() as AgentVersionRow
  }) as AgentVersionRow
}
