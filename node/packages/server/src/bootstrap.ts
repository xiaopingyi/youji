import { existsSync, readFileSync } from 'node:fs'
import { and, desc, eq, inArray } from 'drizzle-orm'

import {
  appSettings,
  appendRunEvent,
  approvals,
  createServerTarget,
  listModelProviders,
  listProviderModels,
  listServerTargets,
  runEvents,
  runs,
  sessions,
  upsertAppSettings,
  upsertModelProvider,
  upsertProviderModel,
  upsertSecret,
  type OpsDatabase,
} from '@ops-agent/core-db'

/**
 * 桌面首次启动引导：把 bootstrap.env / 环境变量里的模型配置落到 provider 表。
 * 已存在任何启用 provider 时不覆盖用户配置。
 */

export interface BootstrapDeps {
  encrypt(plaintext: string): string
}

function parseEnvFile(path: string | undefined): Record<string, string> {
  if (!path || !existsSync(path)) return {}
  const result: Record<string, string> = {}
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const index = trimmed.indexOf('=')
    if (index <= 0) continue
    result[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim()
  }
  return result
}

export interface BootstrapResult {
  created: boolean
  providerId: string | null
  model: string | null
}

/**
 * 把 OPS_AGENT_ENV_FILE 里的键补进 process.env（现有环境变量优先）。
 * 桌面端 .env 既提供模型配置，也提供 API token；认证模块只认 process.env，
 * 不加载这里会和主进程读到的 token 对不上。
 */
export function applyEnvFile(path: string | undefined = process.env.OPS_AGENT_ENV_FILE): number {
  const file = parseEnvFile(path)
  let applied = 0
  for (const [key, value] of Object.entries(file)) {
    if (process.env[key] !== undefined) continue
    process.env[key] = value
    applied += 1
  }
  return applied
}

export function bootstrapModelProvider(
  db: OpsDatabase,
  deps: BootstrapDeps,
  options: { envFile?: string | null; env?: NodeJS.ProcessEnv } = {},
): BootstrapResult {
  const file = parseEnvFile(options.envFile ?? process.env.OPS_AGENT_ENV_FILE)
  const env = options.env ?? process.env
  const baseUrl = (env.OPS_AGENT_BASE_URL || file.OPS_AGENT_BASE_URL || '').trim()
  const model = (env.OPS_AGENT_MODEL || file.OPS_AGENT_MODEL || '').trim()
  const apiKey = (env.OPS_AGENT_API_KEY || file.OPS_AGENT_API_KEY || '').trim()
  const protocol = (env.OPS_AGENT_PROTOCOL || file.OPS_AGENT_PROTOCOL || 'openai').trim()

  if (!baseUrl || !model) return { created: false, providerId: null, model: null }
  const enabled = listModelProviders(db).filter((provider) => provider.enabled)
  if (enabled.length > 0) {
    return { created: false, providerId: enabled[0]?.id ?? null, model: enabled[0]?.model ?? null }
  }

  const provider = upsertModelProvider(db, {
    name: '默认模型服务',
    baseUrl,
    model,
    protocol: protocol === 'anthropic' ? 'anthropic' : 'openai',
    isDefault: true,
    enabled: true,
  })
  if (apiKey) {
    upsertSecret(db, `secret://model/${provider.id}/apiKey`, deps.encrypt(apiKey))
  }
  // 与 Python create_provider 对齐：默认模型服务必须带一个默认模型条目。
  if (listProviderModels(db, provider.id).length === 0) {
    upsertProviderModel(db, {
      providerId: provider.id,
      modelId: model,
      displayName: model,
      protocol: provider.protocol,
      contextWindow: 32768,
      maxOutputTokens: 4096,
      contextSource: 'fallback',
      reasoningMode: 'none',
      enabled: true,
      isDefault: true,
    })
  }
  return { created: true, providerId: provider.id, model: provider.model }
}

/**
 * 首次启动播种：应用设置行 + 环境变量里显式配置的主机别名。
 * 未配置 OPS_AGENT_TARGET_HOSTS 时不创建任何服务器，避免新部署出现占位连接。
 */
