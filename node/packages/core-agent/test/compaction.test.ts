import { describe, expect, it } from 'vitest'

import type { OpsDatabase } from '@ops-agent/core-db'

import {
  compactContext,
  estimateMessageTokens,
  estimateToolSchemaTokens,
  type SourcedMessage,
} from '../src/compaction'
import type { ChatMessage } from '../src/types'

const model = {
  chat: async () => {
    throw new Error('没有来源的历史不应调用摘要模型')
  },
}

const items = (messages: ChatMessage[]): SourcedMessage[] =>
  messages.map((message) => ({ message, source: null }))

describe('context compaction', () => {
  it('超出预算时折叠较早轮次的工具结果', async () => {
    const outcome = await compactContext({
      db: {} as OpsDatabase,
      sessionId: 's-1',
      runId: 'r-1',
      model,
      items: items([
        { role: 'user', content: '第一轮' },
        { role: 'tool', name: 'run_command', content: 'a'.repeat(4000) },
        { role: 'user', content: '第二轮' },
        { role: 'assistant', content: '收到' },
        { role: 'user', content: '当前问题' },
      ]),
      contextBudgetTokens: 1200,
      maxOutputTokens: 300,
    })

    expect(outcome.changed).toBe(true)
    expect(outcome.compacted).toBe(false)
    const tool = outcome.items.find((item) => item.message.role === 'tool')?.message
    expect(tool?.content).toContain('[较早工具结果已折叠]')
    expect(tool?.content?.length).toBeLessThan(1300)
    expect(outcome.items.at(-1)?.message.content).toBe('当前问题')
  })

  it('只有最近一轮超预算时截断工具结果而不丢当前问题', async () => {
    const outcome = await compactContext({
      db: {} as OpsDatabase,
      sessionId: 's-1',
      runId: 'r-1',
      model,
      items: items([
        { role: 'user', content: '当前问题' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', name: 'run_command', arguments: {} }],
        },
        { role: 'tool', name: 'run_command', content: 'b'.repeat(4000) },
      ]),
      contextBudgetTokens: 1200,
      maxOutputTokens: 300,
    })

    expect(outcome.changed).toBe(true)
    const tool = outcome.items.find((item) => item.message.role === 'tool')?.message
    expect(tool?.content).toContain('…（已截断）…')
    expect(tool?.content?.length).toBeLessThanOrEqual(760)
    expect(outcome.items[0]?.message.content).toBe('当前问题')
  })

  it('估算工具 schema 与消息 token', () => {
    expect(estimateMessageTokens({ role: 'user', content: 'abcd' })).toBe(1)
    expect(
      estimateMessageTokens({
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', name: 'run_command', arguments: { command: 'df -h' } }],
      }),
    ).toBeGreaterThan(0)
    expect(
      estimateToolSchemaTokens([
        { name: 'run_command', description: '执行命令', parameters: { type: 'object' } },
      ]),
    ).toBeGreaterThan(0)
    expect(estimateToolSchemaTokens([])).toBe(0)
  })
})
