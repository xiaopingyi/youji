/**
 * 设备接入路由。
 *
 * 入口：
 * - `/api/device-access/status`  公开：告诉前端当前处于"未绑定 / 已绑定 / 待确认"哪个状态
 * - `/api/device-access/bootstrap` 公开但需一次性 bootstrap token：绑定第一台设备
 * - `/api/device-access/request`   公开：新设备申请接入（进入主设备待确认队列，限流 + 队列上限）
 * - `/api/device-access/claim`     公开：设备轮询自己是否被批准
 * - `/api/device-access/pending`   需 admin：待确认请求列表
 *
 * 管理面（设备列表、批准、撤销）在 `/api/devices`，需要已认证且 admin。
 */

import type { OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'

import { HttpError } from '../views'
import { DEVICE_COOKIE } from '../device-constants'
import { readServerEnv } from '../env'
import {
  DEVICE_ROLES,
  MAX_PENDING_REQUESTS,
  approveRequest,
  bindFirstDevice,
  bootstrapTokenMatches,
  cancelAccessRequest,
  claimApprovedRequest,
  countActiveDevices,
  countPendingRequests,
  createAccessRequest,
  denyRequest,
  listDevices,
  listRequests,
  renameDevice,
  revokeDevice,
  setDeviceRole,
  type DeviceRole,
} from '../device-auth'
import { requestSchemeOf } from './remote-access'

const DEVICE_COOKIE_MAX_AGE = 60 * 60 * 24 * 365

function cookieHeader(token: string, secure: boolean): string {
  const parts = [
    `${DEVICE_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${DEVICE_COOKIE_MAX_AGE}`,
  ]
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

/** 判断是否 HTTPS（含反代终结）；只有 OPS_AGENT_TRUST_PROXY=1 时才采信转发头。 */
function isSecureRequest(request: any): boolean {
  return requestSchemeOf(request) === 'https'
}

function platformOf(request: any): string | null {
  const ua = String(request.headers['user-agent'] ?? '').toLowerCase()
  if (!ua) return null
  if (ua.includes('iphone') || ua.includes('ipad')) return 'ios'
  if (ua.includes('android')) return 'android'
  if (ua.includes('mac os')) return 'macos'
  if (ua.includes('windows')) return 'windows'
  if (ua.includes('linux')) return 'linux'
  return 'web'
}

function clientIpOf(request: any): string | null {
  if (readServerEnv().trustProxy) {
    const forwarded = String(request.headers['x-forwarded-for'] ?? '').split(',')[0]?.trim()
    if (forwarded) return forwarded
  }
  return request.ip ?? null
}

const REQUEST_RATE_WINDOW_MS = 10 * 60 * 1000
const REQUEST_RATE_MAX = 10

export function registerDeviceAccessRoutes(app: FastifyInstance, db: OpsDatabase): void {
  // 公开申请端点的按 IP 滑动窗口限流；状态放在闭包里，每个 app 实例独立。
  const requestAttempts = new Map<string, number[]>()
  const allowRequestAttempt = (ip: string): boolean => {
    const now = Date.now()
    const cutoff = now - REQUEST_RATE_WINDOW_MS
    const recent = (requestAttempts.get(ip) ?? []).filter((at) => at > cutoff)
    if (recent.length >= REQUEST_RATE_MAX) {
      requestAttempts.set(ip, recent)
      return false
    }
    recent.push(now)
    requestAttempts.set(ip, recent)
    if (requestAttempts.size > 1000) {
      for (const [key, times] of requestAttempts) {
        if (!times.some((at) => at > cutoff)) requestAttempts.delete(key)
      }
    }
    return true
  }
  /**
   * 状态查询。不泄露设备详情，只说"当前处于什么阶段"。
   * `secureCookie` 让前端知道这次绑定是否会带上 Secure 标记（HTTP 下不能带，否则 cookie 不生效）。
   */
  app.get('/api/device-access/status', async (request: any) => {
    const active = countActiveDevices(db)
    return {
      bootstrapped: active > 0,
      deviceCount: active,
      secureCookie: isSecureRequest(request),
    }
  })

  /** 绑定第一台设备。仅在零设备时可用，需要一次性 bootstrap token。 */
  app.post('/api/device-access/bootstrap', async (request: any, reply: any) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    if (countActiveDevices(db) > 0) {
      throw new HttpError(409, '设备已绑定，请从已绑定设备申请接入')
    }
    const supplied = String(body.token ?? '').trim()
    if (!bootstrapTokenMatches(supplied)) {
      throw new HttpError(401, 'bootstrap token 无效或已作废')
    }
    const { device, token } = bindFirstDevice(db, {
      name: body.name ? String(body.name) : undefined,
      platform: platformOf(request),
      inventory: {
        userAgent: request.headers['user-agent'] ?? null,
        clientIp: clientIpOf(request),
      },
    })
    reply.header('Set-Cookie', cookieHeader(token, isSecureRequest(request)))
    // 返回 token 让桌面端可写入系统钥匙串；浏览器端仍以 HttpOnly cookie 为准。
    return { device, token, bootstrapped: true }
  })

  /**
   * 新设备申请接入。返回 requestId 与 token，设备需自行保存 token（用于后续 claim）。
   * 若尚无任何设备，直接提示走 bootstrap，避免死锁。
   */
  app.post('/api/device-access/request', async (request: any, reply: any) => {
    if (countActiveDevices(db) === 0) {
      throw new HttpError(409, '尚未绑定任何设备，请先用 bootstrap token 绑定第一台')
    }
    const ip = clientIpOf(request) ?? 'unknown'
    if (!allowRequestAttempt(ip)) {
      reply.header('Retry-After', String(Math.ceil(REQUEST_RATE_WINDOW_MS / 1000)))
      throw new HttpError(429, '接入申请过于频繁，请稍后再试')
    }
    if (countPendingRequests(db) >= MAX_PENDING_REQUESTS) {
      throw new HttpError(429, '待确认的接入请求过多，请先在已绑定设备上处理')
    }
    const body = (request.body ?? {}) as Record<string, unknown>
    const { request: created, token } = createAccessRequest(db, {
      name: body.name ? String(body.name) : undefined,
      platform: platformOf(request),
      userAgent: String(request.headers['user-agent'] ?? '') || null,
      clientIp: clientIpOf(request),
    })
    return { request: created, token }
  })

  /** 待确认列表。仅管理员设备可见；普通设备走 /api/devices。 */
  app.get('/api/device-access/pending', async (request: any) => {
    const device = request.device
    if (!device || device.role !== 'admin') {
      throw new HttpError(403, '仅管理员设备可查看待确认请求')
    }
    return listRequests(db, { status: 'pending' }).map((item) => ({
      id: item.id,
      code: item.code,
      name: item.name,
      platform: item.platform,
      clientIp: item.clientIp,
      createdAt: item.createdAt,
    }))
  })

  /** 设备端取消自己的待确认请求，避免管理员队列里留下已放弃的请求。 */
  app.post('/api/device-access/cancel', async (request: any) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    const requestId = String(body.request_id ?? '').trim()
    const token = String(body.token ?? '').trim()
    if (!requestId || !token) throw new HttpError(400, '缺少 request_id 或 token')
    return { canceled: cancelAccessRequest(db, requestId, token) }
  })

  /**
   * 设备轮询自己的批准状态。批准后把凭证写进 cookie 并返回设备信息。
   * 未批准时返回 `{ status: 'pending' }`，前端继续等待。
   *
   * 用 POST + body 而非 GET + query：凭证放 URL 会被请求日志、
   * 反向代理访问日志和浏览器历史记录带走。
   */
  app.post('/api/device-access/claim', async (request: any, reply: any) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    const requestId = String(body.request_id ?? '').trim()
    const token = String(body.token ?? '').trim()
    if (!requestId || !token) throw new HttpError(400, '缺少 request_id 或 token')

    const result = claimApprovedRequest(db, requestId, token)
    if (result.status !== 'approved') return { status: result.status }

    reply.header('Set-Cookie', cookieHeader(token, isSecureRequest(request)))
    return { status: 'approved' as const, device: result.device }
  })
}

