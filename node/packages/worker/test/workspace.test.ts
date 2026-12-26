import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createRun,
  createWorkspace,
  openDatabase,
  readSchemaFile,
  sessions,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import {
  WORKSPACE_TOOLS,
  WorkspaceDiagnosticError,
  executeWorkspaceTool,
  workspaceRoot,
} from '../src/workspace'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup(options: { withWorkspace?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-workspace-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const db: OpsDatabase = handle.db
  const folder = join(dir, 'project')
  const workspace = createWorkspace(db, {
    name: '项目',
    folders: options.withWorkspace === false ? [] : [folder],
  })
  db.insert(sessions)
    .values({
      id: 's-1',
      title: 's-1',
      permissionMode: 'auto',
      planApproval: false,
      goalMode: false,
      goalMaxRounds: 5,
      shareMemory: true,
      pinned: false,
      unread: false,
      workspaceId: options.withWorkspace === false ? null : workspace.id,
    })
    .run()
  const run = createRun(db, { sessionId: 's-1', question: 'x' })
  return { db, run, folder, dir }
}

describe('workspace tools', () => {
  it('registers the expected workspace tool set', () => {
    expect(WORKSPACE_TOOLS.map((tool) => tool.name)).toEqual([
      'workspace_shell',
      'workspace_read',
      'workspace_list',
      'workspace_write',
      'workspace_search',
      'web_fetch',
      'web_search',
      'web_images',
    ])
    expect(WORKSPACE_TOOLS.find((tool) => tool.name === 'workspace_shell')).toMatchObject({
      read_only: false,
      requires_approval: true,
    })
    expect(WORKSPACE_TOOLS.find((tool) => tool.name === 'workspace_read')?.read_only).toBe(true)
    expect(WORKSPACE_TOOLS.find((tool) => tool.name === 'web_fetch')).toMatchObject({
      read_only: true,
      requires_approval: false,
    })
  })

  it('web_fetch 拒绝本机、内网和非 http(s) 地址', async () => {
    for (const url of [
      'http://127.0.0.1:8080/a',
      'http://localhost/a',
      'http://10.0.0.2/a',
      'http://172.20.1.1/a',
      'http://192.168.1.1/a',
      'http://[::1]/a',
    ]) {
      await expect(executeWorkspaceTool('web_fetch', { url }, '')).rejects.toThrow('内网/本机地址')
    }
    await expect(
      executeWorkspaceTool('web_fetch', { url: 'file:///etc/passwd' }, ''),
    ).rejects.toThrow('只支持 http/https')
  })

  it('resolves the session workspace and executes shell/read/write/list/search', async () => {
    const { db, run, folder } = setup()
    const root = workspaceRoot(db, run.id)
    expect(root).toBe(resolve(folder))

    // vitest 沙箱内无法 spawn 子进程；shell 由 E2E 覆盖，这里验证文件类工具。
    await executeWorkspaceTool('workspace_write', { path: 'a.txt', content: 'WORKSPACE-OK' }, root)
    await executeWorkspaceTool('workspace_write', { path: 'b.txt', content: 'hello search' }, root)

    expect(await executeWorkspaceTool('workspace_read', { path: 'a.txt' }, root)).toContain(
      'WORKSPACE-OK',
    )
    expect(await executeWorkspaceTool('workspace_read', { path: 'b.txt' }, root)).toBe(
      'hello search',
    )
    const list = await executeWorkspaceTool('workspace_list', {}, root)
    expect(list).toContain('f a.txt')
    expect(list).toContain('f b.txt')
    const found = await executeWorkspaceTool('workspace_search', { query: 'search' }, root)
    expect(found).toContain('b.txt:1')
  })

  it.skipIf(process.platform === 'win32')(
    'workspace_shell 不继承无关环境变量，超时会结束派生的子进程',
    async () => {
      const { db, run } = setup()
      const root = workspaceRoot(db, run.id)
      mkdirSync(root, { recursive: true })
      process.env.OPS_AGENT_TEST_LEAK = 'leaked'
      try {
        const output = await executeWorkspaceTool(
          'workspace_shell',
          { command: 'echo "leak=${OPS_AGENT_TEST_LEAK:-none}"' },
          root,
        )
        expect(output).toContain('leak=none')
      } finally {
        delete process.env.OPS_AGENT_TEST_LEAK
      }

      const timedOut = await executeWorkspaceTool(
        'workspace_shell',
        { command: 'sleep 30 & echo $! > child.pid; wait', timeout_seconds: 1 },
        root,
      ).catch((error: unknown) => error)
      expect(timedOut).toBeInstanceOf(WorkspaceDiagnosticError)
      expect((timedOut as WorkspaceDiagnosticError).isError).toBe(true)
      expect((timedOut as WorkspaceDiagnosticError).diagnostic).toMatchObject({
        executed: true,
        ok: false,
        status: 'timeout',
        complete: false,
        data: { exit_code: null },
      })
      expect((timedOut as Error).message).toContain('命令超时')
      const pid = Number(
        (await executeWorkspaceTool('workspace_read', { path: 'child.pid' }, root)).trim(),
      )
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100))
      expect(() => process.kill(pid, 0)).toThrow()
    },
  )

  it.skipIf(process.platform === 'win32')(
    'preserves nonzero exit stdout/stderr and rejects invalid shell timeouts',
    async () => {
      const { db, run } = setup()
      const root = workspaceRoot(db, run.id)
      mkdirSync(root, { recursive: true })
      const error = await executeWorkspaceTool(
        'workspace_shell',
        {
          command: "printf 'observed output'; printf 'observed error' >&2; exit 7",
        },
        root,
      ).catch((value: unknown) => value)
      expect(error).toBeInstanceOf(WorkspaceDiagnosticError)
      const failure = error as WorkspaceDiagnosticError
      expect(failure.diagnostic).toMatchObject({
        executed: true,
        ok: false,
        status: 'failed',
        error_code: 'nonzero_exit',
        complete: true,
        data: {
          stdout: 'observed output',
          stderr: expect.stringContaining('observed error'),
          exit_code: 7,
        },
      })
      expect(JSON.parse(failure.message)).toEqual(failure.diagnostic)
      expect(failure.content).toBe(failure.message)
      for (const timeout_seconds of [NaN, 0, 601, '1', 1.5]) {
        await expect(
          executeWorkspaceTool('workspace_shell', { command: 'true', timeout_seconds }, root),
        ).rejects.toThrow('timeout_seconds')
      }
    },
  )

  it.skipIf(process.platform === 'win32')(
    'keeps pipeline failure output and redacts credential assignments',
    async () => {
      const { db, run } = setup()
      const root = workspaceRoot(db, run.id)
      mkdirSync(root, { recursive: true })
      const error = await executeWorkspaceTool(
        'workspace_shell',
        {
          command:
            'printf \'pipeline evidence\' | /bin/sh -c \'read line; printf "%s" "$line"; printf "token=SECRET_TOKEN" >&2; exit 9\'',
        },
        root,
      ).catch((value: unknown) => value)
      const failure = error as WorkspaceDiagnosticError
      expect(failure.diagnostic.data).toMatchObject({
        stdout: 'pipeline evidence',
        stderr: expect.stringContaining('token=[REDACTED]'),
        exit_code: 9,
      })
      expect(failure.content).not.toContain('SECRET_TOKEN')
    },
  )

  it('rejects paths outside the workspace', async () => {
    const { db, run } = setup()
    const root = workspaceRoot(db, run.id)
    await expect(
      executeWorkspaceTool('workspace_read', { path: '../outside.txt' }, root),
    ).rejects.toThrow('路径不在当前工作区内')
  })

  it('reports a clear error when the session has no workspace', () => {
    const { db, run } = setup({ withWorkspace: false })
    expect(() => workspaceRoot(db, run.id)).toThrow('未绑定项目工作区')
  })
})
