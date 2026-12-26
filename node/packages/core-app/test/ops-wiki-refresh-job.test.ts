import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'

import {
  applySchema,
  createWorkspace,
  listPages,
  openDatabase,
  opsFacts,
  opsJobs,
  projectResources,
  readSchemaFile,
  sqliteNow,
  workspaces,
  type DatabaseHandle,
  type OpsDatabase,
  type WorkspaceRow,
} from '@ops-agent/core-db'

import type { CheckContext } from '../src/services/ops-checks-scan'
import { recordFactsFromContext } from '../src/services/ops-wiki-refresh'
import { refreshWikiForWorkspace } from '../src/services/ops-wiki-refresh-job'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-wiki-refresh-job-'))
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

function context(overrides: Partial<CheckContext> = {}): CheckContext {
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
    ...overrides,
  }
}

/** 显式给 createdAt，保证项目服务器顺序稳定（查询按 createdAt、id 排序）。 */
function addServer(
  db: OpsDatabase,
  workspaceId: string,
  serverId: string,
  options: { enabled?: boolean; role?: string; createdAt?: string } = {},
): void {
  const createdAt = options.createdAt ?? '2026-11-13 10:00:00'
  db.insert(projectResources)
    .values({
      id: `pr-${serverId}`,
      workspaceId,
      resourceType: 'server',
      resourceId: serverId,
      enabled: options.enabled ?? true,
      role: options.role ?? null,
      createdAt,
      updatedAt: createdAt,
    })
    .run()
}

function seedFacts(
  db: OpsDatabase,
  workspaceId: string,
  serverId: string,
  overrides: Partial<CheckContext> = {},
): void {
  recordFactsFromContext(db, {
    workspaceId,
    serverId,
    jobId: `job-${serverId}`,
    context: context(overrides),
    observedAt: new Date('2026-11-13T10:00:00.000Z'),
  })
}

function seed(db: OpsDatabase, serverIds: string[] = ['srv-a']): WorkspaceRow {
  const workspace = createWorkspace(db, { name: '生产项目' })
  serverIds.forEach((serverId, index) => {
    addServer(db, workspace.id, serverId, {
      role: index === 0 ? 'web' : 'db',
      createdAt: `2026-11-13 10:00:0${index}`,
    })
    seedFacts(db, workspace.id, serverId, {
      os: index === 0 ? 'Ubuntu 24.04' : 'Debian 12',
      disks: [{ percent: 91 + index, mount: `/data${index}`, used: '10G', total: '100G' }],
    })
  })
  return workspace
}

function pagesOf(db: OpsDatabase, workspaceId: string) {
  return listPages(db, { workspaceId })
}

