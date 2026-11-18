import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createWorkspace,
  getPage,
  listVersions,
  openDatabase,
  pageMeta,
  readSchemaFile,
  upsertFinding,
  WIKI_META_LAST_AUTHOR,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import {
  createOpsFindingsService,
  UnsupportedFindingActionError,
} from '../src/services/ops-findings'
import { createOpsWikiWriteService } from '../src/services/ops-wiki-write'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-wiki-findings-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

function expectStatus(fn: () => unknown, status: number): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught, '期望抛出错误但未抛出').toBeInstanceOf(Error)
  expect((caught as { statusCode?: number }).statusCode).toBe(status)
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('ops wiki write service', () => {
  it('创建页面并写入初始版本', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '运维空间' })
    const service = createOpsWikiWriteService(db)

    const page = service.pages.create({
      workspaceId: workspace.id,
      title: '  数据库巡检  ',
      content: '# 巡检清单',
    })
    expect(page.title).toBe('数据库巡检')
    expect(page.currentVersion).toBe(1)
    expect(listVersions(db, page.id).map((row) => row.version)).toEqual([1])

    expectStatus(() => service.pages.create({ workspaceId: 'missing', title: 'x' }), 404)
  })

  it('更新页面内容递增版本', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '运维空间' })
    const service = createOpsWikiWriteService(db)
    const page = service.pages.create({ workspaceId: workspace.id, title: '巡检', content: 'v1' })

    const updated = service.pages.update(page.id, { content: 'v2' })
    expect(updated.currentVersion).toBe(2)
    expect(updated.contentMd).toBe('v2')
    expect(listVersions(db, page.id).map((row) => row.version)).toEqual([2, 1])

    // 仅改标题不改内容，不产生新版本。
    const renamed = service.pages.update(page.id, { title: '巡检（新）' })
    expect(renamed.currentVersion).toBe(2)
    expect(renamed.title).toBe('巡检（新）')
  })

  it('写入页面备注并覆盖同一页', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '运维空间' })
    const service = createOpsWikiWriteService(db)
    const page = service.pages.create({ workspaceId: workspace.id, title: '巡检' })

    const note = service.notes.add(page.id, { content: '人工备注', updatedBy: 'alice' })
    expect(note.contentMd).toBe('人工备注')
    expect(note.updatedBy).toBe('alice')

    const again = service.notes.add(page.id, { content: '已处理', updatedBy: 'bob' })
    expect(again.id).toBe(note.id)
    expect(again.contentMd).toBe('已处理')
  })

  it('发布命名版本并记录作者', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '运维空间' })
    const service = createOpsWikiWriteService(db)
    const page = service.pages.create({ workspaceId: workspace.id, title: '巡检', content: 'v1' })

    const version = service.versions.create(page.id, {
      title: '巡检 v2',
      content: '正文 v2',
      author: 'alice',
    })
    expect(version.version).toBe(2)
    expect(version.contentMd).toBe('正文 v2')

    const refreshed = getPage(db, page.id)
    if (!refreshed) throw new Error('页面应存在')
    expect(refreshed.contentMd).toBe('正文 v2')
    expect(pageMeta(refreshed)[WIKI_META_LAST_AUTHOR]).toBe('alice')
  })

  it('pin 版本后移除页面并清理版本', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '运维空间' })
    const service = createOpsWikiWriteService(db)
    const page = service.pages.create({ workspaceId: workspace.id, title: '巡检', content: 'v1' })
    service.versions.create(page.id, { title: '巡检 v2', content: 'v2' })

    const pinned = service.versions.pin(page.id, 2)
    expect(pinned.pinned).toBe(true)
    expect(listVersions(db, page.id).find((row) => row.version === 1)?.pinned).toBe(false)

    expect(service.pages.remove(page.id)).toEqual({ id: page.id, deleted: true })
    expect(getPage(db, page.id)).toBeNull()
    expect(listVersions(db, page.id)).toHaveLength(0)
    expectStatus(() => service.pages.remove(page.id), 404)
  })

  it('缺失页面的写操作返回 404', () => {
    const db = createDatabase()
    const service = createOpsWikiWriteService(db)
    expectStatus(() => service.pages.update('missing', { content: 'x' }), 404)
    expectStatus(() => service.notes.add('missing', { content: 'x' }), 404)
    expectStatus(() => service.versions.create('missing', { title: 't', content: 'c' }), 404)
    expectStatus(() => service.versions.pin('missing', 1), 404)
  })
})

describe('ops findings service', () => {
  it('创建、列出并删除例外', () => {
    const db = createDatabase()
    const service = createOpsFindingsService(db)

    const created = service.exceptions.create({
      workspaceId: 'ws-1',
      serverId: 'web-01',
      ruleId: 'rule-1',
      fingerprint: 'fp-1',
      reason: '  已知问题  ',
      createdBy: 'alice',
    })
    expect(created.reason).toBe('已知问题')
    expect(service.exceptions.list()).toHaveLength(1)

    expect(service.exceptions.remove(created.id)).toEqual({ id: created.id, deleted: true })
    expect(service.exceptions.list()).toHaveLength(0)
    expectStatus(() => service.exceptions.remove(created.id), 404)

    expectStatus(
      () =>
        service.exceptions.create({
          workspaceId: 'ws-1',
          serverId: 'web-01',
          ruleId: 'rule-1',
          fingerprint: 'fp-2',
          reason: '   ',
          createdBy: 'alice',
        }),
      422,
    )
  })

  it('resolve finding 闭环', () => {
    const db = createDatabase()
    const service = createOpsFindingsService(db)
    const finding = upsertFinding(db, {
      workspaceId: 'ws-1',
      serverId: 'web-01',
      ruleId: 'rule-1',
      fingerprint: 'fp-1',
      title: '磁盘使用率过高',
    })
    expect(finding.status).toBe('open')

    const resolved = service.findings.resolve(finding.id)
    expect(resolved.status).toBe('resolved')
    expect(resolved.resolvedAt).not.toBeNull()

    expectStatus(() => service.findings.resolve('missing'), 404)
  })

  it('workflow resolve 与 unsupported', () => {
    const db = createDatabase()
    const service = createOpsFindingsService(db)

    const finding = upsertFinding(db, {
      workspaceId: 'ws-1',
      serverId: 'web-01',
      ruleId: 'rule-1',
      fingerprint: 'fp-1',
      title: '磁盘使用率过高',
    })
    const resolved = service.workflow.create(finding.id, { action: 'resolve' })
    expect(resolved.status).toBe('resolved')

    const other = upsertFinding(db, {
      workspaceId: 'ws-1',
      serverId: 'web-01',
      ruleId: 'rule-2',
      fingerprint: 'fp-2',
      title: '端口异常',
    })
    expect(() => service.workflow.create(other.id, { action: 'escalate' })).toThrowError(
      UnsupportedFindingActionError,
    )
  })
})
