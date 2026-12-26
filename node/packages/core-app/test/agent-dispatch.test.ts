import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  claimJob,
  createEndpoint,
  createWorkspace,
  finishJob,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { runAgentCommand } from '../src/services/agent-dispatch'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function setup(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-dispatch-'))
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

describe('Agent 端点接管', () => {
  it('session_open → session_exec，跨命令复用会话', async () => {
    const { db } = setup()
    const workspace = createWorkspace(db, { name: 'Agent 项目' })
    const endpoint = createEndpoint(db, {
      workspaceId: workspace.id,
      name: 'Agent 端点',
      serverAlias: 'agent-a',
      status: 'active',
      capabilities: { shell_session: true },
    })
    const kinds: string[] = []
    let done = false

    const pump = async () => {
      while (!done) {
        const job = claimJob(db, endpoint.id)
        if (job) {
          kinds.push(job.kind)
          finishJob(db, job.id, {
            status: 'succeeded',
            stdout: job.kind === 'session_open' ? '' : 'flag=1\n/tmp',
          })
        }
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }

    const pumping = pump()
    const one = await runAgentCommand(db, 'agent-a', {
      command: 'export FLAG=1; cd /tmp',
      timeoutSeconds: 5,
      maxOutputChars: 1000,
    })
    const two = await runAgentCommand(db, 'agent-a', {
      command: 'echo flag=$FLAG; pwd',
      timeoutSeconds: 5,
      maxOutputChars: 1000,
    })
    expect(one).toContain('/tmp')
    expect(two).toContain('flag=1')
    // 只建立一次会话，后续命令复用。
    done = true
    await pumping.catch(() => undefined)
    expect(kinds.filter((kind) => kind === 'session_open')).toHaveLength(1)
  })

  it('Agent 任务失败时抛错，不把输出当作成功', async () => {
    const { db } = setup()
    const workspace = createWorkspace(db, { name: 'Agent 项目' })
    const endpoint = createEndpoint(db, {
      workspaceId: workspace.id,
      name: '失败端点',
      serverAlias: 'agent-fail',
      status: 'active',
    })
    let done = false
    const pump = async () => {
      while (!done) {
        const job = claimJob(db, endpoint.id)
        if (job) {
          finishJob(db, job.id, {
            status: 'failed',
            stdout: 'partial output',
            error: 'exit code 2',
          })
        }
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
    const pumping = pump()
    await expect(
      runAgentCommand(db, 'agent-fail', {
        command: 'exit 2',
        timeoutSeconds: 5,
        maxOutputChars: 1000,
      }),
    ).rejects.toThrow(/failed|partial output|exit code 2/)
    done = true
    await pumping.catch(() => undefined)
  })

  it('端点停用时拒绝下发任务', async () => {
    const { db } = setup()
    const workspace = createWorkspace(db, { name: 'Agent 项目' })
    createEndpoint(db, {
      workspaceId: workspace.id,
      name: '停用端点',
      serverAlias: 'agent-off',
      status: 'disabled',
    })
    await expect(
      runAgentCommand(db, 'agent-off', {
        command: 'echo hi',
        timeoutSeconds: 5,
        maxOutputChars: 1000,
      }),
    ).rejects.toThrow(/已停用/)
  })
})