describe('refreshWikiForWorkspace（wiki_refresh 工具语义）', () => {
  it('刷新服务器手册与项目页并记录一条已成功的 ops_job', () => {
    const db = createDatabase()
    const workspace = seed(db, ['srv-a', 'srv-b'])

    const result = refreshWikiForWorkspace(db, { workspaceId: workspace.id })

    expect(result.servers).toEqual(['srv-a', 'srv-b'])
    expect(result.job_id).toBeTruthy()
    expect(result.pages).toHaveLength(3)
    const serverA = result.pages[0]!
    const serverB = result.pages[1]!
    const projectPage = result.pages[2]!
    expect(serverA.title).toBe('srv-a · 身份与访问')
    expect(serverB.title).toBe('srv-b · 身份与访问')
    expect(projectPage.title).toBe('生产项目 · 项目概览')

    const pages = pagesOf(db, workspace.id)
    const serverAContent = pages
      .filter((page) => page.scopeType === 'server' && page.scopeId === 'srv-a')
      .map((page) => page.contentMd)
      .join('\n')
    expect(serverAContent).toContain('Ubuntu 24.04')
    expect(serverAContent).toContain('/data0')
    expect(serverAContent).toContain('redis')
    const project = pages.find((page) => page.id === projectPage.id)
    expect(project?.contentMd).toContain('srv-a')
    expect(project?.contentMd).toContain('srv-b')
    expect(project?.contentMd).toContain('91%')

    const jobs = db.select().from(opsJobs).all()
    expect(jobs).toHaveLength(1)
    const job = jobs[0]!
    expect(job).toMatchObject({
      id: result.job_id,
      workspaceId: workspace.id,
      jobType: 'wiki_refresh',
      scopeType: 'project',
      scopeId: workspace.id,
      status: 'succeeded',
      createdBy: 'agent',
      attempts: 1,
      progress: { done: 2, total: 2 },
      payload: { servers: ['srv-a', 'srv-b'] },
    })
    expect(job.result).toMatchObject({
      servers: ['srv-a', 'srv-b'],
      pages: [
        { id: serverA.id, title: serverA.title },
        { id: serverB.id, title: serverB.title },
        { id: projectPage.id, title: projectPage.title },
      ],
    })
    for (const value of [job.createdAt, job.startedAt, job.finishedAt]) {
      expect(value).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    }
    expect(job.error).toBeNull()
  })

  it('显式 serverIds 去重、去空、保持传入顺序并只纳入指定服务器', () => {
    const db = createDatabase()
    const workspace = seed(db, ['srv-a', 'srv-b'])

    const result = refreshWikiForWorkspace(db, {
      workspaceId: workspace.id,
      serverIds: [' srv-b ', 'srv-b', '', 'srv-a'],
      createdBy: 'local-user',
    })

    expect(result.servers).toEqual(['srv-b', 'srv-a'])
    expect(result.pages.map((page) => page.title)).toEqual([
      'srv-b · 身份与访问',
      'srv-a · 身份与访问',
      '生产项目 · 项目概览',
    ])
    const job = db.select().from(opsJobs).all()[0]!
    expect(job).toMatchObject({
      createdBy: 'local-user',
      progress: { done: 2, total: 2 },
      payload: { servers: ['srv-b', 'srv-a'] },
    })

    // 项目页仍按全项目事实汇总，只刷新一台服务器时也不会丢别的服务器。
    const projectPage = pagesOf(db, workspace.id).find((page) => page.id === result.pages[2]!.id)
    expect(projectPage?.contentMd).toContain('srv-a')
    expect(projectPage?.contentMd).toContain('srv-b')
  })

  it('单台服务器过滤时只返回该服务器页与项目页', () => {
    const db = createDatabase()
    const workspace = seed(db, ['srv-a', 'srv-b'])

    const result = refreshWikiForWorkspace(db, {
      workspaceId: workspace.id,
      serverIds: ['srv-b'],
    })

    expect(result.servers).toEqual(['srv-b'])
    expect(result.pages).toHaveLength(2)
    expect(result.pages[0]!.title).toBe('srv-b · 身份与访问')
    expect(result.pages[1]!.title).toBe('生产项目 · 项目概览')
    const job = db.select().from(opsJobs).all()[0]!
    expect(job).toMatchObject({
      progress: { done: 1, total: 1 },
      payload: { servers: ['srv-b'] },
    })
    expect(job.result).toMatchObject({ servers: ['srv-b'] })
  })

  it('空 serverIds 回落到项目全部启用服务器', () => {
    const db = createDatabase()
    const workspace = seed(db, ['srv-a', 'srv-b'])

    const result = refreshWikiForWorkspace(db, { workspaceId: workspace.id, serverIds: [] })

    expect(result.servers).toEqual(['srv-a', 'srv-b'])
  })

  it('项目未绑定服务器时抛错且不留下任务', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '空项目' })

    expect(() => refreshWikiForWorkspace(db, { workspaceId: workspace.id })).toThrow(
      '项目尚未绑定服务器',
    )
    expect(db.select().from(opsJobs).all()).toHaveLength(0)
    expect(pagesOf(db, workspace.id)).toHaveLength(0)
  })

  it('项目不存在时抛错', () => {
    const db = createDatabase()

    expect(() => refreshWikiForWorkspace(db, { workspaceId: 'missing' })).toThrow('项目不存在')
    expect(db.select().from(opsJobs).all()).toHaveLength(0)
  })

  it('项目未启用或已归档时抛错', () => {
    const db = createDatabase()
    const disabled = createWorkspace(db, { name: '停用项目', enabled: false })
    seedFacts(db, disabled.id, 'srv-a')

    expect(() => refreshWikiForWorkspace(db, { workspaceId: disabled.id })).toThrow('项目未启用')

    const archived = createWorkspace(db, { name: '归档项目' })
    db.update(workspaces)
      .set({ archivedAt: sqliteNow() })
      .where(eq(workspaces.id, archived.id))
      .run()

    expect(() => refreshWikiForWorkspace(db, { workspaceId: archived.id })).toThrow('项目已归档')
    expect(db.select().from(opsJobs).all()).toHaveLength(0)
  })

  it('serverIds 不在项目范围（未登记或已停用）时抛错且不落任务', () => {
    const db = createDatabase()
    const workspace = seed(db, ['srv-a'])
    addServer(db, workspace.id, 'srv-off', {
      enabled: false,
      createdAt: '2026-11-13 10:05:00',
    })
    seedFacts(db, workspace.id, 'srv-off')

    expect(() =>
      refreshWikiForWorkspace(db, { workspaceId: workspace.id, serverIds: ['srv-a', 'srv-x'] }),
    ).toThrow('服务器不在项目范围：srv-x')
    expect(() =>
      refreshWikiForWorkspace(db, { workspaceId: workspace.id, serverIds: ['srv-off'] }),
    ).toThrow('服务器不在项目范围：srv-off')
    expect(db.select().from(opsJobs).all()).toHaveLength(0)
    expect(pagesOf(db, workspace.id)).toHaveLength(0)
    expect(db.select().from(opsFacts).all().length).toBeGreaterThan(0)
  })
})
