import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  listAgentVersions,
  listAgents,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { seedBuiltinExperts } from '../src/services/expert-seed'
import { createOpsHealthService } from '../src/services/ops-health'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function setup(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-seed-'))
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

describe('内置数据播种', () => {
  it('首次启动写入 11 位专家并发布版本，重复调用不重复创建', () => {
    const { db } = setup()
    expect(seedBuiltinExperts(db)).toBe(11)
    const agents = listAgents(db)
    expect(agents).toHaveLength(11)
    expect(agents.map((agent) => agent.name)).toEqual(
      expect.arrayContaining(['连接配置专家', '模型配置专家']),
    )
    expect(agents.every((agent) => agent.publishedVersionId)).toBe(true)
    for (const agent of agents) expect(listAgentVersions(db, agent.id)).toHaveLength(1)
    expect(seedBuiltinExperts(db)).toBe(0)
    expect(listAgents(db)).toHaveLength(11)
  })

  it('首次读取检查/告警规则时写入内置规则', () => {
    const { db } = setup()
    const health = createOpsHealthService(db)
    const rules = health.checks.rules()
    expect(rules.length).toBeGreaterThanOrEqual(40)
    expect(rules.every((rule) => rule.builtin)).toBe(true)
    const alerts = health.monitoring.alertRules()
    expect(alerts.length).toBeGreaterThanOrEqual(4)
    expect(alerts.every((rule) => rule.builtin)).toBe(true)
    // 幂等：再次读取不重复插入
    expect(health.checks.rules()).toHaveLength(rules.length)
  })
})
