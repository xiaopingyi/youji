const SECRET_RULES: Array<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    pattern:
      /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)\b\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]{4,})/gi,
    replacement: '$1=[REDACTED]',
  },
  {
    pattern: /\b(cookie|authorization)\b\s*[:=]\s*[^\n;]{8,}/gi,
    replacement: '$1=[REDACTED]',
  },
  {
    pattern: /\b(postgres(?:ql)?|mysql|mongodb|redis|amqp):\/\/[^\s:@/]+:[^\s@/]+@/gi,
    replacement: '$1://[REDACTED]@',
  },
]

/** 密码/Token/私钥/Cookie 统一脱敏；写镜像和审计快照都走这里。 */
export function redactSecrets(text: string): { text: string; findings: number } {
  let output = String(text ?? '')
  let findings = 0
  for (const rule of SECRET_RULES) {
    output = output.replace(rule.pattern, (...args) => {
      findings += 1
      if (rule.replacement.includes('$1')) {
        const first = String(args[1] ?? '')
        return rule.replacement.replace('$1', first)
      }
      return rule.replacement
    })
  }
  return { text: output, findings }
}

/** 递归脱敏后再序列化，避免审计日志保存明文密码。 */
export function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]'
  if (typeof value === 'string') return redactSecrets(value).text
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, depth + 1))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactDeep(item, depth + 1)
    }
    return out
  }
  return value
}
