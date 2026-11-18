import { randomUUID } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { appState, commandPolicyRules } from '../schema.generated'
import { sqliteNow } from './runs'

export type CommandPolicyRuleRow = typeof commandPolicyRules.$inferSelect

export interface PolicyState {
  enforcement: 'enforce' | 'observe'
  strict: boolean
  enabled: boolean
}

const DEFAULT_STATE: PolicyState = { enforcement: 'enforce', strict: false, enabled: true }
const STATE_KEY = 'command_policy'

export function getPolicyState(db: OpsDatabase): PolicyState {
  const row = db.select().from(appState).where(eq(appState.key, STATE_KEY)).get() as any
  const value = (row?.valueJson ?? {}) as Partial<PolicyState>
  return {
    enforcement: value.enforcement === 'observe' ? 'observe' : 'enforce',
    strict: Boolean(value.strict),
    enabled: value.enabled !== false,
  }
}

export function setPolicyState(db: OpsDatabase, patch: Partial<PolicyState>): PolicyState {
  const current = getPolicyState(db)
  const next = { ...current, ...patch }
  const existing = db.select().from(appState).where(eq(appState.key, STATE_KEY)).get() as any
  if (existing) {
    db.update(appState)
      .set({ valueJson: next, updatedAt: sqliteNow() })
      .where(eq(appState.key, STATE_KEY))
      .run()
  } else {
    db.insert(appState).values({ key: STATE_KEY, valueJson: next, updatedAt: sqliteNow() }).run()
  }
  return next
}

export interface CommandRuleInput {
  name: string
  description?: string | null
  enabled?: boolean | null
  effect: 'allow' | 'ask' | 'deny'
  tools?: string[] | null
  hostScope?: Record<string, unknown> | null
  matcher?: Record<string, unknown> | null
  reason: string
  createdBy?: string | null
  groupId?: string | null
  groupName?: string | null
}

export interface CommandRuleGroupInput {
  groupName: string
  enabled?: boolean
  createdBy?: string | null
  rules: Array<Omit<CommandRuleInput, 'groupId' | 'groupName' | 'createdBy'>>
}

export function listCommandPolicyRules(db: OpsDatabase): CommandPolicyRuleRow[] {
  return db
    .select()
    .from(commandPolicyRules)
    .orderBy(asc(commandPolicyRules.createdAt), asc(commandPolicyRules.id))
    .all() as CommandPolicyRuleRow[]
}

export function getCommandPolicyRule(db: OpsDatabase, id: string): CommandPolicyRuleRow | null {
  return (
    (db.select().from(commandPolicyRules).where(eq(commandPolicyRules.id, id)).get() as
      CommandPolicyRuleRow | undefined) ?? null
  )
}

export function createCommandPolicyRule(
  db: OpsDatabase,
  input: CommandRuleInput,
): CommandPolicyRuleRow {
  const id = randomUUID()
  db.insert(commandPolicyRules)
    .values({
      id,
      name: input.name,
      description: input.description ?? null,
      enabled: input.enabled ?? true,
      effect: input.effect,
      tools: input.tools ?? ['run_command', 'run_shell'],
      hostScope: input.hostScope ?? {},
      matcher: input.matcher ?? {},
      matcherVersion:
        Array.isArray((input.matcher as Record<string, unknown> | null)?.command_regex) ? 2 : 1,
      groupId: input.groupId ?? null,
      groupName: input.groupName ?? null,
      reason: input.reason,
      version: 1,
      createdBy: input.createdBy ?? 'local-user',
      updatedAt: sqliteNow(),
    })
    .run()
  return getCommandPolicyRule(db, id) as CommandPolicyRuleRow
}

export function updateCommandPolicyRule(
  db: OpsDatabase,
  id: string,
  patch: Partial<CommandRuleInput>,
): CommandPolicyRuleRow | null {
  const existing = getCommandPolicyRule(db, id)
  if (!existing) return null
  db.update(commandPolicyRules)
    .set({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
      ...(patch.effect !== undefined ? { effect: patch.effect } : {}),
      ...(patch.tools !== undefined ? { tools: patch.tools ?? [] } : {}),
      ...(patch.hostScope !== undefined ? { hostScope: patch.hostScope ?? {} } : {}),
      ...(patch.matcher !== undefined
        ? {
            matcher: patch.matcher ?? {},
            matcherVersion: Array.isArray(
              (patch.matcher as Record<string, unknown> | null)?.command_regex,
            )
              ? 2
              : existing.matcherVersion,
          }
        : {}),
      ...(patch.reason !== undefined ? { reason: patch.reason } : {}),
      version: existing.version + 1,
      updatedAt: sqliteNow(),
    })
    .where(eq(commandPolicyRules.id, id))
    .run()
  return getCommandPolicyRule(db, id)
}

/** 一组规则原子创建；任一条失败则整组回滚。 */
export function createCommandPolicyRuleGroup(
  db: OpsDatabase,
  input: CommandRuleGroupInput,
): CommandPolicyRuleRow[] {
  const groupId = randomUUID()
  const createdBy = input.createdBy ?? 'local-user'
  const enabled = input.enabled ?? false
  const ids = db.transaction((tx) => {
    const result: string[] = []
    for (const rule of input.rules) {
      const id = randomUUID()
      tx.insert(commandPolicyRules)
        .values({
          id,
          name: rule.name,
          description: rule.description ?? null,
          enabled,
          effect: rule.effect,
          tools: rule.tools ?? ['run_command', 'run_shell'],
          hostScope: rule.hostScope ?? {},
          matcher: rule.matcher ?? {},
          matcherVersion: 2,
          groupId,
          groupName: input.groupName,
          reason: rule.reason,
          version: 1,
          createdBy,
          updatedAt: sqliteNow(),
        })
        .run()
      result.push(id)
    }
    return result
  })
  return ids
    .map((id) => getCommandPolicyRule(db, id))
    .filter((row): row is CommandPolicyRuleRow => row !== null)
}

export function setCommandPolicyGroupEnabled(
  db: OpsDatabase,
  groupId: string,
  enabled: boolean,
): CommandPolicyRuleRow[] {
  db.update(commandPolicyRules)
    .set({ enabled, updatedAt: sqliteNow() })
    .where(eq(commandPolicyRules.groupId, groupId))
    .run()
  return listCommandPolicyRules(db).filter((row) => row.groupId === groupId)
}

export function deleteCommandPolicyGroup(db: OpsDatabase, groupId: string): number {
  return db.delete(commandPolicyRules).where(eq(commandPolicyRules.groupId, groupId)).run().changes
}

export function deleteCommandPolicyRule(db: OpsDatabase, id: string): boolean {
  return db.delete(commandPolicyRules).where(eq(commandPolicyRules.id, id)).run().changes > 0
}

export function commandPolicyView(row: CommandPolicyRuleRow) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    effect: row.effect,
    tools: row.tools ?? [],
    host_scope: row.hostScope ?? {},
    matcher: row.matcher ?? {},
    matcher_version: row.matcherVersion,
    group_id: row.groupId ?? null,
    group_name: row.groupName ?? null,
    reason: row.reason,
    version: row.version,
    created_by: row.createdBy,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

export function getCommandPolicySnapshot(db: OpsDatabase) {
  const state = getPolicyState(db)
  const rows = listCommandPolicyRules(db)
  const revision = rows.reduce((max, row) => Math.max(max, row.version), 0)
  return {
    revision,
    enforcement: state.enforcement,
    strict: state.strict,
    enabled: state.enabled,
    rules: rows.map(commandPolicyView),
  }
}

