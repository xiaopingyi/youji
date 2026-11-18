import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { applySchema, openDatabase, readSchemaFile, type DatabaseHandle } from '@ops-agent/core-db'
import { createRpcGateway } from '@ops-agent/rpc'

import { createRpcServices } from '../src/rpc-registry'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function setup(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-scheduled-rpc-'))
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

describe('scheduled-tasks RPC', () => {
  it('接受下划线入参，返回视图并支持手动触发', async () => {
    const { db } = setup()
    const gateway = createRpcGateway({ services: createRpcServices(db) })

    const created = (await gateway.invoke('scheduled-tasks.create', {
      name: '每日巡检',
      prompt: '检查磁盘',
      cron_expression: '0 9 * * *',
    })) as Record<string, unknown>
    expect(created.id).toBeTruthy()
    expect(created.cron_expression).toBe('0 9 * * *')
    expect(created.next_run_at).toBeTruthy()
    expect(created.enabled).toBe(true)

    const listed = (await gateway.invoke('scheduled-tasks.list', {})) as Array<
      Record<string, unknown>
    >
    expect(listed).toHaveLength(1)
    expect(listed[0]?.id).toBe(created.id)

    const updated = (await gateway.invoke('scheduled-tasks.update', {
      task_id: created.id,
      enabled: false,
    })) as Record<string, unknown>
    expect(updated.enabled).toBe(false)
    expect(updated.next_run_at).toBeNull()

    const run = (await gateway.invoke('scheduled-tasks.run', {
      task_id: created.id,
    })) as Record<string, unknown>
    expect(run).toMatchObject({ task_id: created.id, status: 'queued' })
    expect(run.run_id).toBeTruthy()

    const runs = (await gateway.invoke('scheduled-tasks.runs.list', {
      task_id: created.id,
    })) as Array<Record<string, unknown>>
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ id: run.run_id, status: 'queued' })
  })

  it('cron 不合法返回 invalid_argument，缺失任务返回 not_found', async () => {
    const { db } = setup()
    const gateway = createRpcGateway({ services: createRpcServices(db) })

    await expect(
      gateway.invoke('scheduled-tasks.create', {
        name: '错误 cron',
        prompt: 'p',
        cron_expression: '* * * *',
      }),
    ).rejects.toMatchObject({ code: 'invalid_argument' })
    await expect(
      gateway.invoke('scheduled-tasks.run', { task_id: 'missing' }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })
})
