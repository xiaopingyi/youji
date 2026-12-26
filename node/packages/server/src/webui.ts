import { createReadStream, existsSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve, sep } from 'node:path'

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

const MIME_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

// 浏览器端与 API 同源，connect-src 只需要 'self'；Electron 本地模式走 file://，
// 由主进程响应头里的策略单独放行 127.0.0.1。
const WEBUI_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "connect-src 'self'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

/** 查找 webui 构建产物目录；找不到时返回 null（仅 API 模式）。 */
export function resolveWebuiDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = (env.OPS_AGENT_WEBUI_DIR ?? '').trim()
  const candidates = configured
    ? [configured]
    : [
        resolve(process.cwd(), 'webui', 'dist'),
        resolve(process.cwd(), '..', 'webui', 'dist'),
        resolve(dirname(process.execPath), '..', 'webui', 'dist'),
      ]
  for (const candidate of candidates) {
    const dir = resolve(candidate)
    if (existsSync(join(dir, 'index.html'))) return dir
  }
  return null
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function sendFile(
  reply: FastifyReply,
  filePath: string,
  options: { html?: boolean; immutable?: boolean } = {},
) {
  const ext = extname(filePath).toLowerCase()
  reply.header('content-type', MIME_TYPES[ext] ?? 'application/octet-stream')
  reply.header('x-content-type-options', 'nosniff')
  if (options.html) {
    reply.header('content-security-policy', WEBUI_CSP)
    reply.header('cache-control', 'no-cache')
    reply.header('referrer-policy', 'no-referrer')
  } else if (options.immutable) {
    reply.header('cache-control', 'public, max-age=31536000, immutable')
  } else {
    reply.header('cache-control', 'public, max-age=3600')
  }
  return reply.send(createReadStream(filePath))
}

/**
 * 同源托管 webui 构建产物（SPA fallback）。
 * 返回实际使用的目录；未找到产物时返回 null，不注册路由。
 */
export function registerWebuiRoutes(
  app: FastifyInstance,
  options: { dir?: string | null } = {},
): string | null {
  const dir = options.dir === undefined ? resolveWebuiDir() : options.dir
  if (!dir) return null
  const root = resolve(dir)
  const indexFile = join(root, 'index.html')

  const handler = async (request: FastifyRequest, reply: FastifyReply) => {
    const rawPath = request.url.split('?')[0] ?? '/'
    if (rawPath === '/api' || rawPath.startsWith('/api/')) {
      return reply.code(404).send({ detail: 'Not Found' })
    }
    let pathname: string
    try {
      pathname = decodeURIComponent(rawPath)
    } catch {
      return reply.code(400).send({ detail: 'Bad Request' })
    }
    const relative = pathname.replace(/^\/+/, '')
    if (!relative) return sendFile(reply, indexFile, { html: true })
    const candidate = resolve(root, relative)
    const inside = candidate === root || candidate.startsWith(`${root}${sep}`)
    if (inside && isFile(candidate)) {
      return sendFile(reply, candidate, {
        html: candidate === indexFile,
        immutable: relative.startsWith('assets/'),
      })
    }
    const accept = String(request.headers.accept ?? '')
    if (accept.includes('text/html')) {
      return sendFile(reply, indexFile, { html: true })
    }
    return reply.code(404).send({ detail: 'Not Found' })
  }

  app.get('/', handler)
  app.get('/*', handler)
  return root
}
