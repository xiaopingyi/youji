import { createCipheriv, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  changeRecords,
  changeSteps,
  configPlanSecrets,
  configPlans,
  createDocument,
  deleteDocument,
  fileBackups,
  fileOperations,
  getRun,
  getSession,
  getWorkspace,
  listActiveRuns,
  listApprovals,
  listCustomTools,
  listMcpServers,
  listRunEvents,
  listRuns,
  listSessions,
  listWorkspaces,
  sessions,
  sqliteNow,
  workspaces,
  type OpsDatabase,
} from '@ops-agent/core-db'
import catalogTools from '../../../../../contracts/tools-catalog.json'
import { createBuiltinTools } from '@ops-agent/core-tools'
import { RpcError } from '@ops-agent/rpc'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'

/**
 * 配置计划 / 知识文档 / 工具目录 / 待办聚合 / 运行产物 / 工作区排序（RPC Goal R2）。
 * 语义对齐 backend/src/ops_agent/api_routers 的 config_plans.py、knowledge.py、
 * runs.py(needs-me)、ops.py(run_artifacts)、settings.py、workspaces.py；视图在此层转 snake_case。
 * 错误用 RpcError：not_found(404) / conflict(409) / invalid_argument(422)。
 */
type Json = Record<string, unknown>
type PlanRow = typeof configPlans.$inferSelect

/** 与 packages/server/src/secret-box.ts 同一密钥约定（base64(iv|tag|密文)），密文互通。 */
function encryptSecret(text: string): string {
  const configured = process.env.OPS_AGENT_SETTINGS_KEY?.trim()
  let key = configured ? Buffer.from(configured, 'base64') : Buffer.alloc(0)
  if (key.length !== 32) {
    const dir = process.env.OPS_AGENT_DATA_DIR?.trim() || join(homedir(), '.ops-agent'),
      path = join(dir, 'settings.key')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!existsSync(path))
      writeFileSync(path, `${randomBytes(32).toString('base64')}\n`, { mode: 0o600, flag: 'wx' })
    key = Buffer.from(readFileSync(path, 'utf8').trim(), 'base64')
  }
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
}

const planView = (row: PlanRow): Json => {
  const plan: Json = {
    ...((row.plan ?? {}) as Json),
    id: row.id,
    title: row.title,
    status: row.status,
    plan_hash: row.planHash,
    created_at: row.createdAt,
    applied_at: row.appliedAt,
  }
  if (row.result !== null) plan.result = row.result
  if (row.error) plan.error = row.error
  return plan
}
const docView = (row: ReturnType<typeof createDocument>) => ({
  id: row.id,
  title: row.title,
  visibility: row.visibility,
  workspace_id: row.workspaceId,
  chunk_count: row.chunkCount,
  archived_at: row.archivedAt,
  created_at: row.createdAt,
})
const wsView = (row: typeof workspaces.$inferSelect, count: number) => ({
  id: row.id,
  name: row.name,
  description: row.description,
  folders: row.folders ?? [],
  instructions: row.instructions,
  icon: row.icon,
  color: row.color,
  index_enabled: Boolean(row.indexEnabled),
  enabled: Boolean(row.enabled),
  sort_order: row.sortOrder,
  retrieval_revision: row.retrievalRevision,
  archived_at: row.archivedAt,
  session_count: count,
  created_at: row.createdAt,
  updated_at: row.updatedAt,
})
const pending = (
  run: ReturnType<typeof listActiveRuns>[number],
  title: string,
  id: string,
  kind: string,
  summary: string,
  createdAt: string,
): Json => ({
  id,
  kind,
  session_id: run.sessionId,
  run_id: run.id,
  session_title: title,
  question: run.question,
  summary,
  status: run.status,
  created_at: createdAt,
})
const toolView = (t: { name: string; description: string }, source: string, extra: Json): Json => ({
  name: t.name,
  description: t.description,
  source,
  domain: null,
  tags: [],
  read_only: true,
  destructive: false,
  requires_approval: false,
  version: '1.0.0',
  defer_loading: false,
  ...extra,
})

function requirePlan(db: OpsDatabase, payload: any): PlanRow {
  const id = String(payload?.plan_id ?? '').trim()
  if (!id) throw new RpcError('invalid_argument', 'plan_id 不能为空')
  const row = db.select().from(configPlans).where(eq(configPlans.id, id)).get() as
    PlanRow | undefined
  if (!row) throw new RpcError('not_found', '配置计划不存在')
  return row
}