/** 设备管理路由（需认证 + admin），单独注册以便复用时加权限。 */
export function registerDeviceManageRoutes(app: FastifyInstance, db: OpsDatabase): void {
  const requireAdmin = (request: any): void => {
    const device = (request as any).device
    if (!device || device.role !== 'admin') {
      throw new HttpError(403, '仅管理员设备可管理设备')
    }
  }

  app.get('/api/devices', async (request: any) => {
    requireAdmin(request)
    return {
      devices: listDevices(db),
      pending: listRequests(db, { status: 'pending' }),
      currentDeviceId: (request as any).device?.deviceId ?? null,
    }
  })

  app.post('/api/devices/requests/:requestId/approve', async (request: any) => {
    requireAdmin(request)
    const body = (request.body ?? {}) as Record<string, unknown>
    const role = (body.role ? String(body.role) : 'viewer') as DeviceRole
    if (!DEVICE_ROLES.includes(role)) throw new HttpError(400, '角色不合法')
    const device = approveRequest(db, String(request.params.requestId), role)
    if (!device) throw new HttpError(404, '请求不存在或已处理')
    return { device }
  })

  app.post('/api/devices/requests/:requestId/deny', async (request: any) => {
    requireAdmin(request)
    if (!denyRequest(db, String(request.params.requestId))) {
      throw new HttpError(404, '请求不存在或已处理')
    }
    return { denied: true }
  })

  app.delete('/api/devices/:deviceId', async (request: any) => {
    requireAdmin(request)
    const deviceId = String(request.params.deviceId)
    if (deviceId === (request as any).device?.deviceId) {
      throw new HttpError(400, '不能撤销当前正在使用的设备')
    }
    if (!revokeDevice(db, deviceId)) throw new HttpError(404, '设备不存在或已撤销')
    return { id: deviceId, revoked: true }
  })

  app.patch('/api/devices/:deviceId', async (request: any) => {
    requireAdmin(request)
    const deviceId = String(request.params.deviceId)
    const body = (request.body ?? {}) as Record<string, unknown>
    if (body.name !== undefined) {
      if (!renameDevice(db, deviceId, String(body.name))) throw new HttpError(404, '设备不存在')
    }
    if (body.role !== undefined) {
      const role = String(body.role) as DeviceRole
      if (!DEVICE_ROLES.includes(role)) throw new HttpError(400, '角色不合法')
      if (!setDeviceRole(db, deviceId, role)) {
        throw new HttpError(400, '设备不存在，或不能降级最后一台管理员设备')
      }
    }
    return { device: listDevices(db).find((item) => item.id === deviceId) ?? null }
  })
}
