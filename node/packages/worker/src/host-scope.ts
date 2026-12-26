/**
 * 会话级服务器选择范围：composer 的服务器选择器写入 sessions.project_aliases。
 * 选中主机后，访问其他主机必须单独审批；未选中表示「全部环境」，保持原有策略。
 * 导入的服务器可能只在 ~/.ssh/config 里记录地址，因此别名匹配要同时解析 SSH HostName。
 */

import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface HostTargetLike {
  id: string
  alias: string
  address?: string | null
  configAlias?: string | null
}

export interface HostScopeOptions {
  addressForAlias?: (alias: string) => string | undefined
}

let sshAddressCache: { key: string; addresses: Map<string, string> } | null = null

/** 读取 ~/.ssh/config 中不带通配符的 Host→HostName 映射；按 mtime/size 缓存。 */
export function sshConfigAddresses(): Map<string, string> {
  const path = join(homedir(), '.ssh', 'config')
  let key = ''
  try {
    const stat = statSync(path)
    key = `${stat.mtimeMs}:${stat.size}`
  } catch {
    return new Map()
  }
  if (sshAddressCache?.key === key) return sshAddressCache.addresses
  const addresses = new Map<string, string>()
  let aliases: string[] = []
  try {
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
      const match = /^\s*(\w+)(?:\s+|\s*=\s*)(.*?)\s*(?:#.*)?$/.exec(line)
      if (!match) continue
      const directive = match[1]!.toLowerCase()
      const value = match[2]!.replace(/^(["'])(.*)\1$/, '$2').trim()
      if (directive === 'host') {
        aliases = value
          .split(/\s+/)
          .filter((alias) => alias && !/[*!?]/.test(alias))
          .map((alias) => alias.toLowerCase())
        continue
      }
      if (directive === 'hostname' && aliases.length > 0) {
        const address = value.toLowerCase()
        for (const alias of aliases) addresses.set(alias, address)
      }
    }
  } catch {
    return new Map()
  }
  sshAddressCache = { key, addresses }
  return addresses
}

export function sshConfigAddress(alias: string): string | undefined {
  const name = alias.trim().toLowerCase()
  if (!name) return undefined
  return sshConfigAddresses().get(name)
}

export function selectedHostScopes(aliases: readonly string[] | null | undefined): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const alias of aliases ?? []) {
    const value = String(alias ?? '').trim()
    if (!value) continue
    const key = value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(value)
  }
  return result
}

/** 按 ID/别名/直连地址/configAlias/SSH 配置地址解析目标。 */
export function findHostTarget(
  targets: readonly HostTargetLike[],
  host: string,
  options: HostScopeOptions = {},
): HostTargetLike | null {
  const requested = host.trim().toLowerCase()
  if (!requested) return null
  const resolve = options.addressForAlias ?? sshConfigAddress
  for (const target of targets) {
    const values = [target.id, target.alias, target.address, target.configAlias]
    if (values.some((value) => value?.trim().toLowerCase() === requested)) return target
  }
  for (const target of targets) {
    const address = resolve(target.configAlias?.trim() || target.alias)
    if (address && address.trim().toLowerCase() === requested) return target
  }
  return null
}

/** 返回 true 表示请求主机不在会话选择范围内。空选择或空主机不拦截。 */
export function hostOutsideSelection(
  selected: readonly string[],
  targets: readonly HostTargetLike[],
  host: string,
  options: HostScopeOptions = {},
): boolean {
  const requested = host.trim().toLowerCase()
  if (selected.length === 0 || !requested) return false
  const resolve = options.addressForAlias ?? sshConfigAddress
  const allowed = new Set<string>()
  for (const alias of selected) {
    const key = alias.toLowerCase()
    allowed.add(key)
    const target = targets.find((item) => item.alias.toLowerCase() === key)
    if (target) {
      allowed.add(target.id.toLowerCase())
      if (target.address?.trim()) allowed.add(target.address.trim().toLowerCase())
    }
    const address = resolve(target?.configAlias?.trim() || alias)
    if (address?.trim()) allowed.add(address.trim().toLowerCase())
  }
  if (allowed.has(requested)) return false
  const resolved = findHostTarget(targets, host, { addressForAlias: resolve })
  if (!resolved) return true
  return ![resolved.id, resolved.alias, resolved.address ?? ''].some(
    (value) => value && allowed.has(value.trim().toLowerCase()),
  )
}