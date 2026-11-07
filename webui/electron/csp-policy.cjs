// 单一来源：Electron 响应头与构建时 index.html 的 meta 共用同一份策略
const CSP_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  // antd 运行时注入样式，必须允许内联 style
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "connect-src 'self' http://127.0.0.1:8787",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

module.exports = { CSP_POLICY }
