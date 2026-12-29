import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const deployDir = resolve(process.cwd(), '..', 'deploy')
const repoRoot = resolve(process.cwd(), '..')

function read(name: string): string {
  return readFileSync(resolve(deployDir, name), 'utf8')
}

describe('部署配置', () => {
  it('compose 把 YOUJI_DOMAIN 注入 Caddy，并让 cloudflared 读取 TUNNEL_TOKEN', () => {
    const compose = read('docker-compose.yml')
    expect(compose).toContain('YOUJI_DOMAIN: ${YOUJI_DOMAIN:-}')
    expect(compose).toContain('TUNNEL_TOKEN: ${TUNNEL_TOKEN:-}')
    expect(compose).not.toContain('--token ${CLOUDFLARED_TOKEN}')
    expect(read('Caddyfile')).toContain('{$YOUJI_DOMAIN}')
  })

  it('README 的升级与设备恢复命令可直接执行', () => {
    const readme = read('README.md')
    expect(readme).toContain('docker compose --env-file .env -f deploy/docker-compose.yml build')
    expect(readme).toContain('docker compose --env-file .env -f deploy/docker-compose.yml pull')
    expect(readme).toContain('node node/dist/ops-agent.mjs device reset')
    expect(readme).not.toContain('docker compose pull          #')
  })

  it('compose 默认使用 GHCR 镜像，发布 workflow 推送多架构镜像', () => {
    const compose = read('docker-compose.yml')
    expect(compose).toContain('ghcr.io/xiaopingyi/youji:latest')
    const workflow = readFileSync(
      resolve(process.cwd(), '..', '.github', 'workflows', 'docker-publish.yml'),
      'utf8',
    )
    expect(workflow).toContain('images: ghcr.io/${{ github.repository }}')
    expect(workflow).toContain('platforms: linux/amd64,linux/arm64')
    expect(workflow).toContain('packages: write')
  })

  it('根目录 docker-compose.yml 可直接复制使用', () => {
    const compose = readFileSync(resolve(repoRoot, 'docker-compose.yml'), 'utf8')
    expect(compose).toContain('image: ghcr.io/xiaopingyi/youji:latest')
    expect(compose).toContain('- "8787:8787"')
    expect(compose).toContain('- youji_data:/data')
    expect(compose).toContain('restart: unless-stopped')
    expect(compose).toContain('http://127.0.0.1:8787/api/health')
    expect(compose).toContain('OPS_AGENT_ALLOWED_HOSTS')
    expect(compose).toContain('OPS_AGENT_CONTAINER: "1"')
  })

  it('README 与官网文档内嵌可直接复制的 compose 配置', () => {
    const docs = [
      readFileSync(resolve(repoRoot, 'README.md'), 'utf8'),
      readFileSync(resolve(repoRoot, 'docs', 'site', 'docs.html'), 'utf8'),
      readFileSync(resolve(repoRoot, 'docs', 'site', 'download.html'), 'utf8'),
    ]
    for (const doc of docs) {
      expect(doc).toContain('image: ghcr.io/xiaopingyi/youji:latest')
      expect(doc).toContain('- "8787:8787"')
      expect(doc).toContain('- youji_data:/data')
      expect(doc).toContain('docker compose up -d')
      expect(doc).toContain('docker compose pull')
    }
  })
})
