import { createRemoteToolExecutor, type RemoteToolExecutor } from '@ops-agent/core-app'
import type { OpsDatabase } from '@ops-agent/core-db'
import { sql } from 'drizzle-orm'
import Fastify, { type FastifyInstance } from 'fastify'

import { bearerMatches, loadOrCreateApiToken } from './auth'
import { DEVICE_COOKIE } from './device-constants'
import { isDraining } from './shutdown'
import { canWrite } from './access-control'
import { rpcRequiresWrite } from './rpc-access'
import {
  API_TOKEN_DEVICE,
  countActiveDevices,
  findDeviceByToken,
  type DeviceContext,
  type DeviceRole,
} from './device-auth'
import { decryptSecret, encryptSecret } from './secret-box'
import { registerApprovalRoutes } from './routes/approvals'
import { registerExternalToolsRoutes } from './routes/external-tools'
import { registerRpcRestBridge } from './routes/rpc-rest-bridge'
import { registerRpcRoute } from './routes/rpc'
import { registerRunControlRoutes, registerSessionLeaseRoutes } from './routes/run-control'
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
import { registerDeviceAccessRoutes, registerDeviceManageRoutes } from './routes/device-access'
import { registerDoctorRoutes } from './routes/doctor'
import { registerRemoteAccessRoutes } from './routes/remote-access'
import { registerWebuiRoutes } from './webui'

export interface AppOptions {
  db: OpsDatabase
  logger?: boolean
  apiToken?: string | null
  remoteExecutor?: RemoteToolExecutor
}

function isPublic(path: string): boolean {
  // 非 /api 路径是 webui 静态资源（登录页必须先能加载），不需要设备凭证。
  if (path !== '/api' && !path.startsWith('/api/')) return true
  return (
    path === '/api/health' ||
    path === '/api/ready' ||
    // 诊断端点匿名可用，但未认证时只返回基础检查（见 routes/doctor.ts）。
    path === '/api/doctor' ||
    path.startsWith('/api/agent/') ||
    // 设备接入相关端点必须免认证：新设备还没凭证，第一台设备还没绑定。
    path.startsWith('/api/device-access/')
  )
}

/**
 * 日志脱敏。
 *
 * Fastify 默认把完整 URL 打进请求日志；一旦凭证出现在 query 里
 * （例如设备 claim），它就会跟着进 docker logs、日志聚合和用户贴出的截图。
 * 设备凭证有效期长达一年，泄漏等于钥匙外流。
 *
 * 这里对三类字段统一打码，作为「即使代码里误把凭证塞进 URL 也能兜住」的最后一层。
 */
const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'req.query.token',
  'req.query.access_token',
  'req.query.api_key',
  '*.token',
  '*.deviceToken',
  '*.password',
]

export function buildLoggerOption(enabled: boolean) {
  if (!enabled) return false
  return {
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    // 请求日志里去掉完整 URL 的 query，只保留路径，避免凭证以其它键名漏出。
    serializers: {
      req(request: any) {
        return {
          method: request.method,
          url: String(request.url ?? '').split('?')[0],
          host: request.headers?.host,
          remoteAddress: request.ip,
          remotePort: request.socket?.remotePort,
        }
      },
    },
  }
}

/**
 * 解析请求携带的设备凭证。
 * 顺序：HttpOnly cookie → Authorization: Bearer。
 * Bearer 同时兼容既有 OPS_AGENT_API_TOKEN（程序化访问，映射为 admin）。
 */
function resolveDevice(
  db: OpsDatabase,
  request: any,
  apiToken: string | null,
): DeviceContext | null {
  const cookieToken = readDeviceCookie(request)
  if (cookieToken) {
    const found = findDeviceByToken(db, cookieToken)
    if (found) return found
  }

  const header = request.headers.authorization as string | undefined
  if (!header) return null

  // 先按设备凭证匹配 Bearer（CLI 也可用设备凭证）。
  const [, supplied = ''] = header.split(' ')
  if (supplied) {
    const found = findDeviceByToken(db, supplied)
    if (found) return found
  }

  // 再回退到固定 API token（程序化访问），映射为 admin。
  if (apiToken && bearerMatches(header, apiToken)) {
    return {
      deviceId: API_TOKEN_DEVICE.id,
      name: API_TOKEN_DEVICE.name,
      role: 'admin',
      viaDevice: false,
    }
  }
  return null
}

function readDeviceCookie(request: any): string | null {
  const raw = request.headers.cookie as string | undefined
  if (!raw) return null
  for (const part of raw.split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    if (name !== DEVICE_COOKIE) continue
    const value = part.slice(index + 1).trim()
    return value ? decodeURIComponent(value) : null
  }
  return null
}

