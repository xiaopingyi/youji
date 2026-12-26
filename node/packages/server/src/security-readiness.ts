/**
 * 安全就绪检查（SecurityReadiness）。
 *
 * 目的：把"开公网前要做什么"从 README 里的一段文字，变成**代码里的强制闸门**。
 * 用户点"开启公网访问"时，required 项未全通过就拒绝——而不是弹个提示让他自己决定。
 *
 * 为什么需要这个：
 * 一个能执行命令的运维 Agent 暴露到公网，后果是灾难级的。但用户通常不知道
 * "需要 HTTPS""需要绑定设备""需要设 Host 白名单"。与其在文档里写十条注意事项，
 * 不如让系统直接拦住他，并告诉他差什么。
 *
 * 检查分两类：
 * - required：不过就不允许开启公网（安全底线）
 * - advisory：只提示，不阻断（加固建议）
 */

import { existsSync } from 'node:fs'

import type { OpsDatabase } from '@ops-agent/core-db'

import { dataDir } from './auth'
import { countActiveDevices, listDevices } from './device-auth'
import { isLoopbackHost, readServerEnv, type ServerEnv } from './env'

export type CheckStatus = 'pass' | 'fail' | 'warn' | 'unknown'

export interface ReadinessCheck {
  id: string
  label: string
  /** required 不通过 = 禁止开启公网 */
  required: boolean
  status: CheckStatus
  detail: string
  /** 用户该怎么修；status 非 pass 时应给出 */
  fix?: string
  /** 无法自动判定时，说明要人工确认什么 */
  manual?: boolean
}

export interface ReadinessReport {
  /** 是否允许开启公网访问 */
  ready: boolean
  /** 阻塞项（required 且未通过） */
  blockers: ReadinessCheck[]
  /** 全部检查结果 */
  checks: ReadinessCheck[]
  /** 当前暴露程度 */
  exposure: 'local' | 'lan' | 'public'
}

export interface ReadinessOptions {
  db: OpsDatabase
  /** 本次请求是否经 HTTPS（由调用方从请求头判断，比配置更可信） */
  requestScheme?: 'http' | 'https'
  env?: ServerEnv
}

/** 判断当前监听范围。 */
export function currentExposure(env: ServerEnv): ReadinessReport['exposure'] {
  if (isLoopbackHost(env.host)) return 'local'
  if (env.publicUrl) return 'public'
  return 'lan'
}

function checkDevicesBound(db: OpsDatabase): ReadinessCheck {
  const active = countActiveDevices(db)
  if (active === 0) {
    return {
      id: 'devices-bound',
      label: '已完成设备绑定',
      required: true,
      status: 'fail',
      detail: '尚未绑定任何设备',
      fix: '在「设备」页用启动日志里的 bootstrap 令牌完成首次绑定。',
    }
  }
  return {
    id: 'devices-bound',
    label: '已完成设备绑定',
    required: true,
    status: 'pass',
    detail: `已授权 ${active} 台设备`,
  }
}

function checkAdminPresent(db: OpsDatabase): ReadinessCheck {
  const admins = listDevices(db).filter(
    (device) => device.status === 'active' && device.role === 'admin',
  )
  if (admins.length === 0) {
    return {
      id: 'admin-present',
      label: '存在管理员设备',
      required: true,
      status: 'fail',
      detail: '没有可用的管理员设备',
      fix: '把一个可信设备提升为管理员；否则无人能撤销出问题的设备。',
    }
  }
  return {
    id: 'admin-present',
    label: '存在管理员设备',
    required: true,
    status: 'pass',
    detail: `${admins.length} 台管理员设备`,
  }
}

/**
 * HTTPS 检查。
 * 以**请求实际使用的协议**为准，而不是只看配置：
 * 配置里写了 https 但实际请求是明文，说明反代没配好——这恰恰是最危险的状态。
 */
function checkHttps(requestScheme: 'http' | 'https' | undefined, env: ServerEnv): ReadinessCheck {
  const declared = env.publicUrl?.startsWith('https://') ?? false

  if (requestScheme === 'https') {
    return {
      id: 'https',
      label: '已启用 HTTPS',
      required: true,
      status: 'pass',
      detail: '当前请求经 HTTPS',
    }
  }

  if (!requestScheme) {
    // 无法判定（例如从本机点按钮时）
    if (declared) {
      return {
        id: 'https',
        label: '已启用 HTTPS',
        required: true,
        status: 'pass',
        detail: `已配置 ${env.publicUrl}`,
      }
    }
    return {
      id: 'https',
      label: '已启用 HTTPS',
      required: true,
      status: 'fail',
      detail: '未配置 HTTPS 公网地址',
      fix: '配置反向代理并设置 OPS_AGENT_PUBLIC_URL=https://你的域名。',
    }
  }

  // 实际是 http
  return {
    id: 'https',
    label: '已启用 HTTPS',
    required: true,
    status: 'fail',
    detail: '当前请求是明文 HTTP，凭据会在网络上裸传',
    fix: '用反向代理终结 TLS，并设置 OPS_AGENT_TRUST_PROXY=1 让后端识别 https。',
  }
}

