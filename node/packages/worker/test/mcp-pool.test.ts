import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  applySchema,
  createMcpServer,
  deleteMcpServer,
  mcpServers,
  openDatabase,
  readSchemaFile,
  updateMcpServer,
  upsertSecret,
  type DatabaseHandle,
  type McpServerInput,
  type OpsDatabase,
} from '@ops-agent/core-db'
import type {
  McpClient,
  McpClientOptions,
  StdioTransport,
  StdioTransportOptions,
} from '@ops-agent/core-tools'

import {
  closeMcpPool,
  loadMcpTools,
  type McpLoadOptions,
  type McpToolSet,
} from '../src/mcp-runtime'

const mocks = vi.hoisted(() => ({
  createStdioTransport: vi.fn<(options: StdioTransportOptions) => StdioTransport>(),
  createMcpClient: vi.fn<(options: McpClientOptions) => McpClient>(),
}))
vi.mock('@ops-agent/core-tools', () => mocks)

interface TransportState {
  options: StdioTransportOptions
  gone: boolean
  transport: StdioTransport
}
interface FakeClient {
  client: McpClient
  state: TransportState
}
const clients: FakeClient[] = []
const transports = new Map<StdioTransport, TransportState>()
const handles: DatabaseHandle[] = []
const sets: McpToolSet[] = []
const initializers: Array<() => Promise<void>> = []
const listFailures: Error[] = []
const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')

