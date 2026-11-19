import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createWorkspace,
  listPages,
  openDatabase,
  opsFacts,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { parseDeployOutput, recordDeployFacts } from '../src/services/ops-deploy-collect'
import { refreshServerWikiPage } from '../src/services/ops-wiki-refresh'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-deploy-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const RAW = [
  '__OPS_VER__',
  'nginx\tnginx version: nginx/1.24.0',
  'redis-server\tRedis server v=7.2.4',
  '__OPS_BIN__',
  'nginx\t/usr/sbin/nginx',
  'redis-server\t/usr/bin/redis-server',
  '__OPS_DEPLOY_FILES__',
  '###FILE\t/opt/app/deploy.sh',
  'export DB_PASSWORD=secret123',
  'nginx -s reload',
  '###END',
  '###FILE\t/srv/api/docker-compose.yml',
  'services:',
  '  api:',
  '    image: registry.local/api:1.2',
  '    ports:',
  '      - "8080:8080"',
  '    depends_on:',
  '      - redis',
  '    healthcheck:',
  '      test: ["CMD", "true"]',
  '  redis:',
  '    image: redis:7',
  '###END',
  '__OPS_NGINX_FILES__',
  '###FILE\t/etc/nginx/sites-enabled/api.conf',
  'server_name api.example.com;',
  'listen 443 ssl;',
  'root /srv/api/public;',
  'proxy_pass http://127.0.0.1:8080;',
  '###CONTENT',
  'server {',
  '  listen 443 ssl;',
  '  server_name api.example.com;',
  '  ssl_password=topsecret;',
  '}',
  'upstream api_backend {',
  '  server 127.0.0.1:8080;',
  '  server 127.0.0.1:8081;',
  '}',
  '###END',
  '__OPS_NGX__',
  '--prefix=/usr/share/nginx',
  '--conf-path=/etc/nginx/nginx.conf',
  '/etc/nginx/nginx.conf',
  '/etc/nginx/conf.d/api.conf',
  '__OPS_NGINX_T_FILES__',
  '/etc/nginx/nginx.conf:',
  '/etc/nginx/conf.d/api.conf:',
  '__OPS_CONTAINERS__',
  'web\tnginx:1.27\tUp 2 days\t0.0.0.0:80->80/tcp',
  '__OPS_CERTS__',
  '/etc/letsencrypt/live/api/fullchain.pem\tDec  1 00:00:00 2026 GMT\tCN=api.example.com',
  '__OPS_STARTUP__',
  '/etc/systemd/system/api.service',
  '/etc/init.d/legacy',
  '__OPS_STARTUP_SCRIPTS__',
  '###FILE\t/opt/app/service.sh',
  '#!/bin/bash',
  'API_TOKEN=abcdef',
  './service.sh restart',
  '###END',
  '__OPS_RC_LOCAL__',
  '#!/bin/bash',
  '# comment',
  '/opt/app/service.sh start',
  '__OPS_APP_FILES__',
  '/srv/api/app.jar\t2026-11-01 10:00\t1048576',
  '__OPS_UNIT__',
  'api.service\t/usr/bin/java\t/srv/api',
  '__OPS_PROC__',
  'java -jar /srv/api/app.jar',
  'sshd: root@pts/0',
  '__OPS_APP_PROC__',
  '##4242',
  'user=app',
  'cwd=/srv/api',
  'exe=/usr/bin/java',
  'cmd=java -jar /srv/api/app.jar',
  '__OPS_CUSTOM_UNITS__',
  'api.service\t/etc/systemd/system/api.service\tjava -jar app.jar\t/srv/api\t/etc/api.env\tAPI service',
  '__OPS_WWW_DIRS__',
  '/srv/api/dist',
  '__OPS_SRC_DIRS__',
  '/srv/api/src/main',
  '__OPS_CONTAINER_ENV__',
  '###web',
  'DATABASE_URL=postgres://app:secretpw@db/app',
  'REDIS_URL=redis://cache:6379',
].join('\n')