export function bootstrapSeeds(
  db: OpsDatabase,
  options: { env?: NodeJS.ProcessEnv } = {},
): { defaults: number; servers: number } {
  const env = options.env ?? process.env
  let defaults = 0
  const existing = db.select().from(appSettings).get()
  if (!existing) {
    upsertAppSettings(db, {})
    defaults = 1
  }
  let servers = 0
  if (listServerTargets(db).length === 0) {
    const raw = (env.OPS_AGENT_TARGET_HOSTS ?? '').trim()
    const aliases = (raw ? raw.split(',') : []).map((item) => item.trim()).filter(Boolean)
    for (const alias of aliases.slice(0, 32)) {
      createServerTarget(db, {
        alias,
        name: alias,
        description: '从环境变量初始化',
        authMethod: 'agent',
        restartableServices: ['ops-agent-demo.service'],
      })
      servers += 1
    }
  }
  return { defaults, servers }
}

/** 后端重启后，遗留的进行中运行标记为失败并拒绝其待审批记录。 */
export function recoverInterruptedRuns(db: OpsDatabase): number {
  const now = new Date()
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
  const inFlight = ['queued', 'running', 'waiting_approval', 'waiting_client_tool']
  const rows = db
    .select()
    .from(runs)
    .where(inArray(runs.status, ['running', 'waiting_approval', 'waiting_client_tool']))
    .all()
  for (const run of rows) {
    db.update(runs)
      .set({
        status: 'failed',
        error: '后端重启，运行已中断',
        finishedAt: now,
      })
      .where(eq(runs.id, run.id))
      .run()
    db.update(approvals)
      .set({ status: 'rejected', decidedBy: 'system:restart', decidedAt: now })
      .where(and(eq(approvals.runId, run.id), eq(approvals.status, 'pending')))
      .run()
  }
  // 会话列表读 sessions.last_run_status；只改 runs 会让侧栏一直转圈，
  // 历史上漏同步的会话也要在这里按最新运行纠正。
  const activeSessionIds = new Set(
    db
      .select({ sessionId: runs.sessionId })
      .from(runs)
      .where(inArray(runs.status, inFlight))
      .all()
      .map((row) => row.sessionId),
  )
  const staleSessions = db
    .select()
    .from(sessions)
    .where(inArray(sessions.lastRunStatus, inFlight))
    .all()
  for (const session of staleSessions) {
    if (activeSessionIds.has(session.id)) continue
    const latest = db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.sessionId, session.id))
      .orderBy(desc(runs.createdAt))
      .limit(1)
      .get()
    const status = latest?.status ?? null
    db.update(sessions)
      .set({
        lastRunStatus: status,
        lastRunAt: now,
        ...(status === 'failed' ? { unread: true } : {}),
      })
      .where(eq(sessions.id, session.id))
      .run()
  }
  return rows.length
}

/**
 * 旧数据补记审批决策事件：早期版本决策后不写 approval_decided，
 * 历史卡片会一直显示待审批、再点必然状态冲突。只补已决策记录，不动过期/取消。
 */
export function backfillApprovalDecidedEvents(db: OpsDatabase): number {
  const rows = db
    .select()
    .from(approvals)
    .where(inArray(approvals.status, ['approved', 'rejected', 'executed']))
    .all()
  if (rows.length === 0) return 0
  const decided = new Set(
    db
      .select({ payload: runEvents.payload })
      .from(runEvents)
      .where(eq(runEvents.kind, 'approval_decided'))
      .all()
      .map((event) => String((event.payload as Record<string, unknown>)?.approval_id ?? ''))
      .filter(Boolean),
  )
  let filled = 0
  for (const row of rows) {
    if (decided.has(row.id)) continue
    appendRunEvent(db, row.runId, 'approval_decided', {
      approval_id: row.id,
      decision: row.status === 'rejected' ? 'rejected' : 'approved',
      decided_by: row.decidedBy ?? 'user',
    })
    filled += 1
  }
  return filled
}