function setup(): OpsDatabase {
  const handle = openDatabase(':memory:')
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

function server(db: OpsDatabase, input: Partial<McpServerInput> = {}) {
  return createMcpServer(db, { name: 'fake', command: 'mock-only', args: ['v1'], ...input })
}

async function load(db: OpsDatabase, options: McpLoadOptions = {}) {
  const set = await loadMcpTools(db, { decrypt: (value) => value, ...options })
  sets.push(set)
  return set
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

beforeEach(() => {
  mocks.createStdioTransport.mockReset().mockImplementation((options) => {
    const state: TransportState = {
      options,
      gone: false,
      transport: {
        send: vi.fn(),
        onMessage: vi.fn(),
        close: vi.fn(() => {
          state.gone = true
        }),
        stderr: () => '',
        exited: () => state.gone,
      },
    }
    transports.set(state.transport, state)
    return state.transport
  })
  mocks.createMcpClient.mockReset().mockImplementation((options) => {
    const state = transports.get(options.transport as StdioTransport)!
    const version = clients.length + 1
    const client: McpClient = {
      initialize: vi.fn(() => initializers.shift()?.() ?? Promise.resolve()),
      listTools: vi.fn(async () => {
        const error = listFailures.shift()
        if (error) throw error
        return ['peek', 'poke'].map((originalName) => ({
          name: `mcp__${options.serverName}__${originalName}`,
          originalName,
          serverName: options.serverName,
          description: originalName,
          inputSchema: { type: 'object' },
          readOnlyHint: originalName === 'peek',
        }))
      }),
      callTool: vi.fn(async () => ({
        content: JSON.stringify({ version, ...state.options }),
        isError: false,
      })),
      close: vi.fn(() => state.transport.close()),
    }
    clients.push({ client, state })
    return client
  })
})

afterEach(() => {
  for (const set of sets.splice(0)) set.close()
  closeMcpPool()
  for (const handle of handles.splice(0)) handle.sqlite.close()
  clients.length = 0
  transports.clear()
  initializers.length = 0
  listFailures.length = 0
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('MCP shared pool (mock transports only)', () => {
  it('两次 load 只初始化和获取工具列表一次，两个 run 的 lease 互不关闭', async () => {
    const db = setup()
    server(db)
    const first = await load(db)
    const second = await load(db)
    expect(mocks.createMcpClient).toHaveBeenCalledTimes(1)
    expect(clients[0]!.client.initialize).toHaveBeenCalledTimes(1)
    expect(clients[0]!.client.listTools).toHaveBeenCalledTimes(1)
    expect(first.tools).not.toBe(second.tools)
    first.tools[0]!.parameters!.type = 'changed'
    expect(second.tools[0]!.parameters!.type).toBe('object')
    first.close()
    first.close()
    expect(clients[0]!.client.close).not.toHaveBeenCalled()
    expect((await first.call('mcp__fake__peek', {})).isError).toBe(true)
    expect((await second.call('mcp__fake__peek', {})).isError).toBe(false)
    second.close()
    const third = await load(db)
    expect(third.tools[0]!.parameters!.type).toBe('object')
    expect(mocks.createMcpClient).toHaveBeenCalledTimes(1)
  })

  it('并发 cold load 共享同一个初始化 promise', async () => {
    const db = setup()
    server(db)
    const gate = deferred()
    initializers.push(() => gate.promise)
    const first = load(db)
    const second = load(db)
    await Promise.resolve()
    expect(mocks.createMcpClient).toHaveBeenCalledTimes(1)
    expect(clients[0]!.client.listTools).not.toHaveBeenCalled()
    gate.resolve()
    const [left, right] = await Promise.all([first, second])
    left.close()
    expect((await right.call('mcp__fake__peek', {})).isError).toBe(false)
    expect(clients[0]!.client.initialize).toHaveBeenCalledTimes(1)
    expect(clients[0]!.client.listTools).toHaveBeenCalledTimes(1)
  })

  it('最后 release 后保留 60 秒；再次 load 重置 idle 计时', async () => {
    vi.useFakeTimers()
    const db = setup()
    server(db)
    const first = await load(db)
    first.close()
    await vi.advanceTimersByTimeAsync(59_999)
    expect(clients[0]!.client.close).not.toHaveBeenCalled()
    const second = await load(db)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(clients[0]!.client.close).not.toHaveBeenCalled()
    second.close()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(clients[0]!.client.close).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    await load(db)
    expect(mocks.createMcpClient).toHaveBeenCalledTimes(2)
  })

  it('idle 和 failure cleanup timer 都 unref，不阻止进程退出', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout')
    const db = setup()
    server(db)
    const first = await load(db)
    first.close()
    const idleTimer = timers.mock.results.at(-1)!.value as ReturnType<typeof setTimeout>
    expect(idleTimer.hasRef()).toBe(false)
    const otherDb = setup()
    server(otherDb)
    initializers.push(() => Promise.reject(new Error('failed')))
    await load(otherDb)
    const failureTimer = timers.mock.results.at(-1)!.value as ReturnType<typeof setTimeout>
    expect(failureTimer.hasRef()).toBe(false)
  })

  it.each([
    ['command', { command: 'mock-v2' }],
    ['args', { args: ['v2'] }],
    ['allowedTools', { allowedTools: ['peek'] }],
    ['approvalMode', { approvalMode: 'always' }],
    ['trustReadonlyAnnotations', { trustReadonlyAnnotations: true }],
    ['timeoutSeconds', { timeoutSeconds: 42 }],
    ['name', { name: 'renamed' }],
  ] satisfies Array<[string, Partial<McpServerInput>]>)(
    '%s 变更使池和审批指纹失效，旧 lease 不切换身份且不能继续执行',
    async (_field, patch) => {
      const db = setup()
      const row = server(db)
      const first = await load(db)
      const digest = first.tools[0]!.config_digest
      updateMcpServer(db, row.id, patch)
      const second = await load(db)
      expect(second.tools[0]!.config_digest).toMatch(/^[0-9a-f]{64}$/)
      expect(second.tools[0]!.config_digest).not.toBe(digest)
      expect(mocks.createMcpClient).toHaveBeenCalledTimes(2)
      expect(clients[0]!.client.close).not.toHaveBeenCalled()
      expect(await first.call('mcp__fake__peek', {})).toMatchObject({
        isError: true,
        executed: false,
      })
      expect(clients[0]!.client.callTool).not.toHaveBeenCalled()
      expect(JSON.parse((await second.call(second.tools[0]!.name, {})).content).version).toBe(2)
      first.close()
      expect(clients[0]!.client.close).toHaveBeenCalledTimes(1)
      expect(clients[1]!.client.close).not.toHaveBeenCalled()
    },
  )

  it('env secret 变更隔离新旧身份，不把明文写进 config_digest', async () => {
    const db = setup()
    const row = server(db)
    upsertSecret(db, `secret://mcp/${row.id}/env`, JSON.stringify({ TOKEN: 'old' }))
    const first = await load(db)
    upsertSecret(db, `secret://mcp/${row.id}/env`, JSON.stringify({ TOKEN: 'new' }))
    const second = await load(db)
    expect(second.tools[0]!.config_digest).not.toBe(first.tools[0]!.config_digest)
    expect(second.tools[0]!.config_digest).toMatch(/^[0-9a-f]{64}$/)
    expect(await first.call('mcp__fake__peek', {})).toMatchObject({
      isError: true,
      executed: false,
    })
    expect(clients[0]!.client.callTool).not.toHaveBeenCalled()
    expect(JSON.parse((await second.call('mcp__fake__peek', {})).content).env).toEqual({
      TOKEN: 'new',
    })
  })

  it('工具调用仅路由本 lease 注册的工具，不绕过 allowedTools', async () => {
    const db = setup()
    server(db, { allowedTools: ['peek'] })
    const set = await load(db)
    expect(set.tools.map((tool) => tool.name)).toEqual(['mcp__fake__peek'])
    expect((await set.call('mcp__fake__poke', {})).isError).toBe(true)
    expect(clients[0]!.client.callTool).not.toHaveBeenCalled()
  })

  it('serverNames 按需启动，未给时仍加载全部', async () => {
    const db = setup()
    server(db, { name: 'one' })
    server(db, { name: 'two' })
    expect((await load(db, { serverNames: [] })).tools).toEqual([])
    expect(mocks.createMcpClient).not.toHaveBeenCalled()
    expect((await load(db, { serverNames: ['two'] })).tools.map((tool) => tool.name)).toEqual([
      'mcp__two__peek',
      'mcp__two__poke',
    ])
    const all = await load(db)
    expect(all.tools).toHaveLength(4)
    expect(mocks.createMcpClient).toHaveBeenCalledTimes(2)
  })

  it.each(['disabled', 'deleted'])(
    '%s 下次 load 立即不出工具，旧活动 lease 释放才关闭',
    async (change) => {
      const db = setup()
      const row = server(db)
      const first = await load(db)
      if (change === 'disabled') updateMcpServer(db, row.id, { enabled: false })
      else deleteMcpServer(db, row.id)
      expect((await load(db, { serverNames: [] })).tools).toEqual([])
      expect((await load(db)).tools).toEqual([])
      expect(mocks.createMcpClient).toHaveBeenCalledTimes(1)
      expect(clients[0]!.client.close).not.toHaveBeenCalled()
      expect(await first.call('mcp__fake__peek', {})).toMatchObject({
        isError: true,
        executed: false,
      })
      expect(clients[0]!.client.callTool).not.toHaveBeenCalled()
      first.close()
      expect(clients[0]!.client.close).toHaveBeenCalledTimes(1)
    },
  )

  it.each(['disabled', 'deleted', 'config'])(
    '最新 %s 状态无需再次 load，旧连接也不能执行',
    async (change) => {
      const db = setup()
      const row = server(db)
      const first = await load(db)
      if (change === 'disabled') updateMcpServer(db, row.id, { enabled: false })
      else if (change === 'deleted') deleteMcpServer(db, row.id)
      else updateMcpServer(db, row.id, { approvalMode: 'always' })
      expect(await first.call('mcp__fake__peek', {})).toMatchObject({
        isError: true,
        executed: false,
      })
      expect(clients[0]!.client.callTool).not.toHaveBeenCalled()
      expect(mocks.createMcpClient).toHaveBeenCalledTimes(1)
      first.close()
      expect(clients[0]!.client.close).toHaveBeenCalledTimes(1)
    },
  )

  it('停用 idle server 无需等待剩余 60 秒', async () => {
    vi.useFakeTimers()
    const db = setup()
    const row = server(db)
    const first = await load(db)
    first.close()
    updateMcpServer(db, row.id, { enabled: false })
    await load(db, { serverNames: [] })
    expect(clients[0]!.client.close).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('同 id 在不同数据库不共享 client、failure 或 shutdown', async () => {
    const db = setup()
    const otherDb = setup()
    const row = server(db)
    server(otherDb)
    otherDb.update(mcpServers).set({ id: row.id }).run()
    const first = await load(db)
    const other = await load(otherDb)
    expect(mocks.createMcpClient).toHaveBeenCalledTimes(2)
    expect(first.tools[0]!.config_digest).toBe(other.tools[0]!.config_digest)
    closeMcpPool(db)
    expect((await first.call('mcp__fake__peek', {})).isError).toBe(true)
    expect((await other.call('mcp__fake__peek', {})).isError).toBe(false)
    initializers.push(() => Promise.reject(new Error('isolated failure')))
    expect((await load(db)).errors?.[0]).toContain('isolated failure')
    expect((await load(otherDb)).errors).toBeUndefined()
    expect(mocks.createMcpClient).toHaveBeenCalledTimes(3)
  })

  it('closeMcpPool 清理全部 client、idle/failure timer 和 exit hook，重复关闭无副作用', async () => {
    vi.useFakeTimers()
    const exitListeners = process.listenerCount('exit')
    const db = setup()
    server(db)
    const first = await load(db)
    first.close()
    const otherDb = setup()
    server(otherDb)
    initializers.push(() => Promise.reject(new Error('failed')))
    await load(otherDb)
    expect(vi.getTimerCount()).toBe(2)
    expect(process.listenerCount('exit')).toBe(exitListeners + 1)
    closeMcpPool()
    closeMcpPool()
    expect(clients[0]!.client.close).toHaveBeenCalledTimes(1)
    expect(clients[1]!.client.close).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    expect(process.listenerCount('exit')).toBe(exitListeners)
    expect((await load(otherDb)).tools).toHaveLength(2)
    expect(mocks.createMcpClient).toHaveBeenCalledTimes(3)
  })

  it('关闭正在初始化的 pool 不会恢复旧连接或污染新池', async () => {
    const db = setup()
    server(db)
    const gate = deferred()
    initializers.push(() => gate.promise)
    const pending = load(db)
    await Promise.resolve()
    closeMcpPool(db)
    gate.resolve()
    expect((await pending).errors?.[0]).toContain('已关闭')
    expect(clients[0]!.client.close).toHaveBeenCalledTimes(1)
    expect(clients[0]!.client.listTools).not.toHaveBeenCalled()
    expect((await load(db)).tools).toHaveLength(2)
    expect(mocks.createMcpClient).toHaveBeenCalledTimes(2)
  })

  it('配置在 cold initialize 期间变化，两个 promise 仍分别使用各自定义', async () => {
    const db = setup()
    const row = server(db)
    const gate = deferred()
    initializers.push(() => gate.promise)
    const pendingOld = load(db)
    updateMcpServer(db, row.id, { args: ['v2'] })
    const current = await load(db)
    gate.resolve()
    const old = await pendingOld
    expect(old.tools[0]!.config_digest).not.toBe(current.tools[0]!.config_digest)
    expect(await old.call('mcp__fake__peek', {})).toMatchObject({ isError: true, executed: false })
    expect(clients[0]!.client.callTool).not.toHaveBeenCalled()
    expect(JSON.parse((await current.call('mcp__fake__peek', {})).content).args).toEqual(['v2'])
    old.close()
    expect(clients[0]!.client.close).toHaveBeenCalledTimes(1)
    expect(clients[1]!.client.close).not.toHaveBeenCalled()
  })

  it('启动失败返回 errors，并发失败去重；60 秒冷却返回 warnings 后再尝试', async () => {
    vi.useFakeTimers()
    const db = setup()
    server(db)
    initializers.push(() => Promise.reject(new Error('initialize refused')))
    const [first, second] = await Promise.all([load(db), load(db)])
    expect(first.errors?.[0]).toContain('initialize refused')
    expect(second.errors?.[0]).toContain('initialize refused')
    expect(clients[0]!.client.close).toHaveBeenCalledTimes(1)
    expect((await load(db)).warnings?.[0]).toContain('冷却')
    await vi.advanceTimersByTimeAsync(59_999)
    expect((await load(db)).tools).toEqual([])
    expect(mocks.createMcpClient).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect((await load(db)).tools).toHaveLength(2)
    expect(mocks.createMcpClient).toHaveBeenCalledTimes(2)
  })

  it('配置更新可立即清除旧配置 failure cooldown', async () => {
    const db = setup()
    const row = server(db)
    initializers.push(() => Promise.reject(new Error('old config failed')))
    await load(db)
    updateMcpServer(db, row.id, { args: ['v2'] })
    const set = await load(db)
    expect(set.errors).toBeUndefined()
    expect(set.warnings).toBeUndefined()
    expect(set.tools).toHaveLength(2)
    expect(mocks.createMcpClient).toHaveBeenCalledTimes(2)
  })

  it.each(['disabled', 'deleted'])('%s 下次 load 清除对应 failure map 和 timer', async (change) => {
    vi.useFakeTimers()
    const db = setup()
    const row = server(db)
    initializers.push(() => Promise.reject(new Error('failed')))
    await load(db)
    expect(vi.getTimerCount()).toBe(1)
    if (change === 'disabled') updateMcpServer(db, row.id, { enabled: false })
    else deleteMcpServer(db, row.id)
    const set = await load(db)
    expect(set.tools).toEqual([])
    expect(set.warnings).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('注册错误可见且不阻断其他服务器，secret 解析错误不回显明文', async () => {
    const db = setup()
    server(db, { name: 'good' })
    server(db, { name: 'missing', command: '' })
    const bad = server(db, { name: 'bad-env' })
    upsertSecret(db, `secret://mcp/${bad.id}/env`, 'private-invalid-json')
    const set = await load(db)
    expect(set.tools).toHaveLength(2)
    expect(set.errors).toHaveLength(2)
    expect(set.errors?.join(' ')).toContain('missing 注册失败')
    expect(set.errors?.join(' ')).toContain('bad-env 注册失败')
    expect(set.errors?.join(' ')).not.toContain('private-invalid-json')
    expect(mocks.createMcpClient).toHaveBeenCalledTimes(1)
  })

  it('client 构造失败也关闭已创建 transport，并报告原因', async () => {
    const db = setup()
    server(db)
    mocks.createMcpClient.mockImplementationOnce(() => {
      throw new Error('client construction failed')
    })
    const set = await load(db)
    expect(set.errors?.[0]).toContain('client construction failed')
    expect([...transports.keys()][0]!.close).toHaveBeenCalledTimes(1)
    expect((await load(db)).warnings?.[0]).toContain('冷却')
  })

  it('tools/list 错误进入冷却；初始化超时保持 10 秒封顶', async () => {
    vi.useFakeTimers()
    const db = setup()
    server(db)
    listFailures.push(new Error('tools/list failed'))
    expect((await load(db)).errors?.[0]).toContain('tools/list failed')
    closeMcpPool(db)
    const gate = deferred()
    initializers.push(() => gate.promise)
    const pending = load(db)
    await vi.advanceTimersByTimeAsync(10_000)
    expect((await pending).errors?.[0]).toContain('初始化 超时')
    gate.resolve()
    expect(clients[1]!.client.close).toHaveBeenCalledTimes(1)
  })

  it('clientgone 明确报错并使下次 load 重建，不盲重试工具调用', async () => {
    const db = setup()
    server(db)
    const first = await load(db)
    vi.mocked(clients[0]!.client.callTool).mockRejectedValueOnce(new Error('MCP 客户端已关闭'))
    expect(await first.call('mcp__fake__peek', {})).toMatchObject({ isError: true })
    expect(clients[0]!.client.callTool).toHaveBeenCalledTimes(1)
    expect((await first.call('mcp__fake__peek', {})).content).toContain('已关闭或进程已退出')
    const second = await load(db)
    expect(mocks.createMcpClient).toHaveBeenCalledTimes(2)
    expect((await second.call('mcp__fake__peek', {})).isError).toBe(false)
  })

  it('已退出的 idle client 在 load 前失效；调用前退出不会发送请求', async () => {
    const db = setup()
    server(db)
    const first = await load(db)
    clients[0]!.state.gone = true
    const second = await load(db)
    expect(mocks.createMcpClient).toHaveBeenCalledTimes(2)
    expect((await first.call('mcp__fake__peek', {})).isError).toBe(true)
    clients[1]!.state.gone = true
    expect((await second.call('mcp__fake__peek', {})).content).toContain('进程已退出')
    expect(clients[1]!.client.callTool).not.toHaveBeenCalled()
  })

  it('普通工具业务错误不会重启客户端', async () => {
    const db = setup()
    server(db)
    const first = await load(db)
    vi.mocked(clients[0]!.client.callTool).mockRejectedValueOnce(new Error('invalid tool input'))
    expect(await first.call('mcp__fake__peek', {})).toEqual({
      content: 'invalid tool input',
      isError: true,
    })
    await load(db)
    expect(mocks.createMcpClient).toHaveBeenCalledTimes(1)
  })
})
