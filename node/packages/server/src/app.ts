import type { OpsDatabase } from '@ops-agent/core-db'
import Fastify, { type FastifyInstance } from 'fastify'

import { bearerMatches, loadOrCreateApiToken } from './auth'
import { registerApprovalRoutes } from './routes/approvals'
import { registerExternalToolsRoutes } from './routes/external-tools'
import { registerRpcRestBridge } from './routes/rpc-rest-bridge'
import { registerRpcRoute } from './routes/rpc'
import { registerRunControlRoutes } from './routes/run-control'
import { registerRunRoutes } from './routes/runs'
import { registerAgentRoutes } from './routes/agent'
import { registerAgentsRoutes } from './routes/agents'
import { registerAutomationRoutes } from './routes/automation'
import { registerAttachmentRoutes } from './routes/attachments'
import { registerKnowledgeRoutes } from './routes/knowledge'
import { registerLibraryRoutes } from './routes/library'
import { registerMiscRoutes } from './routes/misc'
import { registerOpsChangesRoutes } from './routes/ops-changes'
import { registerRemediationRoutes } from './routes/ops-remediation'
import { registerDataSourcesRoutes } from './routes/ops-data-sources'
import { registerOpsChecksRoutes, registerOpsMonitoringRoutes } from './routes/ops-health'
import { registerOpsWikiRoutes } from './routes/ops-wiki'
import { registerOpsReportsRoutes } from './routes/ops-reports'
import { registerSessionExtrasRoutes } from './routes/session-extras'
import { registerWorkspacesRoutes } from './routes/workspaces'
import { registerSessionRoutes } from './routes/sessions'
import { registerConnectionLinkRoutes } from './routes/settings-links'
import { registerConnectionSettingsRoutes } from './routes/settings-connections'
import { registerOtpRoutes } from './routes/settings-otp'
import { registerSettingsPolicyRoutes } from './routes/settings-policy'
import { registerSkillPresetsRoutes } from './routes/settings-presets'
import { registerToolingSettingsRoutes } from './routes/settings-tooling'
import { registerSettingsRoutes } from './routes/settings'
import { HttpError } from './views'

export interface AppOptions {
  db: OpsDatabase
  logger?: boolean
  apiToken?: string | null
}

function isPublic(path: string): boolean {
  return path === '/api/health' || path.startsWith('/api/agent/')
}

export function buildApp({
  db,
  logger = false,
  apiToken = loadOrCreateApiToken(),
}: AppOptions): FastifyInstance {
  const app = Fastify({ logger })
  // 前端统一发送 application/json；无 body 的 POST 按空对象处理，避免 400。
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    const text = String(body ?? '').trim()
    if (!text) {
      done(null, {})
      return
    }
    try {
      done(null, JSON.parse(text))
    } catch (error) {
      done(error as Error)
    }
  })

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send({ detail: error.message })
    }
    const statusCode =
      typeof (error as { statusCode?: unknown }).statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : 500
    if (statusCode >= 500) app.log.error(error)
    const message = error instanceof Error ? error.message : 'Internal Server Error'
    return reply.code(statusCode).send({
      detail: statusCode >= 500 ? 'Internal Server Error' : message,
    })
  })

  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({ detail: 'Not Found' })
  })

  app.addHook('onRequest', async (request, reply) => {
    if (!apiToken) return
    const path = request.url.split('?')[0] ?? ''
    if (request.method === 'OPTIONS' || isPublic(path)) return
    if (bearerMatches(request.headers.authorization, apiToken)) return
    return reply.code(401).header('WWW-Authenticate', 'Bearer').send({ detail: 'unauthorized' })
  })

  app.get('/api/health', async () => ({ status: 'ok' }))

  registerExternalToolsRoutes(app)
  registerSessionRoutes(app, db)
  registerSessionExtrasRoutes(app, db)
  registerWorkspacesRoutes(app, db)
  registerOpsWikiRoutes(app, db)
  registerOpsReportsRoutes(app, db)
  registerOpsChecksRoutes(app, db)
  registerOpsChangesRoutes(app, db)
  registerDataSourcesRoutes(app, db)
  registerRemediationRoutes(app, db)
  registerOpsMonitoringRoutes(app, db)
  registerKnowledgeRoutes(app, db)
  registerLibraryRoutes(app, db)
  registerMiscRoutes(app, db)
  registerAttachmentRoutes(app, db)
  registerAutomationRoutes(app, db)
  registerAgentRoutes(app, db)
  registerAgentsRoutes(app, db)
  registerSettingsRoutes(app, db)
  registerSettingsPolicyRoutes(app, db)
  registerSkillPresetsRoutes(app, db)
  registerOtpRoutes(app, db)
  registerConnectionSettingsRoutes(app, db)
  registerConnectionLinkRoutes(app, db)
  registerToolingSettingsRoutes(app, db)
  registerRunRoutes(app, db)
  registerRunControlRoutes(app, db)
  registerRpcRoute(app, db)
  registerApprovalRoutes(app, db)
  registerRpcRestBridge(app, db)

  return app
}
