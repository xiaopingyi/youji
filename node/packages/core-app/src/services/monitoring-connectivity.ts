import { getMonitorSource, type MonitorSourceRow, type OpsDatabase } from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'

/**
 * 监控源连通性测试（移植 backend/src/ops_agent/ops/connectors.py 的 test 路径）。
 *
 * 只做“查询一次并返回样例”，不落样本、不评估告警；同步（sync）仍依赖尚未迁移的
 * 告警判定与通知链路，保持显式 unavailable。
 */

export const DEFAULT_PROMETHEUS_QUERIES: Record<string, string> = {
  'cpu.percent': '100 - (avg by(instance) (rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)',
  'memory.percent': '(1 - (node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)) * 100',
}

export const DEFAULT_ZABBIX_QUERIES: Record<string, string> = {
  'cpu.percent': 'system.cpu.util',
  'memory.percent': 'vm.memory.utilization',
  'disk.percent': 'vfs.fs.size[*,pused]',
  'load.1': 'system.cpu.load[percpu,avg1]',
}

const TIMEOUT_MS = 10_000

class ConnectorError extends Error {}

export async function prometheusInstant(
  baseUrl: string,
  promql: string,
  token: string | null,
): Promise<Array<{ instance: string; value: number; labels: Record<string, unknown> }>> {
  const url = `${baseUrl.replace(/\/+$/, '')}/api/v1/query?query=${encodeURIComponent(promql)}`
  let response: Response
  try {
    response = await fetch(url, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (error) {
    throw new ConnectorError(
      `请求 Prometheus 失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!response.ok) throw new ConnectorError(`Prometheus 返回 HTTP ${response.status}`)
  const payload = (await response.json().catch(() => null)) as {
    status?: string
    error?: string
    data?: { result?: unknown[] }
  } | null
  if (!payload) throw new ConnectorError('Prometheus 返回了无法解析的响应')
  if (payload.status !== 'success') {
    throw new ConnectorError(`Prometheus 查询失败：${payload.error ?? payload.status ?? 'unknown'}`)
  }
  const rows: Array<{ instance: string; value: number; labels: Record<string, unknown> }> = []
  for (const item of payload.data?.result ?? []) {
    if (!item || typeof item !== 'object') continue
    const record = item as { metric?: Record<string, unknown>; value?: unknown[] }
    const labels = record.metric ?? {}
    const pair = record.value ?? []
    if (pair.length < 2) continue
    const value = Number(pair[1])
    if (!Number.isFinite(value)) continue
    rows.push({
      instance: String(labels.instance ?? labels.node ?? ''),
      value,
      labels,
    })
  }
  return rows
}

async function zabbixRequest(
  baseUrl: string,
  method: string,
  params: Record<string, unknown>,
  token: string | null,
): Promise<unknown> {
  const url = `${baseUrl.replace(/\/+$/, '')}/api_jsonrpc.php`
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json-rpc',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (error) {
    throw new ConnectorError(
      `请求 Zabbix 失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!response.ok) throw new ConnectorError(`Zabbix 返回 HTTP ${response.status}`)
  const data = (await response.json().catch(() => null)) as {
    result?: unknown
    error?: { data?: string; message?: string }
  } | null
  if (!data) throw new ConnectorError('Zabbix 返回了无法解析的响应')
  if (data.error) {
    throw new ConnectorError(
      `Zabbix API 错误：${data.error.data ?? data.error.message ?? 'unknown'}`,
    )
  }
  return data.result ?? data
}

export async function zabbixItemRows(
  baseUrl: string,
  itemKey: string,
  token: string | null,
): Promise<Array<{ host: string; key: string; value: number }>> {
  const params: Record<string, unknown> = {
    output: ['itemid', 'hostid', 'key_', 'name', 'lastvalue', 'units'],
    selectHosts: ['host', 'name'],
  }
  if (itemKey.includes('*')) {
    params.search = { key_: itemKey }
    params.searchWildcardsEnabled = true
  } else {
    params.filter = { key_: [itemKey] }
  }
  const result = await zabbixRequest(baseUrl, 'item.get', params, token)
  if (!Array.isArray(result)) throw new ConnectorError('Zabbix item.get 返回格式不正确')
  const rows: Array<{ host: string; key: string; value: number }> = []
  for (const item of result) {
    if (!item || typeof item !== 'object') continue
    const record = item as { lastvalue?: unknown; key_?: unknown; hosts?: Array<{ host?: string }> }
    if (record.lastvalue === null || record.lastvalue === '') continue
    const value = Number(record.lastvalue)
    if (!Number.isFinite(value)) continue
    rows.push({
      host: String(record.hosts?.[0]?.host ?? ''),
      key: String(record.key_ ?? ''),
      value,
    })
  }
  return rows
}

function sourceQueries(source: MonitorSourceRow): Record<string, string> {
  const queries = source.queries
  if (queries && typeof queries === 'object' && Object.keys(queries).length > 0) {
    return Object.fromEntries(
      Object.entries(queries as Record<string, unknown>).map(([key, value]) => [
        key,
        String(value),
      ]),
    )
  }
  return source.kind === 'zabbix' ? DEFAULT_ZABBIX_QUERIES : DEFAULT_PROMETHEUS_QUERIES
}

export function createMonitoringConnectivityService(
  db: OpsDatabase,
  deps: { decrypt(value: string): string },
) {
  return {
    'ops.monitor-sources': {
      async test(payload: Record<string, unknown> | undefined) {
        const sourceId = String(payload?.source_id ?? '').trim()
        if (!sourceId) throw new RpcError('invalid_argument', 'source_id 不能为空')
        const source = getMonitorSource(db, sourceId)
        if (!source) throw new RpcError('not_found', '数据源不存在')
        const token = source.tokenCiphertext ? deps.decrypt(source.tokenCiphertext) : null
        const queries = sourceQueries(source)
        const entries = Object.entries(queries)
        if (entries.length === 0) throw new RpcError('invalid_argument', '数据源还没有配置查询')
        const checks: Array<Record<string, unknown>> = []
        for (const [metric, query] of entries) {
          try {
            if (source.kind === 'zabbix') {
              const rows = await zabbixItemRows(source.baseUrl, query, token)
              checks.push({ metric, ok: true, series: rows.length, sample: rows.slice(0, 3) })
            } else if (source.kind === 'prometheus') {
              const rows = await prometheusInstant(source.baseUrl, query, token)
              checks.push({ metric, ok: true, series: rows.length, sample: rows.slice(0, 3) })
            } else {
              throw new ConnectorError(`不支持的数据源类型：${source.kind}`)
            }
          } catch (error) {
            checks.push({
              metric,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
        return { ok: checks.every((check) => check.ok), checks }
      },
    },
  }
}
