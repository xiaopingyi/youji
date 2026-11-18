import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  archiveWorkspace,
  getAgent,
  getLibraryItem,
  listAgentVersions,
  listLibraryVersions,
  listMemoryEntries,
  listWorkspaces,
  openDatabase,
  readSchemaFile,
  WorkspaceValidationError,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { closeMemoryRuntime, configureMemoryRuntime, getMemoryRuntime } from '../src/services/memory-core'
import { ProjectMemoryError, upsertProjectMemory } from '../src/services/project-memory'
import { createWriteContentService } from '../src/services/write-content'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-write-content-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-write-folder-'))
  dirs.push(dir)
  return dir
}

/** 断言抛出错误的 statusCode。 */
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

describe('write content service / workspaces', () => {
  it('创建、更新、删除工作区', () => {
    const db = createDatabase()
    const service = createWriteContentService(db)
    const folder = tempDir()

    const created = service.workspaces.create({
      name: '  项目一  ',
      folders: [folder, folder],
    })
    expect(created.name).toBe('项目一')
    expect(created.folders).toEqual([folder])
    expect(created.enabled).toBe(true)

    const updated = service.workspaces.update(created.id, { description: '交接说明' })
    expect(updated.description).toBe('交接说明')

    expect(service.workspaces.remove(created.id)).toEqual({ id: created.id, deleted: true })
    expect(listWorkspaces(db)).toHaveLength(0)
    expectStatus(() => service.workspaces.remove(created.id), 404)
  })

  it('归档后可恢复，并按 ids 重排顺序', () => {
    const db = createDatabase()
    const service = createWriteContentService(db)

    const first = service.workspaces.create({ name: 'A' })
    const second = service.workspaces.create({ name: 'B' })
    expect(listWorkspaces(db).map((row) => row.name)).toEqual(['A', 'B'])

    archiveWorkspace(db, first.id)
    expect(listWorkspaces(db).map((row) => row.name)).toEqual(['B'])
    expect(service.workspaces.restore(first.id).enabled).toBe(true)

    expect(service.workspaces.reorder([second.id, first.id])).toEqual({
      ids: [second.id, first.id],
    })
    expect(listWorkspaces(db).map((row) => row.name)).toEqual(['B', 'A'])

    expect(() => service.workspaces.reorder([])).toThrowError(WorkspaceValidationError)
  })
})

describe('write content service / memories', () => {
  function withMemory(db: OpsDatabase) {
    const dir = tempDir()
    configureMemoryRuntime({ databasePath: join(dir, 'app.db') })
    return createWriteContentService(db)
  }

  afterEach(() => closeMemoryRuntime())

  it('记忆只写入 memory-core，旧表不再写入', () => {
    const db = createDatabase()
    const service = withMemory(db)
    const workspace = service.workspaces.create({ name: '记忆空间' })

    const created = service.memories.create(workspace.id, {
      entity: 'web-01',
      predicate: 'cpu',
      value: '8C',
      environment_alias: 'web-01',
    })
    expect(created).toMatchObject({
      value: '8C',
      status: 'active',
      workspace_id: workspace.id,
      environment_alias: 'web-01',
      source_level: 'user_confirmed',
      memory_core: true,
    })
    expect(listMemoryEntries(db, { workspaceId: workspace.id })).toHaveLength(0)
    expectStatus(
      () => service.memories.create(workspace.id, { entity: 'web-01', predicate: 'cpu', value: '16C', environment_alias: 'web-01' }),
      409,
    )

    expect(service.memories.confirm(workspace.id, created.id).status).toBe('active')
    expectStatus(() => service.memories.confirm(workspace.id, 'missing'), 404)
  })

  it('遗忘后其他工作区不能操作，且同一事实不会被自动写回', () => {
    const db = createDatabase()
    const service = withMemory(db)
    const workspace = service.workspaces.create({ name: '遗忘空间' })
    const other = service.workspaces.create({ name: '别的空间' })

    const created = service.memories.create(workspace.id, {
      entity: 'db-01',
      predicate: 'role',
      value: 'primary',
    })
    expectStatus(() => service.memories.forget(other.id, created.id), 404)
    expect(service.memories.forget(workspace.id, created.id).status).toBe('forgotten')
    expectStatus(() => service.memories.forget(workspace.id, 'missing'), 404)

    const runtime = getMemoryRuntime()!
    expect(() =>
      upsertProjectMemory(runtime, workspace.id, {
        entity: 'db-01',
        predicate: 'role',
        value: 'primary',
        sourceLevel: 'assistant_inferred',
        origin: 'agent',
      }),
    ).toThrow(ProjectMemoryError)
  })
})

describe('write content service / agents and library', () => {
  it('智能体发布版本并更新已发布指针', () => {
    const db = createDatabase()
    const service = createWriteContentService(db)

    const agent = service.agents.create({ name: '巡检助手', draftConfig: { steps: 1 } })
    expect(agent.publishedVersionId).toBeNull()

    const first = service.agents.publish(agent.id)
    expect(first.version).toBe(1)
    expect(first.config).toMatchObject({
      system_prompt: '',
      tools: [],
      max_iterations: 12,
      knowledge_scope: 'public',
    })
    expect(getAgent(db, agent.id)?.publishedVersionId).toBe(first.id)

    service.agents.update(agent.id, { draftConfig: { steps: 2 } })
    const second = service.agents.publish(agent.id)
    expect(second.version).toBe(2)
    expect(listAgentVersions(db, agent.id).map((row) => row.version)).toEqual([2, 1])

    expect(service.agents.remove(agent.id)).toEqual({ id: agent.id, deleted: true })
    expectStatus(() => service.agents.publish(agent.id), 404)
  })

  it('资源库发布版本支持草稿与指定内容', () => {
    const db = createDatabase()
    const service = createWriteContentService(db)

    const item = service.library.create({
      kind: 'prompt',
      name: '排障提示词',
      draftContent: 'draft-v1',
    })

    const first = service.library.publish(item.id)
    expect(first.version).toBe(1)
    expect(first.content).toBe('draft-v1')

    service.library.update(item.id, { draftContent: 'draft-v2' })
    const second = service.library.publish(item.id, 'override-v2')
    expect(second.version).toBe(2)
    expect(second.content).toBe('override-v2')
    expect(listLibraryVersions(db, item.id).map((row) => row.version)).toEqual([2, 1])

    expect(service.library.remove(item.id)).toEqual({ id: item.id, deleted: true })
    expect(getLibraryItem(db, item.id)).toBeNull()
    expectStatus(() => service.library.publish(item.id), 404)
  })

  it('拒绝空名称并校验前置工作区', () => {
    const db = createDatabase()
    const service = createWriteContentService(db)

    expectStatus(() => service.workspaces.create({ name: '   ' }), 422)
    expectStatus(() => service.agents.create({ name: '' }), 422)
    expectStatus(() => service.library.create({ kind: 'prompt', name: '  ' }), 422)
    expectStatus(() => service.memories.create('ws-missing', { entity: 'e', predicate: 'p', value: 'v' }), 404)
  })
})
