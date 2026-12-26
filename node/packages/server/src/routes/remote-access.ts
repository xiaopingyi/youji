/**
 * 远程访问方式的路由。
 *
 * 只暴露"当前是什么状态、能不能开"，不代劳做危险操作：
 * - 本机：默认，无需操作
 * - 局域网：需要改监听地址 + Host 白名单（重启生效）
 * - 公网：需要反向代理，通过 SecurityReadiness 才允许
 *
 * 为什么不在这里直接改监听地址：
 * 改 `OPS_AGENT_HOST` 需要重启进程，在请求里改环境变量会让人误以为"已经生效了"。
 * 所以这里只做**检查与指引**，实际配置由用户写进 .env / compose，重启后生效。
 */

import type { FastifyInstance } from 'fastify'
import type { OpsDatabase } from '@ops-agent/core-db'

import { HttpError } from '../views'
import { readServerEnv } from '../env'
import { evaluateReadiness, currentExposure } from '../security-readiness'

export type AccessKind = 'local' | 'lan' | 'public'

export interface AccessStatus {
  kind: AccessKind
  /** 是否需要重启才能生效（改了 .env 但尚未重启） */
  restartRequired: boolean
  hints: string[]
}

/**
 * 判断请求实际使用的协议。
 * 只有配置了 TRUST_PROXY 时才采信 X-Forwarded-Proto，否则视为可伪造。
 */
export function requestSchemeOf(request: any): 'http' | 'https' {
  const env = readServerEnv()
  if (env.trustProxy) {
    const forwarded = String(request.headers['x-forwarded-proto'] ?? '')
      .split(',')[0]
      ?.trim()
      .toLowerCase()
    if (forwarded === 'https' || forwarded === 'http') return forwarded
  }
  return request.protocol === 'https' ? 'https' : 'http'
}

export function registerRemoteAccessRoutes(app: FastifyInstance, db: OpsDatabase): void {
  /** 当前访问方式与安全就绪状态。认证后可见。 */
  app.get('/api/remote-access', async (request: any) => {
    const env = readServerEnv()
    const scheme = requestSchemeOf(request)
    const report = evaluateReadiness({ db, requestScheme: scheme, env })

    const hints: string[] = []
    if (!env.publicUrl && env.host === '0.0.0.0') {
      hints.push('当前允许局域网访问；如需公网访问，请配置反向代理与 OPS_AGENT_PUBLIC_URL。')
    }
    if (report.exposure === 'public' && !report.ready) {
      hints.push('公网访问已配置但存在安全阻塞项，请先按提示修复。')
    }

    return {
      exposure: currentExposure(env),
      requestScheme: scheme,
      ready: report.ready,
      blockers: report.blockers,
      checks: report.checks,
      hints,
      // 供 UI 展示"改这几项要重启"
      config: {
        host: env.host,
        port: env.port,
        publicUrl: env.publicUrl,
        trustProxy: env.trustProxy,
        allowedHosts: env.allowedHosts,
      },
    }
  })

  /**
   * 开启公网的"预检"。不改变任何配置，只回答"能不能开、差什么"。
   * 前端在用户点按钮时调用，未通过就展示阻塞项而不是放行。
   */
  app.post('/api/remote-access/check', async (request: any) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    const target = String(body.target ?? 'public')
    if (target !== 'public' && target !== 'lan' && target !== 'local') {
      throw new HttpError(400, 'target 只能是 local / lan / public')
    }

    const env = readServerEnv()
    const scheme = requestSchemeOf(request)
    const report = evaluateReadiness({ db, requestScheme: scheme, env })

    // 从本机点"开公网"时请求多半是 http，此时按配置判断，避免误报。
    const effectiveReport =
      target === 'public' && scheme === 'http' && env.publicUrl?.startsWith('https://')
        ? evaluateReadiness({ db, requestScheme: undefined, env })
        : report

    return {
      target,
      allowed: target === 'local' ? true : effectiveReport.ready,
      blockers: effectiveReport.blockers,
      checks: effectiveReport.checks,
    }
  })
}
