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
        // 拆分无环基础依赖：保持主入口 < 400 KB、懒加载页不拉进首屏，且零循环分块警告
        manualChunks(id) {
          if (!id.includes('node_modules')) return
          if (
            id.includes('/react/') ||
            id.includes('/react-dom/') ||
            id.includes('/scheduler/')
          ) {
            return 'react'
          }
          if (id.includes('@ant-design/icons-svg')) {
            return 'antd-icons-svg'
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
          if (
            id.includes('/@ant-design/cssinjs') ||
            id.includes('/@ant-design/colors') ||
            id.includes('/@ant-design/fast-color')
          ) {
            return 'antd-theme'
          }
          if (
            id.includes('/antd/es/config-provider/') ||
            id.includes('/antd/es/theme/') ||
            id.includes('/antd/es/layout/') ||
            id.includes('/antd/es/button/') ||
            id.includes('/antd/es/input/') ||
            id.includes('/antd/es/modal/') ||
            id.includes('/antd/es/dropdown/') ||
            id.includes('/antd/es/popover/') ||
            id.includes('/antd/es/tooltip/') ||
            id.includes('/antd/es/select/') ||
            id.includes('/antd/es/message/') ||
            id.includes('/antd/es/spin/') ||
            id.includes('/antd/es/tag/') ||
            id.includes('/antd/es/space/') ||
            id.includes('/antd/es/menu/') ||
            id.includes('/antd/es/typography/')
          ) {
            return 'antd-core'
          }
        },
      },
    },
  },
})
