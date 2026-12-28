import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  appendSessionEvent,
  createDocument,
  createPage,
  createRun,
  createSession,
  createWorkspace,
  listChangeSteps,
  listChanges,
  listNotes,
  openDatabase,
  projectResources,
  readSchemaFile,
  replaceChunks,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { archiveToolResult, type ChatResponse, type ModelClient } from '@ops-agent/core-agent'

import BetterSqlite3 from 'better-sqlite3'
import { upsertProjectMemory } from '@ops-agent/core-app'
import { MemoryCore } from '@ops-agent/memory-core'
import { OpsMemoryRuntime } from '@ops-agent/memory-ops-adapter'

import { buildRunRuntime } from '../src/runtime'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const previousDataDir = process.env.OPS_AGENT_DATA_DIR

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-context-tools-'))
  dirs.push(dir)
  process.env.OPS_AGENT_DATA_DIR = dir
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

const model: ModelClient = {
  async chat(): Promise<ChatResponse> {
    return { content: 'ok', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } }
  },
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (previousDataDir === undefined) delete process.env.OPS_AGENT_DATA_DIR
  else process.env.OPS_AGENT_DATA_DIR = previousDataDir
})

describe('context tools', () => {
  it('read_context_ref 分页读取，并拒绝跨会话引用', async () => {
    const db = createDatabase()
    const session = createSession(db, { title: '上下文' })
    const run = createRun(db, { sessionId: session.id, question: 'q' })
    const content = 'A'.repeat(5000) + 'B'.repeat(5000)
    const stored = archiveToolResult(db, {
      sessionId: session.id,
      runId: run.id,
      callId: 'call-1',
      content,
    })
    const runtime = buildRunRuntime({ db, model, permissionMode: 'auto' })
    const tool = runtime.tools.find((item) => item.name === 'read_context_ref')
    expect(tool).toBeTruthy()

    const first = await runtime.callTool(
      tool!,
      { ref: stored.ref as string, max_chars: 500 },
      run.id,
    )
    expect(first.isError).toBeFalsy()
    expect(first.content).toContain(stored.ref as string)
    expect(first.content).toContain('本次返回 0-500')
    expect(first.content).toContain('还有更多内容')

    const second = await runtime.callTool(
      tool!,
      { ref: stored.ref as string, offset: 500, max_chars: 500 },
      run.id,
    )
    expect(second.content).toContain('本次返回 500-1000')

    const otherSession = createSession(db, { title: '另一个会话' })
    const otherRun = createRun(db, { sessionId: otherSession.id, question: 'q2' })
    const denied = await runtime.callTool(tool!, { ref: stored.ref as string }, otherRun.id)
    expect(denied.isError).toBe(true)
    expect(denied.content).toContain('不属于当前会话')
  })

  it('跨运行回读历史引用保持脱敏，而当前运行可读取已获准结果', async () => {
    const db = createDatabase()
    const session = createSession(db, { title: '历史引用' })
    const previous = createRun(db, { sessionId: session.id, question: '读取配置' })
    const stored = archiveToolResult(db, {
      sessionId: session.id,
      runId: previous.id,
      callId: 'sensitive-read',
      content: `password=synthetic-secret\n${'x'.repeat(9000)}`,
    })
    const runtime = buildRunRuntime({ db, model, permissionMode: 'auto' })
    const tool = runtime.tools.find((item) => item.name === 'read_context_ref')!
    const sameRun = await runtime.callTool(tool, { ref: stored.ref }, previous.id)
    expect(sameRun.content).toContain('synthetic-secret')
    const current = createRun(db, { sessionId: session.id, question: '看历史结论' })
    const historical = await runtime.callTool(tool, { ref: stored.ref }, current.id)
    expect(historical.content).not.toContain('synthetic-secret')
    expect(historical.content).toContain('[REDACTED]')
    expect(historical.content).toContain('历史结果已脱敏')
  })

  it('search_session_history 检索本会话历史并排除当前运行', async () => {
    const db = createDatabase()
    const session = createSession(db, { title: '检索' })
    const run = createRun(db, { sessionId: session.id, question: '磁盘满了怎么查' })
    appendSessionEvent(db, {
      sessionId: session.id,
      runId: 'old-run',
      kind: 'message',
      role: 'assistant',
      content: '先执行 df -h 查看磁盘使用率，再检查 /var/log 下的大文件。',
    })
    appendSessionEvent(db, {
      sessionId: session.id,
      runId: run.id,
      kind: 'message',
      role: 'user',
      content: '磁盘满了怎么查？这是当前运行的问题。',
    })
    const runtime = buildRunRuntime({ db, model, permissionMode: 'auto' })
    const tool = runtime.tools.find((item) => item.name === 'search_session_history')
    expect(tool).toBeTruthy()

    const result = await runtime.callTool(tool!, { query: '磁盘 使用率', limit: 5 }, run.id)
    expect(result.isError).toBeFalsy()
    expect(result.content).toContain('本会话历史检索结果')
    expect(result.content).toContain('df -h')
    expect(result.content).not.toContain('当前运行的问题')

    const empty = await runtime.callTool(tool!, { query: '不存在的词' }, run.id)
    expect(empty.content).toContain('没有在本会话历史中找到匹配内容')
  })

  it('search_tools 返回匹配工具并记住候选', async () => {
    const db = createDatabase()
    const runtime = buildRunRuntime({ db, model, permissionMode: 'auto' })
    const tool = runtime.tools.find((item) => item.name === 'search_tools')
    expect(tool).toBeTruthy()

    const result = await runtime.callTool(tool!, { query: '命令 执行' }, null)
    expect(result.isError).toBeFalsy()
    const payload = JSON.parse(result.content) as {
      matches: Array<{ name: string; description: string }>
    }
    expect(payload.matches.length).toBeGreaterThan(0)
    expect(
      payload.matches.some((item) => item.name.includes('command') || item.name.includes('shell')),
    ).toBe(true)

    const empty = await runtime.callTool(tool!, { query: '' }, null)
    expect(empty.isError).toBe(true)
  })

  it('search_tools 能检索到配置修改工具 config_plan/config_apply', async () => {
    const db = createDatabase()
    const runtime = buildRunRuntime({ db, model, permissionMode: 'auto' })
    const tool = runtime.tools.find((item) => item.name === 'search_tools')
    expect(tool).toBeTruthy()

    const result = await runtime.callTool(
      tool!,
      { query: '修改服务器连接配置 跳板 认证方式', top_k: 5 },
      null,
    )
    expect(result.isError).toBeFalsy()
    const payload = JSON.parse(result.content) as { matches: Array<{ name: string }> }
    const matched = payload.matches.map((item) => item.name)
    expect(matched).toContain('config_plan')
    expect(matched).toContain('config_apply')
  })

  it('search_project_context 汇总记忆/知识/其他会话，并可读取原文', async () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '项目' })
    const session = createSession(db, {
      title: '当前会话',
      workspaceId: workspace.id,
    })
    const run = createRun(db, { sessionId: session.id, question: 'nginx 配置在哪' })
    const memoryRuntime = new OpsMemoryRuntime(new MemoryCore(new BetterSqlite3(':memory:')), {
      tenantId: 't',
      userId: 'u',
      agentId: 'a',
      permissions: { read: true, write: true },
    })
    upsertProjectMemory(memoryRuntime, workspace.id, {
      entity: 'Nginx',
      predicate: '配置路径',
      value: 'nginx 配置：/etc/nginx/nginx.conf 是主配置',
    })
    const document = createDocument(db, {
      title: 'Nginx 手册',
      content: 'Nginx 主配置位于 /etc/nginx/nginx.conf，修改后执行 nginx -t。',
      workspaceId: workspace.id,
    })
    replaceChunks(db, document.id, [
      { index: 0, text: 'Nginx 主配置位于 /etc/nginx/nginx.conf，修改后执行 nginx -t。' },
    ])
    const wiki = createPage(db, {
      workspaceId: workspace.id,
      scopeType: 'server',
      scopeId: 'srv-a',
      category: 'services',
      title: 'srv-a · 服务与端口',
      content: '# 服务与端口\n\nNginx 主配置位于 /etc/nginx/nginx.conf。',
    })
    const other = createSession(db, { title: '旧会话', workspaceId: workspace.id })
    appendSessionEvent(db, {
      sessionId: other.id,
      runId: 'old-run',
      kind: 'message',
      role: 'assistant',
      content: '上次排查过 nginx 配置，路径是 /etc/nginx/nginx.conf。',
    })

    const runtime = buildRunRuntime({ db, model, permissionMode: 'auto', memory: memoryRuntime })
    expect(runtime.tools.some((item) => item.name === 'search_knowledge')).toBe(false)
    expect(runtime.tools.some((item) => item.name === 'search_wiki')).toBe(false)
    const search = runtime.tools.find((item) => item.name === 'search_project_context')
    expect(search).toBeTruthy()
    const result = await runtime.callTool(search!, { query: 'nginx 配置' }, run.id)
    expect(result.isError).toBeFalsy()
    const payload = JSON.parse(result.content) as {
      results: Array<{ type: string; id: string | number }>
    }
    const types = new Set(payload.results.map((item) => item.type))
    expect(types.has('memory')).toBe(true)
    expect(types.has('knowledge')).toBe(true)
    expect(types.has('history')).toBe(true)
    expect(types.has('wiki')).toBe(true)

    const memory = payload.results.find((item) => item.type === 'memory')
    const read = runtime.tools.find((item) => item.name === 'read_context_source')
    expect(read).toBeTruthy()
    const memoryContent = await runtime.callTool(
      read!,
      { source_type: 'memory', source_id: String(memory?.id) },
      run.id,
    )
    expect(memoryContent.content).toContain('/etc/nginx/nginx.conf')

    const knowledge = payload.results.find((item) => item.type === 'knowledge')
    const chunk = await runtime.callTool(
      read!,
      { source_type: 'knowledge', source_id: String(knowledge?.id) },
      run.id,
    )
    expect(chunk.content).toContain('nginx -t')

    const history = payload.results.find((item) => item.type === 'history')
    const event = await runtime.callTool(
      read!,
      { source_type: 'history', source_id: String(history?.id) },
      run.id,
    )
    expect(event.content).toContain('上次排查过 nginx 配置')

    const wikiHit = payload.results.find((item) => item.type === 'wiki')
    const wikiContent = await runtime.callTool(
      read!,
      { source_type: 'wiki', source_id: String(wikiHit?.id) },
      run.id,
    )
    expect(wikiContent.content).toContain('/etc/nginx/nginx.conf')
    expect(wiki.id).toBeTruthy()

    const otherWorkspace = createWorkspace(db, { name: '另一个项目' })
    const otherSession = createSession(db, {
      title: '另一个会话',
      workspaceId: otherWorkspace.id,
    })
    const otherRun = createRun(db, { sessionId: otherSession.id, question: 'q' })
    const denied = await runtime.callTool(
      read!,
      { source_type: 'memory', source_id: String(memory?.id) },
      otherRun.id,
    )
    expect(denied.isError).toBe(true)
    expect(denied.content).toContain('项目记忆不存在')
  })

  it('统一检索知识、wiki_read/wiki_note_add 与批量变更草稿', async () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '项目' })
    const session = createSession(db, { title: '当前会话', workspaceId: workspace.id })
    const run = createRun(db, { sessionId: session.id, question: 'q' })
    createDocument(db, {
      title: '磁盘手册',
      content: 'df -h 查看磁盘使用率，du -sh 定位大目录。',
      workspaceId: workspace.id,
    })
    const page = createPage(db, {
      workspaceId: workspace.id,
      scopeType: 'server',
      scopeId: 'srv-a',
      category: 'deploy',
      title: 'srv-a 部署',
      content: '# 部署\n应用目录 /opt/app，启动方式 systemd。',
    })
    const runtime = buildRunRuntime({ db, model, permissionMode: 'auto' })

    const search = runtime.tools.find((item) => item.name === 'search_project_context')
    const knowledgeResult = await runtime.callTool(
      search!,
      { query: '磁盘 使用率', types: ['knowledge'] },
      run.id,
    )
    expect(knowledgeResult.isError).toBeFalsy()
    expect(knowledgeResult.content).toContain('磁盘手册')

    const wikiRead = runtime.tools.find((item) => item.name === 'wiki_read')
    const byServer = await runtime.callTool(
      wikiRead!,
      { server_id: 'srv-a', category: 'deploy' },
      run.id,
    )
    expect(byServer.isError).toBeFalsy()
    expect(byServer.content).toContain('/opt/app')
    const byId = await runtime.callTool(wikiRead!, { page_id: page.id }, run.id)
    expect(byId.content).toContain('systemd')

    const note = runtime.tools.find((item) => item.name === 'wiki_note_add')
    const noteResult = await runtime.callTool(
      note!,
      { page_id: page.id, content_md: '升级前先备份 /opt/app' },
      run.id,
    )
    expect(noteResult.isError).toBeFalsy()
    expect(listNotes(db, page.id)[0]?.contentMd).toContain('升级前先备份')

    const propose = runtime.tools.find((item) => item.name === 'propose_batch_change')
    const proposed = await runtime.callTool(
      propose!,
      {
        title: '批量重启',
        tool_name: 'restart_service',
        servers: ['srv-a', 'srv-b', 'srv-a'],
        arguments: { service: 'nginx' },
        verify_tool_name: 'check_service_status',
        rollback_tool_name: 'restart_service',
        rollback_arguments: { service: 'nginx' },
      },
      run.id,
    )
    expect(proposed.isError).toBeFalsy()
    const payload = JSON.parse(proposed.content) as { change_id: string; step_count: number }
    expect(payload.step_count).toBe(6)
    const change = listChanges(db, { workspaceId: workspace.id })[0]
    expect(change?.id).toBe(payload.change_id)
    expect(listChangeSteps(db, change?.id as string)).toHaveLength(6)
    expect(listChangeSteps(db, change?.id as string)[0]?.arguments).toMatchObject({
      host: 'srv-a',
      service: 'nginx',
    })
  })

  it('upload_to_server 带上工作区与运行上下文委派远端执行器', async () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '项目' })
    const session = createSession(db, { title: '上传会话', workspaceId: workspace.id })
    const run = createRun(db, { sessionId: session.id, question: '上传配置' })
    const dir = dirs[dirs.length - 1] as string
    const local = join(dir, 'nginx.conf')
    writeFileSync(local, 'server { listen 80; }\n')
    const calls: Array<{ name: string; args: Record<string, unknown> }> = []
    const remoteTools = {
      tools: [],
      call: async (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args })
        return { content: JSON.stringify({ remote_path: args.remote_path }), isError: false }
      },
    }
    const runtime = buildRunRuntime({ db, model, remoteTools, permissionMode: 'auto' })
    const tool = runtime.tools.find((item) => item.name === 'upload_to_server')
    expect(tool).toBeTruthy()

    const result = await runtime.callTool(
      tool!,
      { host: 'srv-a', local_path: local, remote_path: '/opt/nginx.conf' },
      run.id,
    )
    expect(result.isError).toBeFalsy()
    expect(calls).toEqual([
      {
        name: 'upload_to_server',
        args: {
          host: 'srv-a',
          local_path: local,
          remote_path: '/opt/nginx.conf',
          workspace_id: workspace.id,
        },
      },
    ])
  })

  it('wiki_refresh 从最新事实刷新项目手册', async () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '项目' })
    const session = createSession(db, { title: '刷新会话', workspaceId: workspace.id })
    const run = createRun(db, { sessionId: session.id, question: '刷新 wiki' })
    db.insert(projectResources)
      .values({
        id: 'pr-wiki',
        workspaceId: workspace.id,
        resourceType: 'server',
        resourceId: 'srv-a',
        enabled: true,
      })
      .run()
    const runtime = buildRunRuntime({ db, model, permissionMode: 'auto' })
    const tool = runtime.tools.find((item) => item.name === 'wiki_refresh')
    expect(tool).toBeTruthy()
    const result = await runtime.callTool(tool!, {}, run.id)
    expect(result.isError).toBeFalsy()
    const payload = JSON.parse(result.content) as { status: string; job_id: string }
    expect(payload.status).toBe('succeeded')
    expect(payload.job_id).toBeTruthy()
  })
})
