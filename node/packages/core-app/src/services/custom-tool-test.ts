import { getCustomTool, getSecret, type OpsDatabase } from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'

/**
 * 自定义 HTTP 工具的连通性测试。
 *
 * 与 Python 一致：只测试只读 GET 工具；URL 模板参数从 arguments 填充；
 * 目标主机必须在 allowed_hosts 内；Headers 从 secrets 解密，不落日志。
 */

function renderUrl(
  template: string,
  args: Record<string, unknown>,
): { url: string; used: Set<string> } {
  const used = new Set<string>()
  const url = template.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, key: string) => {
    used.add(key)
    const value = args[key]
    if (value === undefined || value === null) {
      throw new RpcError('invalid_argument', `缺少参数 ${key}`)
    }
    return encodeURIComponent(String(value))
  })
  return { url, used }
}

export function createCustomToolTestService(
  db: OpsDatabase,
  deps: { decrypt(value: string): string },
) {
  return {
    'settings.custom-tools': {
      async test(payload: Record<string, unknown> | undefined) {
        const toolId = String(payload?.tool_id ?? '').trim()
        if (!toolId) throw new RpcError('invalid_argument', 'tool_id 不能为空')
        const tool = getCustomTool(db, toolId)
        if (!tool) throw new RpcError('not_found', '自定义工具不存在')
        if (!tool.readOnly || String(tool.method).toUpperCase() !== 'GET') {
          return { ok: false, error: '测试仅支持只读 GET 工具；写操作请通过智能体审批后执行' }
        }
        const arguments_ =
          payload?.arguments && typeof payload.arguments === 'object'
            ? (payload.arguments as Record<string, unknown>)
            : {}
        let rendered: { url: string; used: Set<string> }
        try {
          rendered = renderUrl(tool.url, arguments_)
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
        let parsed: URL
        try {
          parsed = new URL(rendered.url)
        } catch {
          return { ok: false, error: `URL 不合法：${rendered.url}` }
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return { ok: false, error: `不支持的协议：${parsed.protocol}` }
        }
        const allowed = (
          Array.isArray(tool.allowedHosts) ? (tool.allowedHosts as string[]) : []
        ).map((host) => host.toLowerCase())
        const host = parsed.hostname.toLowerCase()
        if (!host || !allowed.includes(host)) {
          return { ok: false, error: `目标主机 ${host} 不在允许列表` }
        }
        const headers: Record<string, string> = {}
        const secret = getSecret(db, `secret://custom_tool/${tool.id}/headers`)
        if (secret) {
          try {
            const parsedHeaders = JSON.parse(deps.decrypt(secret.ciphertext)) as unknown
            if (parsedHeaders && typeof parsedHeaders === 'object') {
              for (const [key, value] of Object.entries(parsedHeaders as Record<string, unknown>)) {
                headers[key] = String(value)
              }
            }
          } catch {
            return { ok: false, error: '无法解密工具 Header 配置' }
          }
        }
        const query: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(arguments_)) {
          if (!rendered.used.has(key)) query[key] = value
        }
        for (const [key, value] of Object.entries(query)) {
          parsed.searchParams.set(key, String(value))
        }
        try {
          const response = await fetch(parsed, {
            method: 'GET',
            headers,
            signal: AbortSignal.timeout(Math.max(1, Number(tool.timeoutSeconds ?? 20)) * 1000),
          })
          const text = (await response.text()).slice(0, 20_000)
          if (!response.ok) {
            return { ok: false, error: `HTTP ${response.status}: ${text.slice(0, 300)}` }
          }
          return { ok: true, output: text }
        } catch (error) {
          return {
            ok: false,
            error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
          }
        }
      },
    },
  }
}
