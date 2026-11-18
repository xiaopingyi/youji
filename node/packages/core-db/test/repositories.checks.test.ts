import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  checksSummary,
  createException,
  createRule,
  deleteException,
  deleteRule,
  getRule,
  listExceptions,
  listFindings,
  listResults,
  listRules,
  openDatabase,
  readSchemaFile,
  recordResult,
  resolveFinding,
  updateRule,
  upsertFinding,
  type DatabaseHandle,
  type OpsDatabase,
} from '../src'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-checks-'))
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

describe('check rules', () => {
  it('creates a rule with defaults', () => {
    const db = createDatabase()
    const rule = createRule(db, { name: '磁盘检查' })
    expect(rule).toMatchObject({
      name: '磁盘检查',
      category: 'general',
      severity: 'medium',
      checkType: 'command',
      enabled: true,
      builtin: false,
      heavy: false,
      params: {},
    })
  })

  it('lists and filters rules', () => {
    const db = createDatabase()
    createRule(db, { name: 'a', workspaceId: 'w1' })
    createRule(db, { name: 'b', workspaceId: 'w2' })
    createRule(db, { name: 'c', workspaceId: 'w1', enabled: false })
    expect(listRules(db)).toHaveLength(3)
    expect(listRules(db, { workspaceId: 'w1' })).toHaveLength(2)
    expect(listRules(db, { workspaceId: 'w1', enabled: true })).toHaveLength(1)
  })

  it('updates a rule partially', () => {
    const db = createDatabase()
    const rule = createRule(db, { name: 'a', severity: 'low' })
    const updated = updateRule(db, rule.id, { name: 'b' })
    expect(updated).toMatchObject({ id: rule.id, name: 'b', severity: 'low' })
  })

  it('deletes a rule and returns null for missing ids', () => {
    const db = createDatabase()
    const rule = createRule(db, { name: 'a' })
    expect(deleteRule(db, rule.id)).toBe(true)
    expect(deleteRule(db, rule.id)).toBe(false)
    expect(getRule(db, rule.id)).toBeNull()
    expect(updateRule(db, rule.id, { name: 'x' })).toBeNull()
  })
})

describe('check results', () => {
  it('records and filters results', () => {
    const db = createDatabase()
    recordResult(db, {
      workspaceId: 'w1',
      serverId: 'web-1',
      ruleId: 'r1',
      ruleName: '磁盘',
      status: 'failed',
      severity: 'high',
      summary: '磁盘 95%',
    })
    recordResult(db, {
      workspaceId: 'w1',
      serverId: 'db-1',
      ruleId: 'r1',
      ruleName: '磁盘',
      status: 'passed',
    })
    expect(listResults(db)).toHaveLength(2)
    expect(listResults(db, { host: 'web-1' })).toHaveLength(1)
    expect(listResults(db, { ruleId: 'r1' })).toHaveLength(2)
    expect(listResults(db, { ruleId: 'missing' })).toHaveLength(0)
  })

  it('honours the result limit', () => {
    const db = createDatabase()
    for (let index = 0; index < 5; index += 1) {
      recordResult(db, {
        workspaceId: 'w1',
        serverId: 'web-1',
        ruleId: 'r1',
        ruleName: 'x',
        status: 'passed',
      })
    }
    expect(listResults(db, { limit: 2 })).toHaveLength(2)
  })
})

describe('findings', () => {
  const input = {
    workspaceId: 'w1',
    serverId: 'web-1',
    ruleId: 'r1',
    fingerprint: 'fp-1',
    title: '磁盘不足',
    severity: 'high',
  }

  it('creates and then updates the same finding', () => {
    const db = createDatabase()
    const first = upsertFinding(db, input)
    const second = upsertFinding(db, { ...input, severity: 'critical' })
    expect(second.id).toBe(first.id)
    expect(second.severity).toBe('critical')
    expect(listFindings(db)).toHaveLength(1)
  })

  it('filters and resolves findings', () => {
    const db = createDatabase()
    const finding = upsertFinding(db, input)
    upsertFinding(db, { ...input, fingerprint: 'fp-2', serverId: 'db-1' })
    expect(listFindings(db, { host: 'web-1' })).toHaveLength(1)
    const resolved = resolveFinding(db, finding.id)
    expect(resolved?.status).toBe('resolved')
    expect(listFindings(db, { status: 'open' })).toHaveLength(1)
    expect(resolveFinding(db, 'missing')).toBeNull()
  })
})

describe('finding exceptions', () => {
  it('creates, lists and deletes an exception', () => {
    const db = createDatabase()
    const exception = createException(db, {
      workspaceId: 'w1',
      serverId: 'web-1',
      ruleId: 'r1',
      fingerprint: 'fp-1',
      reason: '已知问题',
      createdBy: 'alice',
    })
    expect(listExceptions(db)).toHaveLength(1)
    expect(deleteException(db, exception.id)).toBe(true)
    expect(deleteException(db, exception.id)).toBe(false)
  })

  it('enforces the exception uniqueness', () => {
    const db = createDatabase()
    const base = {
      workspaceId: 'w1',
      serverId: 'web-1',
      ruleId: 'r1',
      fingerprint: 'fp-1',
      reason: 'x',
      createdBy: 'alice',
    }
    createException(db, base)
    expect(() => createException(db, base)).toThrow()
  })
})

describe('checks summary', () => {
  it('counts results and open findings', () => {
    const db = createDatabase()
    recordResult(db, {
      workspaceId: 'w1',
      serverId: 'web-1',
      ruleId: 'r1',
      ruleName: 'x',
      status: 'failed',
      severity: 'high',
    })
    recordResult(db, {
      workspaceId: 'w1',
      serverId: 'web-1',
      ruleId: 'r1',
      ruleName: 'x',
      status: 'passed',
      severity: 'low',
    })
    upsertFinding(db, {
      workspaceId: 'w1',
      serverId: 'web-1',
      ruleId: 'r1',
      fingerprint: 'fp',
      title: 'x',
    })
    expect(checksSummary(db)).toEqual({
      status: { failed: 1, passed: 1 },
      severity: { high: 1, low: 1 },
      openFindings: 1,
    })
  })
})
