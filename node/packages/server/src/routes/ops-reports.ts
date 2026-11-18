import { getWorkspace, type OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'

import { exportReport } from '@ops-agent/core-app'
import { RpcError } from '@ops-agent/rpc'

import { HttpError } from '../views'

/** 报表导出必须返回纯文本附件；JSON 桥接会让前端下载到 JSON 包。 */
export function registerOpsReportsRoutes(app: FastifyInstance, db: OpsDatabase): void {
  app.get<{
    Params: { workspaceId: string }
    Querystring: Record<string, unknown>
  }>('/api/ops/projects/:workspaceId/reports/export', async (request, reply) => {
    const workspaceId = String(request.params.workspaceId ?? '')
    if (!getWorkspace(db, workspaceId)) throw new HttpError(404, '项目不存在')
    const query = request.query ?? {}
    let result
    try {
      result = exportReport(db, {
        workspace_id: workspaceId,
        period: query.period,
        format: query.format,
        timezone: query.timezone,
      })
    } catch (error) {
      if (error instanceof RpcError) throw new HttpError(400, error.message)
      throw error
    }
    reply.header('content-type', result.media_type)
    reply.header('content-disposition', `attachment; filename="${result.filename}"`)
    return reply.send(result.content)
  })
}
