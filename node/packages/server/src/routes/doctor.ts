/**
 * 诊断端点：给用户一键自查"为什么连不上/用不了"。
 *
 * 与 /api/health、/api/ready 的区别：
 * - health/ready 给编排层用，只有 ok/not ok
 * - doctor 给人用，返回**每项检查的细节和修复建议**
 *
 * 安全性：不做任何写操作，不返回任何密钥；未认证时只返回最小信息。
 */

import { existsSync, statSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'

import type { OpsDatabase } from '@ops-agent/core-db'

import { dataDir } from '../auth'
import { countActiveDevices } from '../device-auth'
import { describeServerEnv, readServerEnv, validateServerEnv } from '../env'
import { isDraining } from '../shutdown'
import { resolveStorageTarget } from '../storage'
import { requestSchemeOf } from './remote-access'

export interface DoctorCheck {
  id: string
  label: string
  status: 'ok' | 'warn' | 'fail'
  detail: string
  hint?: string
}

function checkDatabase(db: OpsDatabase, authed: boolean): DoctorCheck {
  try {
    db.run(sql`select 1`)
    return {
      id: 'database',
      label: '数据库',
      status: 'ok',
      detail: '连接正常',
    }
  } catch (error) {
    return {
      id: 'database',
      label: '数据库',
      status: 'fail',
      detail: authed ? `无法查询：${(error as Error).message}` : '数据库不可用',
      hint: '检查数据目录是否可写、磁盘是否已满。',
    }
  }
}

function checkDataDir(authed: boolean): DoctorCheck {
  const dir = dataDir()
  try {
    if (!existsSync(dir)) {
      return {
        id: 'data-dir',
        label: '数据目录',
        status: 'fail',
        detail: authed ? `不存在：${dir}` : '数据目录不存在',
        hint: '确认 volume 已挂载；容器内应为 /data。',
      }
    }
    const stat = statSync(dir)
    if (!stat.isDirectory()) {
      return {
        id: 'data-dir',
        label: '数据目录',
        status: 'fail',
        detail: authed ? `不是目录：${dir}` : '数据目录不可用',
      }
    }
    return { id: 'data-dir', label: '数据目录', status: 'ok', detail: authed ? dir : '可用' }
  } catch (error) {
    return {
      id: 'data-dir',
      label: '数据目录',
      status: 'fail',
      detail: authed ? (error as Error).message : '数据目录不可用',
    }
  }
}

function checkScheme(authed: boolean): DoctorCheck {
  try {
    const target = resolveStorageTarget(process.env, {
      defaultPath: `${dataDir()}/ops-agent.db`,
    })
    return {
      id: 'storage',
      label: '存储',
      status: 'ok',
      detail: authed ? target.databasePath : '可用',
    }
  } catch (error) {
    return {
      id: 'storage',
      label: '存储',
      status: 'fail',
      detail: authed ? (error as Error).message : '存储配置不可用',
    }
  }
}

function checkDevices(db: OpsDatabase): DoctorCheck {
  const active = countActiveDevices(db)
  if (active === 0) {
    return {
      id: 'devices',
      label: '设备授权',
      status: 'warn',
      detail: '尚未绑定任何设备',
      hint: '用启动日志里的 bootstrap 令牌完成首次绑定。',
    }
  }
  return {
    id: 'devices',
    label: '设备授权',
    status: 'ok',
    detail: `已授权 ${active} 台设备`,
  }
}

function checkTls(request: any): DoctorCheck {
  const env = readServerEnv()
  const isHttps = requestSchemeOf(request) === 'https'

  if (env.publicUrl?.startsWith('https://') && !isHttps) {
    return {
      id: 'tls',
      label: 'HTTPS',
      status: 'fail',
      detail: '配置了 https 公网地址，但本次请求是明文',
      hint: '检查反向代理是否透传 X-Forwarded-Proto，以及 OPS_AGENT_TRUST_PROXY 是否已开启。',
    }
  }
  if (env.publicUrl?.startsWith('https://') && !env.trustProxy) {
    return {
      id: 'tls',
      label: 'HTTPS',
      status: 'warn',
      detail: '公网地址为 https，但未设置 OPS_AGENT_TRUST_PROXY=1',
      hint: '未信任转发头时，后端会认为请求是 http，Secure cookie 可能不生效。',
    }
  }
  if (isHttps) {
    return { id: 'tls', label: 'HTTPS', status: 'ok', detail: '当前请求经 HTTPS' }
  }
  return {
    id: 'tls',
    label: 'HTTPS',
    status: env.publicUrl ? 'warn' : 'ok',
    detail: env.publicUrl ? '公网地址未使用 HTTPS' : '仅本机访问，未启用 HTTPS',
    ...(env.publicUrl ? { hint: '对外提供服务应配置反向代理终结 TLS。' } : {}),
  }
}

function checkEnv(): DoctorCheck[] {
  const issues = validateServerEnv()
  const fatal = issues.filter((issue) => issue.level === 'fatal')
  if (fatal.length > 0) {
    return [
      {
        id: 'env',
        label: '配置',
        status: 'fail',
        detail: fatal.map((issue) => issue.message).join('；'),
        hint: fatal[0]?.hint,
      },
    ]
  }
  const warns = issues.filter((issue) => issue.level === 'warn')
  if (warns.length > 0) {
    return [
      {
        id: 'env',
        label: '配置',
        status: 'warn',
        detail: warns.map((issue) => issue.message).join('；'),
        hint: warns[0]?.hint,
      },
    ]
  }
  return [{ id: 'env', label: '配置', status: 'ok', detail: '未发现问题' }]
}

export function registerDoctorRoutes(app: FastifyInstance, db: OpsDatabase): void {
  app.get('/api/doctor', async (request: any) => {
    // 未认证时只给最基础的检查，避免把部署细节暴露给陌生人。
    const device = (request as any).device
    const authed = Boolean(device)

    const checks: DoctorCheck[] = [
      checkDatabase(db, authed),
      checkDataDir(authed),
      checkScheme(authed),
    ]
    if (authed) {
      checks.push(checkDevices(db), checkTls(request), ...checkEnv())
    }

    const summary = checks.some((item) => item.status === 'fail')
      ? 'fail'
      : checks.some((item) => item.status === 'warn')
        ? 'warn'
        : 'ok'

    return {
      status: summary,
      draining: isDraining(),
      ...(authed
        ? {
            config: describeServerEnv(),
            runtime: {
              mode: readServerEnv().mode,
              container: readServerEnv().container,
              node: process.version,
              uptimeSeconds: Math.round(process.uptime()),
            },
          }
        : {}),
      checks,
    }
  })
}
