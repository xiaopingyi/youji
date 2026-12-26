import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const deployDir = resolve(process.cwd(), '..', 'deploy')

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
})
