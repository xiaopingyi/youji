/** 通用文本脱敏：凭据、私钥、URL 内嵌密码、环境变量式密钥。 */
export function redactText(text: string): string {
  return text
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[PRIVATE KEY REDACTED]')
    .replace(/(authorization\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(
      /((?:password|passwd|pwd|token|secret|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /((?:[A-Za-z0-9_]*(?:PASS|PASSWD|PWD|SECRET|TOKEN|APIKEY|API_KEY|PRIVATE_KEY)[A-Za-z0-9_]*)\s*=\s*)[^\s,;]+/g,
      '$1[REDACTED]',
    )
    .replace(/(\/\/[^/\s:]+):[^@\s]+@/g, '$1:[REDACTED]@')
}