export function createRpcBatchEServices(
  db: OpsDatabase,
): Record<string, Record<string, (payload: any) => unknown>> {
  return {
    'config-plans': {
      list(payload: any) {
        const raw = Number(payload?.limit ?? 50)
        const limit = Math.max(1, Math.min(Number.isFinite(raw) ? Math.trunc(raw) : 50, 200))
        return (
          db
            .select()
            .from(configPlans)
            .orderBy(desc(configPlans.createdAt))
            .limit(limit)
            .all() as PlanRow[]
        ).map(planView)
      },
      get(payload: any) {
        return planView(requirePlan(db, payload))
      },
    },
    'config-plans.secrets': {
      create(payload: any) {
        const row = requirePlan(db, payload)
        if (row.status === 'applied') throw new RpcError('conflict', '计划已执行，不能修改密钥')
        const plan = (row.plan ?? {}) as Json
        const requests = new Set(
          ((plan.secret_requests ?? []) as Array<{ key?: string }>).map((item) =>
            String(item?.key ?? ''),
          ),
        )
        const saved: string[] = []
        for (const [key, value] of Object.entries(
          (payload?.secrets ?? {}) as Record<string, unknown>,
        )) {
          if (!requests.has(key)) throw new RpcError('invalid_argument', `计划不包含密钥项 ${key}`)
          const text = String(value ?? '')
          if (!text) throw new RpcError('invalid_argument', `密钥项 ${key} 不能为空`)
          const ciphertext = encryptSecret(text)
          const hit = db
            .select({ id: configPlanSecrets.id })
            .from(configPlanSecrets)
            .where(and(eq(configPlanSecrets.planId, row.id), eq(configPlanSecrets.secretKey, key)))
            .get() as { id: string } | undefined
          if (hit)
            db.update(configPlanSecrets)
              .set({ ciphertext, updatedAt: sqliteNow() })
              .where(eq(configPlanSecrets.id, hit.id))
              .run()
          else
            db.insert(configPlanSecrets)
              .values({ id: randomUUID(), planId: row.id, secretKey: key, ciphertext })
              .run()
          saved.push(key)
        }
        const present = new Set(
          (
            db
              .select({ key: configPlanSecrets.secretKey })
              .from(configPlanSecrets)
              .where(eq(configPlanSecrets.planId, row.id))
              .all() as Array<{ key: string }>
          ).map((item) => item.key),
        )
        if (
          requests.size > 0 &&
          [...requests].every((key) => present.has(key)) &&
          plan.status === 'needs_secrets'
        ) {
          db.update(configPlans)
            .set({ status: 'ready', plan: { ...plan, status: 'ready' }, updatedAt: sqliteNow() })
            .where(eq(configPlans.id, row.id))
            .run()
        }
        return { ok: true, saved }
      },
    },
    'knowledge.documents': {
      create(payload: any) {
        const workspaceId = String(payload?.workspace_id ?? '').trim() || null
        if (workspaceId && !getWorkspace(db, workspaceId))
          throw new RpcError('invalid_argument', '工作区不存在')
        const title = String(payload?.title ?? '').trim()
        if (!title) throw new RpcError('invalid_argument', '标题不能为空')
        return docView(
          createDocument(db, {
            title,
            content: String(payload?.content ?? ''),
            workspaceId,
            visibility: payload?.visibility ? String(payload.visibility) : undefined,
          }),
        )
      },
      delete(payload: any) {
        const id = String(payload?.document_id ?? '').trim()
        if (!id) throw new RpcError('invalid_argument', 'document_id 不能为空')
        if (!deleteDocument(db, id)) throw new RpcError('not_found', '文档不存在')
        return { id, deleted: true }
      },
    },
    'tools.catalog': {
      list() {
        // 内置工具目录以 Python 迁移契约为准；运行时 MCP/自定义工具继续动态追加。
        const tools: Json[] = (catalogTools as Json[]).slice()
        const warnings: Array<{ server: string; message: string }> = []
        for (const server of listMcpServers(db)) {
          if (!server.enabled) continue
          const names = (server.allowedTools ?? []) as string[]
          if (names.length === 0) warnings.push({ server: server.name, message: '未声明可用工具' })
          for (const name of names)
            tools.push(
              toolView({ name, description: `${server.name} 提供的 MCP 工具` }, 'mcp', {
                domain: server.name,
                requires_approval: server.approvalMode !== 'auto',
              }),
            )
        }
        for (const tool of listCustomTools(db))
          tools.push(
            toolView(tool, 'custom', {
              domain: tool.domain,
              tags: (tool.tags ?? []) as string[],
              read_only: Boolean(tool.readOnly),
              destructive: !tool.readOnly,
              requires_approval: tool.approvalMode !== 'auto',
              version: tool.version,
            }),
          )
        return { tools, warnings }
      },
    },
    'needs-me': {
      list() {
        const byId = new Map(listSessions(db).map((item) => [item.id, item]))
        const items: Json[] = []
        for (const run of listActiveRuns(db)) {
          const title = byId.get(run.sessionId)?.title ?? ''
          for (const approval of listApprovals(db, run.id)) {
            if (approval.status === 'pending')
              items.push(
                pending(run, title, approval.id, 'approval', approval.summary, approval.createdAt),
              )
          }
          if (run.status === 'waiting_client_tool')
            items.push(
              pending(run, title, run.id, 'question', '等待客户端工具返回结果', run.createdAt),
            )
        }
        for (const session of byId.values()) {
          if (!session.unread) continue
          const last = listRuns(db, session.id)[0]
          if (last && last.status === 'failed')
            items.push(
              pending(
                last,
                session.title ?? '',
                `failed:${last.id}`,
                'failed',
                last.error || '运行失败',
                last.finishedAt ?? last.createdAt,
              ),
            )
        }
        return items.sort((a, b) =>
          String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')),
        )
      },
    },
    'ops.runs.artifacts': {
      list(payload: any) {
        const runId = String(payload?.run_id ?? '').trim()
        if (!runId) throw new RpcError('invalid_argument', 'run_id 不能为空')
        const run = getRun(db, runId)
        if (!run) throw new RpcError('not_found', '运行不存在')
        const workspaceId = getSession(db, run.sessionId)?.workspaceId ?? null
        if (!workspaceId) return { backups: [], files: [], changes: [] }
        if (!getWorkspace(db, workspaceId)) throw new RpcError('not_found', '工作区不存在')
        const approvalIds = listRunEvents(db, runId)
          .filter((e) => e.kind === 'approval_required')
          .map((e) => String((e.payload as Json)?.approval_id ?? ''))
          .filter(Boolean)
        const backups = (
          db
            .select()
            .from(fileBackups)
            .where(and(eq(fileBackups.workspaceId, workspaceId), eq(fileBackups.runId, runId)))
            .all() as Array<typeof fileBackups.$inferSelect>
        ).map((row) => ({
          id: row.id,
          server_id: row.serverId,
          source_path: row.sourcePath,
          version: row.version,
          size_bytes: row.sizeBytes,
          status: row.status,
          pinned: Boolean(row.pinned),
          created_at: row.createdAt,
        }))
        const files =
          approvalIds.length === 0
            ? []
            : (
                db
                  .select()
                  .from(fileOperations)
                  .where(
                    and(
                      eq(fileOperations.workspaceId, workspaceId),
                      inArray(fileOperations.approvalId, approvalIds),
                    ),
                  )
                  .all() as Array<typeof fileOperations.$inferSelect>
              ).map((row) => ({
                id: row.id,
                server_id: row.serverId,
                path: row.path,
                operation: row.operation,
                status: row.status,
                backup_id: row.backupId,
                created_at: row.createdAt,
              }))
        const steps =
          approvalIds.length === 0
            ? []
            : (db
                .select()
                .from(changeSteps)
                .where(inArray(changeSteps.approvalId, approvalIds))
                .all() as Array<typeof changeSteps.$inferSelect>)
        const changeIds = [...new Set(steps.map((step) => step.changeId))]
        const changes =
          changeIds.length === 0
            ? []
            : (
                db
                  .select()
                  .from(changeRecords)
                  .where(inArray(changeRecords.id, changeIds))
                  .all() as Array<typeof changeRecords.$inferSelect>
              ).map((row) => ({
                id: row.id,
                title: row.title,
                status: row.status,
                risk_level: row.riskLevel,
                created_at: row.createdAt,
              }))
        return { backups, files, changes }
      },
    },
    'workspaces.reorder': {
      create(payload: any) {
        const raw = payload?.ids
        if (!Array.isArray(raw) || raw.length === 0)
          throw new RpcError('invalid_argument', 'ids 不能为空')
        if (raw.length > 500) throw new RpcError('invalid_argument', 'ids 最多 500 项')
        db.transaction((tx) => {
          raw.forEach((item: unknown, position: number) => {
            tx.update(workspaces)
              .set({ sortOrder: position, updatedAt: sqliteNow() })
              .where(eq(workspaces.id, String(item)))
              .run()
          })
        })
        const counts = new Map(
          (
            db
              .select({ workspaceId: sessions.workspaceId, value: sql<number>`count(*)` })
              .from(sessions)
              .groupBy(sessions.workspaceId)
              .all() as Array<{ workspaceId: string | null; value: number }>
          ).map((row) => [row.workspaceId ?? '', Number(row.value)]),
        )
        return listWorkspaces(db).map((row) => wsView(row, counts.get(row.id) ?? 0))
      },
    },
  }
}
