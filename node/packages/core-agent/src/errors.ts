/** 把上游模型故障翻译成用户能看懂的中文提示；普通错误返回 null。 */
export function friendlyModelError(error: unknown): string | null {
  const text = String(error ?? '')
  const lowered = text.toLowerCase()
  const has = (...items: string[]): boolean => items.some((item) => lowered.includes(item))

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
