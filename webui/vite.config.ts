import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, type HtmlTagDescriptor, type Plugin } from 'vite'

const apiTarget = process.env.VITE_API_TARGET || 'http://127.0.0.1:8787'
const cspRequire = createRequire(import.meta.url)
const { CSP_POLICY } = cspRequire('./electron/csp-policy.cjs') as {
  CSP_POLICY: string
}

// 开发代理替浏览器补上 Authorization：token 由后端写在数据目录
function tokenFileCandidates(): string[] {
  const candidates: string[] = []
  const dataDir = process.env.OPS_AGENT_DATA_DIR
  if (dataDir) candidates.push(path.join(dataDir, 'api-token'))
  candidates.push(path.join(os.homedir(), '.ops-agent', 'api-token'))
  const appData =
    process.platform === 'win32'
      ? process.env.APPDATA || ''
      : process.platform === 'darwin'
        ? path.join(os.homedir(), 'Library', 'Application Support')
        : path.join(os.homedir(), '.config')
  if (appData) {
    candidates.push(path.join(appData, 'ops-agent-studio-dev', 'api-token'))
  }
  return candidates
}

let warnedMissingToken = false

function readApiToken(): string | null {
  const configured = process.env.OPS_AGENT_API_TOKEN?.trim()
  if (configured) return configured
  for (const file of tokenFileCandidates()) {
    try {
      const token = fs.readFileSync(file, 'utf8').trim()
      if (token) return token
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  if (!warnedMissingToken) {
    warnedMissingToken = true
    console.warn(
      '[vite] 未找到 API token，开发代理将无法访问后端；请先启动后端或设置 OPS_AGENT_API_TOKEN',
    )
  }
  return null
}

const apiProxy = {
  '/api': {
    target: apiTarget,
    changeOrigin: true,
    configure(proxy: any) {
      proxy.on('proxyReq', (proxyReq: any) => {
        const token = readApiToken()
        if (token) proxyReq.setHeader('authorization', `Bearer ${token}`)
      })
    },
  },
}

// 构建产物额外带一份 meta CSP，作为 Electron 响应头之外的双保险
function cspPlugin(): Plugin {
  return {
    name: 'ops-agent-csp',
    apply: 'build',
    transformIndexHtml(): HtmlTagDescriptor[] {
      return [
        {
          tag: 'meta',
          attrs: {
            'http-equiv': 'Content-Security-Policy',
            content: CSP_POLICY,
          },
          injectTo: 'head-prepend' as const,
        },
      ]
    },
  }
}

export default defineConfig({
  // 相对路径：Electron 以 file:// 加载 dist 时资源才能正确解析
  base: './',
  plugins: [react(), cspPlugin()],
  server: {
    port: 5174,
    proxy: apiProxy,
  },
  preview: {
    port: 4173,
    proxy: apiProxy,
  },
  build: {
    rollupOptions: {
      output: {
        // 只拆「首屏就会用到」的大依赖，便于长期缓存；
        // Table/Tree 这类只在懒加载页面里出现的依赖保持默认分块，避免被提前拉进首屏
        manualChunks(id) {
          if (!id.includes('node_modules')) return
          if (
            id.includes('/react/') ||
            id.includes('/react-dom/') ||
            id.includes('/scheduler/')
          ) {
            return 'react'
          }
          if (
            id.includes('react-markdown') ||
            id.includes('remark') ||
            id.includes('micromark') ||
            id.includes('mdast') ||
            id.includes('hast') ||
            id.includes('unified') ||
            id.includes('property-information') ||
            id.includes('vfile')
          ) {
            return 'markdown'
          }
        },
      },
    },
  },
})
