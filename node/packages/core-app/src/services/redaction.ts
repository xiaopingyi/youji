/** 通用文本脱敏：凭据、私钥、URL 内嵌密码、云密钥与环境变量式密钥。 */
export function redactText(text: string): string {
  return text
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[PRIVATE KEY REDACTED]')
    .replace(/\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b/g, '[AWS_KEY_REDACTED]')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, '[GH_TOKEN_REDACTED]')
    .replace(/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g, '[API_KEY_REDACTED]')
    .replace(
      /\b(authorization\s*[:=]\s*)(?:bearer|basic|token)?\s*[^\s,;"']+/gi,
      '$1[REDACTED]',
    )
    .replace(/\b((?:mysql|mysqldump|mariadb|mariadb-dump)\b[^;&|]*?)\s-p\S+/gi, '$1 -p[REDACTED]')
    .replace(/\b(redis-cli\b[^;&|]*?)\s-a\s+\S+/gi, '$1 -a [REDACTED]')
    .replace(/(--(?:token|api-key|secret|password)\s+)\S+/gi, '$1[REDACTED]')
    .replace(
      /((?:password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key[_-]?id)\s*[:=]\s*)[^\s,;]+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /((?:[A-Za-z0-9_]*(?:PASS|PASSWD|PWD|SECRET|TOKEN|APIKEY|API_KEY|ACCESS_KEY|PRIVATE_KEY)[A-Za-z0-9_]*)\s*=\s*)[^\s,;]+/g,
      '$1[REDACTED]',
    )
    .replace(/(\/\/[^/\s:]+):[^@\s]+@/g, '$1:[REDACTED]@')
}
