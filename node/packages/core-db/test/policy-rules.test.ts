import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { applySchema, openDatabase, readSchemaFile, type DatabaseHandle, type OpsDatabase } from '../src'
import {
  createCommandPolicyRuleGroup,
  deleteCommandPolicyGroup,
  listCommandPolicyRules,
  setCommandPolicyGroupEnabled,
} from '../src/repositories/policy-rules'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-policy-group-'))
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

describe('command policy rule groups', () => {
  it('creates, toggles and deletes a group atomically', () => {
    const db = createDatabase()
    const created = createCommandPolicyRuleGroup(db, {
      groupName: '禁止删除业务目录',
      enabled: false,
      rules: [
        {
          name: '禁止删除 /opt/app',
          effect: 'deny',
          matcher: { executables: ['rm'], path_prefixes: ['/opt/app'] },
          reason: '业务目录不允许删除',
        },
        {
          name: '禁止 find --force',
          effect: 'deny',
          matcher: { executables: ['find'], flags_any: ['--force'] },
          reason: '避免强制删除',
        },
      ],
    })

    expect(created).toHaveLength(2)
    const groupId = created[0]?.groupId
    expect(groupId).toBeTruthy()
    expect(created.every((rule) => rule.groupId === groupId)).toBe(true)
    expect(created.every((rule) => rule.groupName === '禁止删除业务目录')).toBe(true)
    expect(created.every((rule) => rule.enabled === false)).toBe(true)
    expect(created.every((rule) => rule.matcherVersion === 2)).toBe(true)

    const enabled = setCommandPolicyGroupEnabled(db, groupId as string, true)
    expect(enabled).toHaveLength(2)
    expect(enabled.every((rule) => rule.enabled)).toBe(true)

    expect(deleteCommandPolicyGroup(db, groupId as string)).toBe(2)
    expect(listCommandPolicyRules(db)).toEqual([])
  })
})
