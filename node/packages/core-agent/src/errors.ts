/** 展开 Node fetch / undici 错误的 cause 链，避免只剩一句无法定位的 "fetch failed"。 */
export function formatErrorWithCause(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const base = error.message || error.name || 'Error'
  const causes: string[] = []
  let current: unknown = (error as { cause?: unknown }).cause
  for (let depth = 0; depth < 3 && current; depth += 1) {
    if (current instanceof Error) {
      const code = (current as { code?: unknown }).code
      const part =
        typeof code === 'string' && code && !current.message.includes(code)
          ? `${code}: ${current.message}`
          : current.message || (typeof code === 'string' ? code : current.name)
      if (part && part !== base && !causes.includes(part)) causes.push(part)
      current = (current as { cause?: unknown }).cause
    } else if (typeof current === 'string' && current.trim()) {
      if (current !== base && !causes.includes(current)) causes.push(current)
      break
    } else {
      break
    }
  }
  return causes.length > 0 ? `${base} (${causes.join(' -> ')})` : base
}

/** 把上游模型故障翻译成用户能看懂的中文提示；普通错误返回 null。 */
export function friendlyModelError(error: unknown): string | null {
  const text = String(error ?? '')
  const lowered = text.toLowerCase()
  const has = (...items: string[]): boolean => items.some((item) => lowered.includes(item))

  if (has('proxy response (407)', '407 proxy', 'proxy authentication required')) {
    return '代理认证失败（HTTP 407），请检查设置中的网络代理用户名和密码。'
  }
  if (
    has(
      'model_not_found',
      'no available channel',
      'no available distributor',
      '无可用渠道',
      'distributor',
    )
  ) {
    return '当前模型暂时不可用（上游无可用渠道），请稍后重试或在设置中切换模型。'
  }
  if (has('insufficient quota', 'quota exceeded')) {
    return '当前模型额度不足，请充值或在设置中切换模型。'
  }
  if (has('invalid_api_key', 'invalid api key', 'unauthorized', '401')) {
    return '模型鉴权失败，请检查当前模型的 API Key 配置。'
  }
  if (has('rate limit', 'too many requests', '429')) {
    return '当前模型触发限流，请稍后重试或在设置中切换模型。'
  }
  if (has('503', 'service unavailable', 'overloaded', 'temporarily unavailable')) {
    return '当前模型服务暂时不可用，请稍后重试或在设置中切换模型。'
  }
  if (has('timeout', 'timed out', 'read timed out')) {
    return '模型响应超时，请稍后重试。'
  }
  if (has('connection error', 'connection refused', 'failed to connect', 'connect error')) {
    return '无法连接模型服务，请检查网络或稍后重试。'
  }
  return null
}