export function buildApp({
  db,
  logger = false,
  apiToken = loadOrCreateApiToken(),
  remoteExecutor,
}: AppOptions): FastifyInstance {
  // 认证关闭时（仅限本机回环，已由 env 守卫保证）不做设备校验。
  const devicesEnforced = Boolean(apiToken)
  const executor =
    remoteExecutor ??
    createRemoteToolExecutor({
      db,
      encrypt: encryptSecret,
      decrypt: decryptSecret,
    })
  const app = Fastify({ logger: buildLoggerOption(logger) })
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

function isAllowedHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true
  const raw = hostHeader.trim().toLowerCase()
  const host = raw.startsWith('[')
    ? raw.slice(0, raw.indexOf(']') + 1)
    : (raw.split(':')[0] ?? '')
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return true
  const extra = (process.env.OPS_AGENT_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
  return extra.includes(host)
}

  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0] ?? ''
    // 防御 DNS Rebinding：本地 API 仅接受回环 Host（/api/agent/ 被控端回连放行）。
    if (!path.startsWith('/api/agent/') && !isAllowedHostHeader(request.headers.host)) {
      return reply.code(403).send({ detail: 'forbidden host' })
    }
    if (!apiToken && !devicesEnforced) return

    const device = resolveDevice(db, request, apiToken)

    const rpcMethod = path === '/api/rpc' && request.method === 'POST'
      ? String((request.body as any)?.method ?? '')
      : ''
    const isWriteRequest = rpcMethod
      ? rpcRequiresWrite(rpcMethod)
      : request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS'

    if (
      device?.viaDevice &&
      !canWrite(device) &&
      isWriteRequest &&
      !path.startsWith('/api/agent/') &&
      !path.startsWith('/api/device-access/')
    ) {
      const detail = '当前设备为只读，不能执行操作'
      return reply.code(403).send(
        path === '/api/rpc'
          ? { ok: false, error: { code: 'permission_denied', message: detail } }
          : { detail },
      )
    }

    if (request.method === 'OPTIONS' || isPublic(path)) {
      /**
       * 公开端点不强制认证，但仍然尝试解析身份。
       * 例如 /api/doctor 匿名可访问、只返回基础检查，认证后才返回配置摘要——
       * 若在这里直接 return，request.device 永远为空，调用方就分不清调用者是谁。
       */
      if (device) (request as any).device = device
      return
    }

    if (device) {
      ;(request as any).device = device
      return
    }

    // 未认证：区分"从没绑定过任何设备"与"设备没凭证"，前端据此决定跳转到绑定页还是接入等待页。
    const bootstrapped = countActiveDevices(db) > 0
    return reply
      .code(401)
      .header('X-Youji-Bootstrapped', bootstrapped ? '1' : '0')
      .send({
        detail: bootstrapped ? '需要设备授权' : '尚未绑定设备',
        bootstrapped,
      })
  })

  /**
   * liveness：进程活着就返回 200，不查依赖。
   * 编排层用它判断"要不要重启容器"，因此绝不能在依赖故障时失败。
   */
  app.get('/api/health', async () => ({ status: 'ok' }))

  /**
   * readiness：能否接受业务流量。正在关闭时返回 503，让负载均衡把流量摘走。
   * DB 只读探测一次，避免"进程活着但库坏了"仍被判为就绪。
   */
  app.get('/api/ready', async (_request, reply) => {
    if (isDraining()) {
      return reply.code(503).send({ status: 'draining' })
    }
    try {
      db.run(sql`select 1`)
    } catch (error) {
      return reply.code(503).send({ status: 'degraded', detail: '数据库不可用' })
    }
    return { status: 'ready' }
  })

  registerExternalToolsRoutes(app)
  registerDoctorRoutes(app, db)
  registerRemoteAccessRoutes(app, db)
  registerDeviceAccessRoutes(app, db)
  registerDeviceManageRoutes(app, db)
  registerSessionRoutes(app, db)
  registerSessionExtrasRoutes(app, db)
  registerWorkspacesRoutes(app, db)
  registerOpsWikiRoutes(app, db)
  registerOpsReportsRoutes(app, db)
  registerOpsChecksRoutes(app, db)
  registerOpsChangesRoutes(app, db, executor)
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
  registerSessionLeaseRoutes(app, db)
  registerRpcRoute(app, db, executor)
  registerApprovalRoutes(app, db)
  registerRpcRestBridge(app, db, executor)
  registerWebuiRoutes(app)

  return app
}