describe('deploy collector', () => {
  it('解析中间件、部署脚本与 Nginx 站点', () => {
    const facts = parseDeployOutput(RAW)
    expect(facts.middleware).toEqual([
      { name: 'nginx', path: '/usr/sbin/nginx', version: 'nginx version: nginx/1.24.0' },
      {
        name: 'redis-server',
        path: '/usr/bin/redis-server',
        version: 'Redis server v=7.2.4',
      },
    ])
    expect(facts.deployScriptPaths).toEqual(['/opt/app/deploy.sh', '/srv/api/docker-compose.yml'])
    expect(facts.deployScripts[0]?.content).toContain('nginx -s reload')
    expect(facts.deployScripts[0]?.content).toContain('DB_PASSWORD=[REDACTED]')
    expect(facts.deployScripts[0]?.content).not.toContain('secret123')
    expect(facts.nginxSites).toEqual([
      {
        path: '/etc/nginx/sites-enabled/api.conf',
        serverNames: ['api.example.com'],
        listens: ['443 ssl'],
        roots: ['/srv/api/public'],
        proxies: ['http://127.0.0.1:8080'],
        content: expect.stringContaining('ssl_password=[REDACTED]'),
      },
    ])
    expect(facts.nginxSites[0]?.content).not.toContain('topsecret')
    expect(facts.containers).toEqual([
      { name: 'web', image: 'nginx:1.27', status: 'Up 2 days', ports: '0.0.0.0:80->80/tcp' },
    ])
    expect(facts.certs).toEqual([
      {
        path: '/etc/letsencrypt/live/api/fullchain.pem',
        expires: 'Dec  1 00:00:00 2026 GMT',
        subject: 'CN=api.example.com',
      },
    ])
    expect(facts.nginxOptions).toEqual({
      prefix: '/usr/share/nginx',
      'conf-path': '/etc/nginx/nginx.conf',
    })
    expect(facts.nginxFiles).toEqual(['/etc/nginx/nginx.conf', '/etc/nginx/conf.d/api.conf'])
    expect(facts.nginxTFiles).toEqual(['/etc/nginx/nginx.conf', '/etc/nginx/conf.d/api.conf'])
    expect(facts.nginxUpstreams).toEqual([
      { name: 'api_backend', servers: ['127.0.0.1:8080', '127.0.0.1:8081'] },
    ])
    expect(facts.startupScriptPaths).toEqual(['/opt/app/service.sh'])
    expect(facts.startupScripts[0]?.content).toContain('API_TOKEN=[REDACTED]')
    expect(facts.startupScripts[0]?.content).not.toContain('abcdef')
    expect(facts.rcLocal).toEqual(['/opt/app/service.sh start'])
    expect(facts.appArtifacts).toEqual([
      { path: '/srv/api/app.jar', modifiedAt: '2026-11-01 10:00', sizeBytes: 1048576 },
    ])
    expect(facts.units).toEqual([
      { unit: 'api.service', exec: '/usr/bin/java', workdir: '/srv/api' },
    ])
    expect(facts.appProcesses).toEqual([
      {
        pid: '4242',
        user: 'app',
        cwd: '/srv/api',
        exe: '/usr/bin/java',
        cmd: 'java -jar /srv/api/app.jar',
      },
    ])
    expect(facts.customUnits[0]).toMatchObject({
      unit: 'api.service',
      fragmentPath: '/etc/systemd/system/api.service',
      environmentFiles: '/etc/api.env',
    })
    expect(facts.wwwDirs).toEqual(['/srv/api/dist'])
    expect(facts.sourceDirs).toEqual(['/srv/api/src/main'])
    expect(facts.processes).toContain('java -jar /srv/api/app.jar')
    expect(facts.containerEnv).toEqual([
      {
        container: 'web',
        key: 'DATABASE_URL',
        value: expect.not.stringContaining('secretpw'),
      },
      { container: 'web', key: 'REDIS_URL', value: 'redis://cache:6379' },
    ])
    expect(facts.composeServices).toEqual([
      {
        name: 'api',
        file: '/srv/api/docker-compose.yml',
        image: 'registry.local/api:1.2',
        ports: ['8080:8080'],
        dependsOn: ['redis'],
        volumes: [],
        healthcheck: true,
      },
      {
        name: 'redis',
        file: '/srv/api/docker-compose.yml',
        image: 'redis:7',
        ports: [],
        dependsOn: [],
        volumes: [],
        healthcheck: false,
      },
    ])
  })

  it('事实写入后手册展示中间件/部署入口/Nginx 站点', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '项目' })
    recordDeployFacts(db, {
      workspaceId: workspace.id,
      serverId: 'srv-a',
      jobId: 'job-1',
      facts: parseDeployOutput(RAW),
      observedAt: new Date('2026-11-13T10:00:00.000Z'),
    })
    const facts = db.select().from(opsFacts).all()
    const byCategory = new Map<string, number>()
    for (const row of facts) byCategory.set(row.category, (byCategory.get(row.category) ?? 0) + 1)
    // 部署事实写入页面投影使用的分类，避免页面继续读旧数据。
    expect(facts.filter((row) => row.category === 'deploy')).toHaveLength(0)
    expect(facts).toHaveLength(24)
    expect([...byCategory.keys()].sort()).toEqual([
      'changes',
      'network',
      'runtime',
      'services',
      'storage',
    ])
    refreshServerWikiPage(db, workspace.id, 'srv-a')
    const content = listPages(db, { workspaceId: workspace.id })
      .filter((row) => row.scopeType === 'server' && row.scopeId === 'srv-a')
      .map((row) => row.contentMd)
      .join('\n')
    expect(content).toContain('nginx version: nginx/1.24.0')
    expect(content).toContain('/opt/app/deploy.sh')
    expect(content).toContain('nginx -s reload')
    expect(content).toContain('DB_PASSWORD=[REDACTED]')
    expect(content).not.toContain('secret123')
    expect(content).toContain('api.example.com')
    expect(content).toContain('http://127.0.0.1:8080')
    expect(content).toContain('ssl_password=[REDACTED]')
    expect(content).not.toContain('topsecret')
    expect(content).toContain('nginx:1.27')
    expect(content).toContain('CN=api.example.com')
    expect(content).toContain('/opt/app/service.sh')
    expect(content).toContain('API_TOKEN=[REDACTED]')
    expect(content).not.toContain('abcdef')
    expect(content).toContain('/etc/nginx/nginx.conf')
    expect(content).toContain('api_backend')
    expect(content).toContain('127.0.0.1:8081')
    expect(content).toContain('/opt/app/service.sh start')
    expect(content).toContain('/srv/api/app.jar')
    expect(content).toContain('api.service')
    expect(content).toContain('java -jar /srv/api/app.jar')
    expect(content).toContain('/etc/api.env')
    expect(content).toContain('/srv/api/dist')
    expect(content).toContain('/srv/api/src/main')
    expect(content).toContain('DATABASE_URL')
    expect(content).toContain('REDIS_URL')
    expect(content).not.toContain('secretpw')
    expect(content).toContain('registry.local/api:1.2')
    expect(content).toContain('redis:7')
  })
})
