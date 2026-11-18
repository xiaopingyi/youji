import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  openDatabase,
  readSchemaFile,
  workspaces,
  type DatabaseHandle,
  type OpsDatabase,
} from '../src'
import {
  MAX_WORKSPACE_FOLDERS,
  archiveWorkspace,
  createWorkspace,
  deleteWorkspace,
  getWorkspace,
  listWorkspaces,
  normalizeWorkspaceFolders,
  restoreWorkspace,
  updateWorkspace,
  WorkspaceValidationError,
} from '../src/repositories/workspaces'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-workspaces-'))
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

describe('createWorkspace', () => {
  it('creates a workspace with defaults', () => {
    const db = createDatabase()
    const row = createWorkspace(db, { name: '  生产运维  ', folders: ['/srv/app', ' /opt/logs '] })
    expect(row.id).toBeTruthy()
    expect(row.name).toBe('生产运维')
    expect(row.folders).toEqual(['/srv/app', '/opt/logs'])
    expect(row.sortOrder).toBe(1)
    expect(row.retrievalRevision).toBe(0)
    expect(row.enabled).toBe(true)
    expect(row.indexEnabled).toBe(true)
    expect(row.archivedAt).toBeNull()
    expect(row.description).toBeNull()
    expect(row.createdAt).toBeTruthy()
  })

  it('increments sort_order for each new workspace', () => {
    const db = createDatabase()
    expect(createWorkspace(db, { name: '一' }).sortOrder).toBe(1)
    expect(createWorkspace(db, { name: '二' }).sortOrder).toBe(2)
    expect(createWorkspace(db, { name: '三' }).sortOrder).toBe(3)
  })

  it('allows a workspace without folders', () => {
    const db = createDatabase()
    expect(createWorkspace(db, { name: '纯远程' }).folders).toEqual([])
  })
})

describe('listWorkspaces', () => {
  it('orders by sort_order then created_at', () => {
    const db = createDatabase()
    const first = createWorkspace(db, { name: '一' })
    const second = createWorkspace(db, { name: '二' })
    db.insert(workspaces)
      .values([
        {
          id: 'late',
          name: '晚建',
          folders: [],
          indexEnabled: true,
          enabled: true,
          sortOrder: 0,
          retrievalRevision: 0,
          createdAt: '2026-02-02 00:00:00',
        },
        {
          id: 'early',
          name: '早建',
          folders: [],
          indexEnabled: true,
          enabled: true,
          sortOrder: 0,
          retrievalRevision: 0,
          createdAt: '2026-01-01 00:00:00',
        },
      ])
      .run()
    expect(listWorkspaces(db).map((row) => row.id)).toEqual(['early', 'late', first.id, second.id])
  })

  it('excludes archived rows by default and includes them on demand', () => {
    const db = createDatabase()
    const keep = createWorkspace(db, { name: '保留' })
    const archived = createWorkspace(db, { name: '归档' })
    archiveWorkspace(db, archived.id)
    expect(listWorkspaces(db).map((row) => row.id)).toEqual([keep.id])
    expect(listWorkspaces(db, { includeArchived: true }).map((row) => row.id)).toEqual([
      keep.id,
      archived.id,
    ])
  })
})

describe('archive and restore', () => {
  it('archives a workspace and bumps the retrieval revision', () => {
    const db = createDatabase()
    const created = createWorkspace(db, { name: '空间' })
    const archived = archiveWorkspace(db, created.id)
    expect(archived?.enabled).toBe(false)
    expect(archived?.archivedAt).toBeTruthy()
    expect(archived?.retrievalRevision).toBe(1)
  })

  it('restores a workspace', () => {
    const db = createDatabase()
    const created = createWorkspace(db, { name: '空间' })
    archiveWorkspace(db, created.id)
    const restored = restoreWorkspace(db, created.id)
    expect(restored?.enabled).toBe(true)
    expect(restored?.archivedAt).toBeNull()
    expect(restored?.retrievalRevision).toBe(2)
    expect(listWorkspaces(db)).toHaveLength(1)
  })

  it('returns null when the workspace is missing', () => {
    const db = createDatabase()
    expect(getWorkspace(db, 'missing')).toBeNull()
    expect(archiveWorkspace(db, 'missing')).toBeNull()
    expect(restoreWorkspace(db, 'missing')).toBeNull()
    expect(updateWorkspace(db, 'missing', { name: 'x' })).toBeNull()
  })
})

