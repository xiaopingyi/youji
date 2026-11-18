import { describe, expect, it } from 'vitest'

import { createMcpClient } from '../src/mcp'

function harness(timeoutMs = 1000) {
  let handler: ((message: unknown) => void) | null = null
  const sent: Array<Record<string, any>> = []
  let closed = false
  const transport = {
    send(message: unknown) {
      sent.push(message as Record<string, any>)
    },
    onMessage(next: (message: unknown) => void) {
      handler = next
    },
    close() {
      closed = true
    },
  }
  const client = createMcpClient({ serverName: 'fake', transport, timeoutMs })
  const emit = (message: unknown) => handler?.(message)
  return { client, sent, emit, isClosed: () => closed }
}

describe('MCP client', () => {
  it('initializes and sends the initialized notification', async () => {
    const { client, sent, emit } = harness()
    const pending = client.initialize()
    expect(sent[0]).toMatchObject({
      jsonrpc: '2.0',
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    })
    emit({ jsonrpc: '2.0', id: sent[0]!.id, result: { protocolVersion: '2024-11-05' } })
    await pending
    expect(sent[1]).toMatchObject({ jsonrpc: '2.0', method: 'notifications/initialized' })
  })

  it('lists tools with qualified names and readOnly hints', async () => {
    const { client, sent, emit } = harness()
    const pending = client.listTools()
    emit({
      jsonrpc: '2.0',
      id: sent[0]!.id,
      result: {
        tools: [
          {
            name: 'read_log',
            description: '读取日志',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
          { name: 'write_note' },
        ],
      },
    })
    const tools = await pending
    expect(tools[0]).toMatchObject({
      name: 'mcp__fake__read_log',
      originalName: 'read_log',
      serverName: 'fake',
      readOnlyHint: true,
    })
    expect(tools[1]?.readOnlyHint).toBe(false)
  })

  it('calls a tool and joins content blocks', async () => {
    const { client, sent, emit } = harness()
    const pending = client.callTool('mcp__fake__echo', { text: 'hi' })
    expect(sent[0]).toMatchObject({
      method: 'tools/call',
      params: { name: 'echo', arguments: { text: 'hi' } },
    })
    emit({
      jsonrpc: '2.0',
      id: sent[0]!.id,
      result: {
        content: [
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' },
        ],
      },
    })
    expect(await pending).toEqual({ content: 'a\nb', isError: false })
  })

  it('accepts an unqualified tool name', async () => {
    const { client, sent, emit } = harness()
    const pending = client.callTool('echo', { text: 'hi' })
    expect(sent[0]?.params).toMatchObject({ name: 'echo' })
    emit({ jsonrpc: '2.0', id: sent[0]!.id, result: { content: [] } })
    await pending
  })

  it('passes through isError', async () => {
    const { client, sent, emit } = harness()
    const pending = client.callTool('echo', {})
    emit({ jsonrpc: '2.0', id: sent[0]!.id, result: { content: [], isError: true } })
    expect((await pending).isError).toBe(true)
  })

  it('rejects JSON-RPC errors', async () => {
    const { client, sent, emit } = harness()
    const pending = client.listTools()
    emit({ jsonrpc: '2.0', id: sent[0]!.id, error: { code: -32601, message: 'not found' } })
    await expect(pending).rejects.toThrow('not found')
  })

  it('times out an unanswered request', async () => {
    const { client } = harness(10)
    await expect(client.listTools()).rejects.toThrow('超时')
  })

  it('rejects pending requests on close', async () => {
    const { client, isClosed } = harness()
    const pending = client.listTools()
    client.close()
    await expect(pending).rejects.toThrow('已关闭')
    expect(isClosed()).toBe(true)
  })

  it('ignores unknown ids', async () => {
    const { client, sent, emit } = harness()
    const pending = client.listTools()
    emit({ jsonrpc: '2.0', id: 999, result: { tools: [] } })
    emit({ jsonrpc: '2.0', id: sent[0]!.id, result: { tools: [] } })
    await expect(pending).resolves.toEqual([])
  })

  it('ignores notifications', async () => {
    const { client, sent, emit } = harness()
    const pending = client.listTools()
    emit({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })
    emit({ jsonrpc: '2.0', id: sent[0]!.id, result: { tools: [] } })
    await expect(pending).resolves.toEqual([])
  })

  it('rejects when the transport throws on send', async () => {
    let handler: ((message: unknown) => void) | null = null
    const client = createMcpClient({
      serverName: 'fake',
      transport: {
        send() {
          throw new Error('pipe closed')
        },
        onMessage(next) {
          handler = next
        },
        close() {},
      },
    })
    await expect(client.listTools()).rejects.toThrow('pipe closed')
    void handler
  })

  it('close is idempotent', () => {
    const { client } = harness()
    client.close()
    expect(() => client.close()).not.toThrow()
  })
})
