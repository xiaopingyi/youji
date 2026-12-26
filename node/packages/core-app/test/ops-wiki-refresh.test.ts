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
  opsObservationBatches,
  opsObservations,
  projectResources,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import type { CheckContext } from '../src/services/ops-checks-scan'
import {
  recordFactsFromContext,
  refreshProjectWikiFromFacts,
  refreshProjectWikiPage,
  refreshServerWikiPage,
} from '../src/services/ops-wiki-refresh'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-wiki-refresh-'))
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

function context(): CheckContext {
  return {
    uid: 0,
    kernel: '6.1.0',
    os: 'Ubuntu 24.04',
    uptime_seconds: 7200,
    ssh: { PermitRootLogin: 'no', PasswordAuthentication: 'yes', PubkeyAuthentication: 'yes' },
    empty_passwords: [],
    perms: {},
    sudoers_nopasswd: ['deploy'],
    sudoers_status: 'ok',
    authorized_keys: [],
    cron_files: [],
    world_writable: [{ mode: '777', path: '/tmp/a' }],
    suid: [{ mode: '4755', user: 'root', path: '/usr/bin/foo' }],
    ports: [{ proto: 'tcp', address: '0.0.0.0', port: 22 }],
    sysctl: {},
    firewall: {},
    selinux: 'disabled',
    services: { nginx: 'active' },
    ntp: 'synchronized',
    disks: [{ percent: 91, mount: '/data', used: '91G', total: '100G' }],
    inodes: [],
    failed_services: ['redis'],
    oom: [],
    zombies: 0,
    memory: { total: 4096, used: 2048 },
    swap: { total: 0, used: 0 },
    load: [1.5, 1.2, 0.8],
    cpu_count: 4,
    readonly_mounts: [],
    tmp_exec: [],
    tmp_hidden: [],
    ld_preload: [],
    docker_socket: '',
    miner_processes: [],
    miner_files: [],
    suspicious_cron: [],
    root_history: [],
    raw: '',
  }
}

function seed(db: OpsDatabase) {
  const workspace = createWorkspace(db, { name: '生产项目' })
  db.insert(projectResources)
    .values({
      id: 'pr-1',
      workspaceId: workspace.id,
      resourceType: 'server',
      resourceId: 'srv-a',
      enabled: true,
      role: 'web',
    })
    .run()
  recordFactsFromContext(db, {
    workspaceId: workspace.id,
    serverId: 'srv-a',
    jobId: 'job-1',
    context: context(),
    observedAt: new Date('2026-11-13T10:00:00.000Z'),
  })
  return workspace
}

describe('ops facts and wiki refresh', () => {
  it('巡检事实落库并覆盖旧快照', () => {
    const db = createDatabase()
    const workspace = seed(db)
    expect(db.select().from(opsFacts).all().length).toBeGreaterThan(0)
    expect(db.select().from(opsObservationBatches).all()).toHaveLength(1)
    const observations = db.select().from(opsObservations).all()
    expect(observations.length).toBeGreaterThan(0)
    const firstBatch = db.select().from(opsObservationBatches).all()[0]!
    expect(observations.every((row) => row.batchId === firstBatch.id)).toBe(true)
    expect(
      db
        .select()
        .from(opsFacts)
        .all()
        .every((row) => row.batchId === firstBatch.id),
    ).toBe(true)
    recordFactsFromContext(db, {
      workspaceId: workspace.id,
      serverId: 'srv-a',
      jobId: 'job-2',
      context: { ...context(), os: 'Ubuntu 24.04.1' },
      observedAt: new Date('2026-11-13T11:00:00.000Z'),
    })
    const rows = db.select().from(opsFacts).all()
    expect(rows.some((row) => row.factKey === 'os.name' && row.value === 'Ubuntu 24.04.1')).toBe(
      true,
    )
    expect(new Set(rows.map((row) => row.factKey)).size).toBe(rows.length)
    expect(db.select().from(opsObservationBatches).all()).toHaveLength(2)
    expect(db.select().from(opsObservations).all().length).toBe(observations.length * 2)
  })

  it('sudoers 读取失败时 Wiki 显示未采集而不是 0 条', () => {
    const db = createDatabase()
    const workspace = seed(db)
    recordFactsFromContext(db, {
      workspaceId: workspace.id,
      serverId: 'srv-a',
      jobId: 'job-error',
      context: { ...context(), sudoers_status: 'error', sudoers_nopasswd: [] },
      observedAt: new Date('2026-11-13T12:00:00.000Z'),
    })
    refreshServerWikiPage(db, workspace.id, 'srv-a')
    const security = listPages(db, { workspaceId: workspace.id }).find(
      (row) => row.scopeType === 'server' && row.category === 'security',
    )
    expect(security?.contentMd).toContain('未采集')
    expect(security?.contentMd).not.toContain('sudo NOPASSWD 规则：0')
    const fact = db
      .select()
      .from(opsFacts)
      .all()
      .find((row) => row.factKey === 'sudoers_nopasswd')
    expect(fact?.collectionStatus).toBe('missing')
  })

  it('服务器按八类页面确定性生成并可重复刷新', () => {
    const db = createDatabase()
    const workspace = seed(db)
    const first = refreshServerWikiPage(db, workspace.id, 'srv-a')
    expect(first.title).toContain('身份与访问')
    const serverPages = listPages(db, { workspaceId: workspace.id }).filter(
      (row) => row.scopeType === 'server',
    )
    expect(serverPages).toHaveLength(8)
    const content = serverPages.map((row) => row.contentMd).join('\n')
    expect(content).toContain('Ubuntu 24.04')
    expect(content).toContain('/data')
    expect(content).toContain('redis')
    expect(content).toContain('PermitRootLogin：no')
    expect(content).toContain('服务与端口')
    const identity = serverPages.find((row) => row.category === 'identity')
    expect(identity?.contentMd).toContain('Ubuntu 24.04')
    expect(identity?.contentJson).toMatchObject({
      schema_version: 1,
      category: 'identity',
    })

    const again = refreshServerWikiPage(db, workspace.id, 'srv-a')
    expect(again.id).toBe(first.id)
    expect(
      listPages(db, { workspaceId: workspace.id }).filter((row) => row.scopeType === 'server'),
    ).toHaveLength(8)

    const project = refreshProjectWikiPage(db, workspace.id, '生产项目')
    const projectPage = listPages(db, { workspaceId: workspace.id }).find(
      (row) => row.id === project.id,
    )
    expect(projectPage?.category).toBe('overview')
    expect(projectPage?.contentMd).toContain('srv-a')
    expect(projectPage?.contentMd).toContain('91%')

    const refreshed = refreshProjectWikiFromFacts(db, workspace.id, '生产项目')
    expect(refreshed.servers).toHaveLength(1)
    expect(refreshed.project.id).toBe(project.id)
  })
})
