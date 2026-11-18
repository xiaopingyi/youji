import type { OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
import {
  createRemediationPolicy,
  deleteRemediationPolicy,
  getRemediationPolicy,
  listRemediationPolicies,
  resetRemediationPolicy,
  updateRemediationPolicy,
} from '@ops-agent/core-db'

import { HttpError } from '../views'

type Body = Record<string, unknown>
const bodyOf = (request: any): Body => (request.body ?? {}) as Body

function required(body: Body, key: string): string {
  const value = String(body[key] ?? '').trim()
  if (!value) throw new HttpError(422, `${key} 不能为空`)
  return value
}

export function registerRemediationRoutes(app: FastifyInstance, db: OpsDatabase): void {
  app.get('/api/ops/auto-remediation', async (request: any) => {
    const workspaceId =
      typeof request.query?.workspace_id === 'string' ? request.query.workspace_id : undefined
    return listRemediationPolicies(db, workspaceId ? { workspaceId } : {})
  })

  app.post('/api/ops/auto-remediation', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const policy = createRemediationPolicy(db, {
      workspaceId: required(body, 'workspace_id'),
      name: required(body, 'name'),
      toolName: required(body, 'tool_name'),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
      ...(body.rule_id !== undefined ? { ruleId: body.rule_id as string | null } : {}),
      ...(body.metric !== undefined ? { metric: body.metric as string | null } : {}),
      ...(body.server_id !== undefined ? { serverId: body.server_id as string | null } : {}),
      ...(body.arguments !== undefined
        ? { arguments: body.arguments as Record<string, unknown> }
        : {}),
      ...(body.verify_tool_name !== undefined
        ? { verifyToolName: body.verify_tool_name as string | null }
        : {}),
      ...(body.verify_arguments !== undefined
        ? { verifyArguments: body.verify_arguments as Record<string, unknown> }
        : {}),
      ...(body.rollback_tool_name !== undefined
        ? { rollbackToolName: body.rollback_tool_name as string | null }
        : {}),
      ...(body.rollback_arguments !== undefined
        ? { rollbackArguments: body.rollback_arguments as Record<string, unknown> }
        : {}),
      ...(body.dry_run !== undefined ? { dryRun: Boolean(body.dry_run) } : {}),
      ...(body.auto_approve !== undefined ? { autoApprove: Boolean(body.auto_approve) } : {}),
      ...(body.max_attempts_per_hour !== undefined
        ? { maxAttemptsPerHour: Number(body.max_attempts_per_hour) }
        : {}),
      ...(body.cooldown_minutes !== undefined
        ? { cooldownMinutes: Number(body.cooldown_minutes) }
        : {}),
      ...(body.allowed_start_hour !== undefined
        ? { allowedStartHour: Number(body.allowed_start_hour) }
        : {}),
      ...(body.allowed_end_hour !== undefined
        ? { allowedEndHour: Number(body.allowed_end_hour) }
        : {}),
    })
    reply.code(201)
    return policy
  })

  app.get('/api/ops/auto-remediation/:policyId', async (request: any) => {
    const policy = getRemediationPolicy(db, String(request.params.policyId))
    if (!policy) throw new HttpError(404, '自动修复策略不存在')
    return policy
  })

  app.patch('/api/ops/auto-remediation/:policyId', async (request: any) => {
    const body = bodyOf(request)
    const policy = updateRemediationPolicy(db, String(request.params.policyId), {
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
      ...(body.tool_name !== undefined ? { toolName: String(body.tool_name) } : {}),
      ...(body.arguments !== undefined
        ? { arguments: body.arguments as Record<string, unknown> }
        : {}),
      ...(body.dry_run !== undefined ? { dryRun: Boolean(body.dry_run) } : {}),
      ...(body.auto_approve !== undefined ? { autoApprove: Boolean(body.auto_approve) } : {}),
      ...(body.max_attempts_per_hour !== undefined
        ? { maxAttemptsPerHour: Number(body.max_attempts_per_hour) }
        : {}),
      ...(body.cooldown_minutes !== undefined
        ? { cooldownMinutes: Number(body.cooldown_minutes) }
        : {}),
    })
    if (!policy) throw new HttpError(404, '自动修复策略不存在')
    return policy
  })

  app.delete('/api/ops/auto-remediation/:policyId', async (request: any) => {
    const id = String(request.params.policyId)
    if (!deleteRemediationPolicy(db, id)) throw new HttpError(404, '自动修复策略不存在')
    return { id, deleted: true }
  })

  app.post('/api/ops/auto-remediation/:policyId/reset', async (request: any) => {
    const policy = resetRemediationPolicy(db, String(request.params.policyId))
    if (!policy) throw new HttpError(404, '自动修复策略不存在')
    return policy
  })
}
