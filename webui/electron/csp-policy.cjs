// 单一来源：Electron 响应头与构建时 index.html 的 meta 共用同一份策略
const DEFAULT_CONNECT_ORIGINS = ['http://127.0.0.1:8787']

/**
 * 生成 CSP。connectOrigins 为空数组时只允许 'self'（远程模式下页面与 API 同源）。
 */
function buildCspPolicy(options = {}) {
  const origins = Array.isArray(options.connectOrigins)
    ? options.connectOrigins.filter(Boolean)
    : DEFAULT_CONNECT_ORIGINS
  const connect = ["'self'", ...origins]
  return [
    "default-src 'none'",
    "script-src 'self'",
    // antd 运行时注入样式，必须允许内联 style
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    "worker-src 'self' blob:",
    `connect-src ${connect.join(' ')}`,
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ')
}

const CSP_POLICY = buildCspPolicy()

module.exports = { CSP_POLICY, buildCspPolicy, DEFAULT_CONNECT_ORIGINS }
