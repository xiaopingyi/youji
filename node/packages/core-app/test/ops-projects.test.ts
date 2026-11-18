import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createPage,
  createWorkspace,
  openDatabase,
  readSchemaFile,
  recordSample,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { createOpsProjectsService } from '../src/services/ops-projects'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-projects-'))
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

describe('ops projects service', () => {
  it('list 返回现有工作区列表', () => {
    const db = createDatabase()
    createWorkspace(db, { name: '项目 A' })
    createWorkspace(db, { name: '项目 B' })
    const service = createOpsProjectsService(db)

    const workspaces = service.list()
    expect(workspaces.map((workspace) => workspace.name)).toEqual(['项目 A', '项目 B'])
  })

  it('capacity 无样本时返回空序列和 0 汇总', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '容量项目' })
    const service = createOpsProjectsService(db)

    const result = service.capacity(workspace.id)
    expect(result.metric).toBe('disk.percent')
    expect(result.threshold).toBe(90)
    expect(result.series).toEqual([])
    expect(result.summary).toMatchObject({ series: 0, by_status: {}, min_samples: 10, min_span_hours: 24 })
  })

  it('capacity 按服务器和维度聚合真实样本', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '容量项目' })
    const service = createOpsProjectsService(db)
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    recordSample(db, {
      workspaceId: workspace.id,
      serverId: 'srv-1',
      metric: 'disk.percent',
      dimensions: { mount: '/' },
      value: 80,
      observedAt: oneHourAgo,
    })
    recordSample(db, {
      workspaceId: workspace.id,
      serverId: 'srv-1',
      metric: 'disk.percent',
      dimensions: { mount: '/' },
      value: 92,
    })

    const result = service.capacity(workspace.id)
    expect(result.series).toHaveLength(1)
    expect(result.series[0]).toMatchObject({
      server_id: 'srv-1',
      sample_count: 2,
      last_value: 92,
      threshold: 90,
      status: 'insufficient_data',
      dimensions: { mount: '/' },
    })
    expect(result.summary).toMatchObject({
      series: 1,
      by_status: { insufficient_data: 1 },
      min_samples: 10,
      min_span_hours: 24,
    })
  })

  it('checkCoverage 无巡检结果时返回空规则和 0 汇总', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '巡检项目' })
    const service = createOpsProjectsService(db)

    const result = service.checkCoverage(workspace.id)
    expect(result.rules).toEqual([])
    expect(result.lastCheckedAt).toBeNull()
    expect(result.summary).toEqual({ servers: 0, rules: 0, results: 0, findings: 0 })
  })

  it('resources 创建后可列出并删除', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '资源项目' })
    const service = createOpsProjectsService(db)

    const created = service.resources.create(workspace.id, {
      serverId: 'srv-1',
      environment: 'prod',
      role: 'web',
    })
    expect(created).toMatchObject({
      workspaceId: workspace.id,
      resourceType: 'server',
      resourceId: 'srv-1',
      environment: 'prod',
      role: 'web',
      enabled: true,
    })
    expect(service.resources.list(workspace.id)).toHaveLength(1)

    const updated = service.resources.create(workspace.id, {
      serverId: 'srv-1',
      environment: 'dev',
    })
    expect(updated.id).toBe(created.id)
    expect(updated.environment).toBe('dev')
    expect(service.resources.list(workspace.id)).toHaveLength(1)

    expect(service.resources.delete(workspace.id, 'srv-1')).toEqual({
      removed: true,
      resourceId: 'srv-1',
    })
    expect(service.resources.list(workspace.id)).toEqual([])
    expect(service.resources.delete(workspace.id, 'srv-1').removed).toBe(false)
  })

  it('findings 与 metrics 无数据时返回空数组', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '隐患项目' })
    const service = createOpsProjectsService(db)

    expect(service.findings(workspace.id)).toEqual([])
    expect(service.metrics(workspace.id)).toEqual([])
  })

  it('monitoring 按前端契约返回 enabled/rules/servers/alerts', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '监控项目' })
    const service = createOpsProjectsService(db)

    const result = service.monitoring(workspace.id)
    expect(typeof result.enabled).toBe('boolean')
    expect(result.rules).toEqual([])
    expect(result.servers).toEqual([])
    expect(result.alerts).toEqual([])
  })

  it('reports 无数据时返回 0 汇总', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '报表项目' })
    const service = createOpsProjectsService(db)

    const result = service.reports(workspace.id)
    expect(result.period).toBe('daily')
    expect(result.title).toBe('运维日报')
    expect(result.formula_version).toBe('reports-v1')
    expect(result.coverage).toMatchObject({
      servers: 0,
      servers_with_samples: 0,
      sample_count: 0,
      coverage_ratio: 0,
    })
    expect(result.servers).toEqual([])
    expect(result.findings).toMatchObject({
      opened: 0,
      resolved: 0,
      active_now: 0,
    })
    expect(result.alerts).toMatchObject({
      opened: 0,
      recovered: 0,
      active_now: 0,
    })
    expect(result.backups).toMatchObject({ created: 0, total_bytes: 0 })
    expect(result.jobs).toMatchObject({ total: 0 })
  })

  it('capacity 按前端契约返回 series/summary/notes', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '容量项目' })
    const service = createOpsProjectsService(db)

    const result = service.capacity(workspace.id)
    expect(result.workspace_id).toBe(workspace.id)
    expect(result.metric).toBe('disk.percent')
    expect(result.formula_version).toBe('capacity-linear-v1')
    expect(result.servers).toEqual([])
    expect(result.series).toEqual([])
    expect(result.summary).toMatchObject({
      series: 0,
      min_samples: 10,
      min_span_hours: 24,
    })
    expect(result.notes.length).toBeGreaterThan(0)
  })

  it('wikiPages 无页面时返回空数组', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: 'Wiki 项目' })
    const service = createOpsProjectsService(db)

    expect(service.wikiPages(workspace.id)).toEqual([])
  })

  it('wikiPages 返回前端约定的 snake_case 字段并支持范围过滤', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: 'Wiki 项目' })
    const page = createPage(db, {
      workspaceId: workspace.id,
      scopeType: 'server',
      scopeId: 'srv-a',
      category: 'identity',
      title: 'srv-a · 身份与访问',
      content: '# 身份与访问',
      freshnessAt: '2026-11-10 06:07:05.680942',
    })
    const service = createOpsProjectsService(db)

    expect(service.wikiPages(workspace.id)).toEqual([
      expect.objectContaining({
        id: page.id,
        workspace_id: workspace.id,
        scope_type: 'server',
        scope_id: 'srv-a',
        category: 'identity',
        current_version: 1,
        freshness_at: '2026-11-10T06:07:05.680942+00:00',
      }),
    ])
    expect(service.wikiPages(workspace.id, { scopeType: 'server', scopeId: 'srv-b' })).toEqual([])
  })

  it('scan 与 wikiRefresh 明确返回 unsupported', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '扫描项目' })
    const service = createOpsProjectsService(db)

    expect(service.scan(workspace.id)).toEqual({ ok: false, reason: '扫描执行器未接入' })
    expect(service.wikiRefresh(workspace.id)).toEqual({
      ok: false,
      reason: 'AI Wiki 刷新未接入',
    })
  })
})