describe('updateWorkspace', () => {
  it('patches only the provided fields', () => {
    const db = createDatabase()
    const created = createWorkspace(db, { name: '旧名', folders: ['/srv/a'], description: '说明' })
    const updated = updateWorkspace(db, created.id, {
      name: '新名',
      folders: ['/srv/b', '/srv/c'],
      icon: 'box',
    })
    expect(updated).toMatchObject({
      name: '新名',
      folders: ['/srv/b', '/srv/c'],
      icon: 'box',
      description: '说明',
      retrievalRevision: 0,
    })
    expect(updated?.updatedAt).toBeTruthy()
  })

  it('bumps the retrieval revision when enabling changes', () => {
    const db = createDatabase()
    const created = createWorkspace(db, { name: '空间' })
    const disabled = updateWorkspace(db, created.id, { enabled: false })
    expect(disabled?.enabled).toBe(false)
    expect(disabled?.retrievalRevision).toBe(1)
    const renamed = updateWorkspace(db, created.id, { name: '改名' })
    expect(renamed?.retrievalRevision).toBe(1)
  })
})

describe('deleteWorkspace', () => {
  it('deletes an existing workspace', () => {
    const db = createDatabase()
    const created = createWorkspace(db, { name: '空间' })
    expect(deleteWorkspace(db, created.id)).toBe(true)
    expect(getWorkspace(db, created.id)).toBeNull()
    expect(deleteWorkspace(db, created.id)).toBe(false)
  })
})

describe('validation', () => {
  it('rejects an empty name', () => {
    const db = createDatabase()
    expect(() => createWorkspace(db, { name: '   ' })).toThrow(WorkspaceValidationError)
    const created = createWorkspace(db, { name: '空间' })
    expect(() => updateWorkspace(db, created.id, { name: '' })).toThrow(WorkspaceValidationError)
  })

  it('rejects relative folder paths', () => {
    const db = createDatabase()
    expect(() => createWorkspace(db, { name: '空间', folders: ['srv/app'] })).toThrow(/绝对路径/)
    expect(() => createWorkspace(db, { name: '空间', folders: ['~/work'] })).toThrow(
      WorkspaceValidationError,
    )
    const created = createWorkspace(db, { name: '空间' })
    expect(() => updateWorkspace(db, created.id, { folders: ['./relative'] })).toThrow(
      WorkspaceValidationError,
    )
  })

  it('rejects more than the folder limit', () => {
    const db = createDatabase()
    const folders = Array.from({ length: MAX_WORKSPACE_FOLDERS + 1 }, (_, i) => `/srv/${i}`)
    expect(() => createWorkspace(db, { name: '空间', folders })).toThrow(/最多/)
    const allowed = folders.slice(0, MAX_WORKSPACE_FOLDERS)
    expect(createWorkspace(db, { name: '空间', folders: allowed }).folders).toHaveLength(
      MAX_WORKSPACE_FOLDERS,
    )
  })

  it('normalizes folders without touching the filesystem', () => {
    expect(normalizeWorkspaceFolders([' /srv/a ', '/srv/a', '', '/srv/b'])).toEqual([
      '/srv/a',
      '/srv/b',
    ])
    expect(normalizeWorkspaceFolders(['C:\\Users\\ops', '\\\\nas\\share'])).toEqual([
      'C:\\Users\\ops',
      '\\\\nas\\share',
    ])
    expect(normalizeWorkspaceFolders(['/does/not/exist/anywhere'])).toEqual([
      '/does/not/exist/anywhere',
    ])
  })
})
