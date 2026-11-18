import type { OpsDatabase } from '../client'
import { listOtpCredentials } from './artifacts'
import { listConnectionLinks } from './connection-links'
import { listAccessNodes, listServerTargets } from './connection-targets'

export interface ConnectionGroupInfo {
  name: string
  servers: number
  nodes: number
  links: number
  otp: number
  total: number
}

/** 与 Python 版契约一致：按分组聚合服务器/接入节点/连接链路/动态口令数量。 */
export function listConnectionGroupInfos(db: OpsDatabase): ConnectionGroupInfo[] {
  const groups = new Map<string, ConnectionGroupInfo>()
  const bump = (kind: 'servers' | 'nodes' | 'links' | 'otp', rawName: string | null) => {
    const name = (rawName ?? '').trim()
    if (!name) return
    const entry =
      groups.get(name) ?? { name, servers: 0, nodes: 0, links: 0, otp: 0, total: 0 }
    entry[kind] += 1
    entry.total += 1
    groups.set(name, entry)
  }
  for (const row of listServerTargets(db)) {
    if (!row.jumpOnly) bump('servers', row.groupName)
  }
  for (const row of listAccessNodes(db)) bump('nodes', row.groupName)
  for (const row of listConnectionLinks(db)) bump('links', row.groupName)
  for (const row of listOtpCredentials(db)) bump('otp', row.groupName)
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name))
}
