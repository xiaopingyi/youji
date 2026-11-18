import {
  alertInstances,
  alertRules,
  createMcpServer,
  getMcpServer,
  getModelProvider,
  listProviderModels,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'
import { eq } from 'drizzle-orm'

import { providerModelView } from './model-views'

export type AlertWorkflowPayload = Record<string, unknown>

/**
 * 收尾批次（RPC Goal R2 尾段）：settings 模型/MCP 剩余方法与告警工作流。
 *
 * 真实可实现的走 DB；其余（厂商探测、模型拉取、连通性测试、MCP 发现、
 * embedding 测试、MCP 预设目录）依赖真实网络/进程会话或尚未迁移的目录数据，
 * 统一抛 unavailable 并给出原因，不返回假成功。
 */

function unavailable(message: string): never {
  throw new RpcError('unavailable', message)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function createRpcBatchIServices(
  db: OpsDatabase,
): Record<string, Record<string, (payload: any) => unknown>> {
  return {
    'ops.alerts.workflow': {
      create(payload: AlertWorkflowPayload | undefined) {
        const alertId = text(payload?.alert_id)
        const state = text(payload?.state)
        if (!alertId) throw new RpcError('invalid_argument', 'alert_id 不能为空')
        if (!state) throw new RpcError('invalid_argument', 'state 不能为空')
        const existing = db
          .select()
          .from(alertInstances)
          .where(eq(alertInstances.id, alertId))
          .get()
        if (!existing) throw new RpcError('not_found', '告警不存在')
        db.update(alertInstances)
          .set({ workflowState: state })
          .where(eq(alertInstances.id, alertId))
          .run()
        const row = db
          .select()
          .from(alertInstances)
          .where(eq(alertInstances.id, alertId))
          .get() as typeof existing
        const rule = db.select().from(alertRules).where(eq(alertRules.id, row.ruleId)).get()
        return { ...row, rule_name: rule?.name ?? null }
      },
    },
    'settings.model-providers.models': {
      list(payload: Record<string, unknown> | undefined) {
        const providerId = text(payload?.provider_id)
        if (!providerId) throw new RpcError('invalid_argument', 'provider_id 不能为空')
        const provider = getModelProvider(db, providerId)
        return listProviderModels(db, providerId).map((row) => providerModelView(row, provider))
      },
      fetch() {
        return unavailable('拉取厂商模型列表需要真实调用厂商 API，Node 侧尚未接入')
      },
    },
    'settings.model-providers': {
      detect() {
        return unavailable('探测厂商类型需要真实请求 base_url，Node 侧尚未接入')
      },
      test() {
        return unavailable('厂商连通性测试需要真实请求，Node 侧尚未接入')
      },
    },
    'settings.model-entries': {
      test() {
        return unavailable('模型连通性测试需要真实请求，Node 侧尚未接入')
      },
    },
    'settings.model-candidates': {
      fetch() {
        return unavailable('候选模型拉取需要真实请求厂商 API，Node 侧尚未接入')
      },
    },
    'settings.embedding': {
      test() {
        return unavailable('嵌入连通性测试需要真实请求，Node 侧尚未接入')
      },
    },
    'settings.mcp-servers': {
      discover(payload: Record<string, unknown> | undefined) {
        const id = text(payload?.server_id)
        if (!id) throw new RpcError('invalid_argument', 'server_id 不能为空')
        if (!getMcpServer(db, id)) throw new RpcError('not_found', 'MCP 服务不存在')
        return unavailable('MCP 工具发现需要真实 stdio/HTTP 会话，Node 侧尚未接入')
      },
      duplicate(payload: Record<string, unknown> | undefined) {
        const id = text(payload?.server_id)
        if (!id) throw new RpcError('invalid_argument', 'server_id 不能为空')
        const source = getMcpServer(db, id)
        if (!source) throw new RpcError('not_found', 'MCP 服务不存在')
        const copy = createMcpServer(db, {
          name: `${source.name} 副本`,
          description: source.description ?? null,
          command: source.command ?? '',
          args: (source.args as string[] | null) ?? [],
          enabled: false,
          approvalMode: source.approvalMode ?? 'auto',
          allowedTools: (source.allowedTools as string[] | null) ?? [],
          trustReadonlyAnnotations: source.trustReadonlyAnnotations ?? true,
          timeoutSeconds: source.timeoutSeconds ?? 20,
          presetId: source.presetId ?? null,
          workspaceId: source.workspaceId ?? null,
        })
        return copy
      },
    },
    'settings.mcp-presets': {
      install() {
        return unavailable('MCP 预设目录尚未迁移到 Node，无可用预设可安装')
      },
    },
  }
}
