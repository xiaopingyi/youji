import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { getTableName } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'

import * as schema from '../src'
import {
  applySchema,
  countTables,
  listTables,
  openDatabase,
  readSchemaFile,
  sessions,
  tableColumns,
  type DatabaseHandle,
} from '@ops-agent/core-db'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-db-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('sqlite schema', () => {
  it('applies the frozen 87-table schema', () => {
    const { sqlite } = createDatabase()
    // FTS5 会额外生成 memory_entry_fts_* 影子表，统计冻结业务表时排除。
    expect(listTables(sqlite).filter((name) => !name.startsWith('memory_entry_fts'))).toHaveLength(87)
    expect(listTables(sqlite)).toContain('sessions')
    expect(listTables(sqlite)).toContain('run_events')
    expect(listTables(sqlite)).toContain('server_targets')
  })

  it('maps every frozen table into drizzle', () => {
    const names = new Set<string>()
    for (const value of Object.values(schema)) {
      if (!value || typeof value !== 'object') continue
      try {
        const name = getTableName(value as never)
        if (typeof name === 'string' && name) names.add(name)
      } catch {
        // non-table exports are ignored
      }
    }
    expect(names.size).toBe(87)
    expect(names.has('access_nodes')).toBe(true)
    expect(names.has('wiki_pages')).toBe(true)
  })

  it('keeps the sessions column contract', () => {
    const { sqlite } = createDatabase()
    expect(tableColumns(sqlite, 'sessions')).toEqual([
      'id',
      'title',
      'model_provider_id',
      'model_entry_id',
      'workspace_id',
      'project_alias',
      'project_aliases',
      'skill_item_ids',
      'mcp_server_ids',
      'permission_mode',
      'plan_approval',
      'goal_mode',
      'goal_max_rounds',
      'share_memory',
      'pinned',
      'unread',
      'last_run_status',
      'last_run_at',
      'created_at',
    ])
  })

  it('round-trips rows through drizzle', () => {
    const { db } = createDatabase()
    db.insert(sessions)
      .values({
        id: 's-1',
        title: '迁移测试',
        permissionMode: 'auto',
        planApproval: false,
        goalMode: false,
        goalMaxRounds: 5,
        shareMemory: true,
        pinned: false,
        unread: true,
      })
      .run()

    const rows = db.select().from(sessions).all()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe('s-1')
    expect(rows[0]?.planApproval).toBe(false)
    expect(rows[0]?.shareMemory).toBe(true)
  })
})