/** 反向代理配置是否自洽：声明了 https 却没信任转发头，Secure cookie 会失效。 */
function checkProxyConsistency(
  requestScheme: 'http' | 'https' | undefined,
  env: ServerEnv,
): ReadinessCheck {
  const declared = env.publicUrl?.startsWith('https://') ?? false

  if (declared && !env.trustProxy) {
    return {
      id: 'proxy-consistency',
      label: '反向代理配置一致',
      required: true,
      status: 'fail',
      detail: '配置了 https 公网地址，但 OPS_AGENT_TRUST_PROXY 未开启',
      fix: '设置 OPS_AGENT_TRUST_PROXY=1。否则后端认为请求是 http，Secure cookie 不生效，登录会反复失效。',
    }
  }

  if (!declared && requestScheme === 'https') {
    // 反代已生效但没声明公网地址：不阻断，提示补配置
    return {
      id: 'proxy-consistency',
      label: '反向代理配置一致',
      required: true,
      status: 'warn',
      detail: '请求已经过 HTTPS，但未设置 OPS_AGENT_PUBLIC_URL',
      fix: '补上 OPS_AGENT_PUBLIC_URL，便于生成正确链接与诊断。',
    }
  }

  return {
    id: 'proxy-consistency',
    label: '反向代理配置一致',
    required: true,
    status: 'pass',
    detail: env.trustProxy ? '已信任转发头' : '未使用反向代理',
  }
}

/** Host 白名单：防 DNS Rebinding。用域名访问时必须配。 */
function checkAllowedHosts(env: ServerEnv): ReadinessCheck {
  if (env.allowedHosts.length > 0) {
    return {
      id: 'allowed-hosts',
      label: '已配置 Host 白名单',
      required: true,
      status: 'pass',
      detail: env.allowedHosts.join(', '),
    }
  }
  return {
    id: 'allowed-hosts',
    label: '已配置 Host 白名单',
    required: true,
    status: 'fail',
    detail: '未设置 OPS_AGENT_ALLOWED_HOSTS',
    fix: '把访问用的域名加入 OPS_AGENT_ALLOWED_HOSTS，否则存在 DNS Rebinding 风险。',
  }
}

/** 数据目录是否持久化（容器部署最容易踩）。 */
function checkDataPersisted(): ReadinessCheck {
  const dir = dataDir()
  if (!existsSync(dir)) {
    return {
      id: 'data-persisted',
      label: '数据目录可用',
      required: true,
      status: 'fail',
      detail: `数据目录不存在：${dir}`,
      fix: '检查 volume 是否已挂载（容器内应为 /data）。',
    }
  }
  return {
    id: 'data-persisted',
    label: '数据目录可用',
    required: true,
    status: 'pass',
    detail: dir,
  }
}

/** 加固建议：不阻断，但值得做。 */
function advisoryChecks(db: OpsDatabase): ReadinessCheck[] {
  const devices = listDevices(db).filter((device) => device.status === 'active')
  const allAdmin = devices.length > 0 && devices.every((device) => device.role === 'admin')

  const checks: ReadinessCheck[] = []

  if (allAdmin) {
    checks.push({
      id: 'least-privilege',
      label: '最小权限',
      required: false,
      status: 'warn',
      detail: '所有设备都是管理员',
      fix: '手机等不常操作的设备建议降为「只读」，减少凭证泄漏后的影响面。',
    })
  } else {
    checks.push({
      id: 'least-privilege',
      label: '最小权限',
      required: false,
      status: 'pass',
      detail: '存在非管理员设备',
    })
  }

  checks.push({
    id: 'audit-available',
    label: '审计可用',
    required: false,
    status: 'pass',
    detail: '运行与登录事件会写入本地数据库',
  })

  return checks
}

/**
 * 执行全部检查。
 * @param options.requestScheme 本次请求真实使用的协议（优先于配置判断）
 */
export function evaluateReadiness(options: ReadinessOptions): ReadinessReport {
  const env = options.env ?? readServerEnv()
  const { db, requestScheme } = options

  const checks: ReadinessCheck[] = [
    checkDevicesBound(db),
    checkAdminPresent(db),
    checkHttps(requestScheme, env),
    checkProxyConsistency(requestScheme, env),
    checkAllowedHosts(env),
    checkDataPersisted(),
    ...advisoryChecks(db),
  ]

  const blockers = checks.filter(
    (check) => check.required && (check.status === 'fail' || check.status === 'unknown'),
  )

  return {
    ready: blockers.length === 0,
    blockers,
    checks,
    exposure: currentExposure(env),
  }
}
