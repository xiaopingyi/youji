import { describe, expect, it } from 'vitest'

import corpus from '../fixtures/command-corpus.json'
import { decideCommandPolicy, type CommandEffect } from '../src/command-decision'

interface CorpusItem {
  group: string
  command: string
  expectedRunShellEffect: CommandEffect
  expectedRunShellCode: string
  expectedRunCommandEffect: CommandEffect
  expectedRunCommandCode: string
}

const items = corpus as CorpusItem[]
const rank: Record<CommandEffect, number> = { allow: 0, ask: 1, deny: 2 }

describe('command corpus parity', () => {
  it('固定 76 条样本覆盖全部分组', () => {
    expect(items).toHaveLength(76)
    expect(new Set(items.map((item) => item.group)).size).toBe(10)
  })

  it('run_shell 判定与 Python corpus 完全一致', () => {
    const mismatches = items
      .map((item) => ({
        command: item.command,
        expected: item.expectedRunShellEffect,
        actual: decideCommandPolicy({
          command: item.command,
          tool: 'run_shell',
          host: 'web-1',
        }).effect,
      }))
      .filter((row) => row.expected !== row.actual)
    expect(mismatches).toEqual([])
  })

  it('run_command 不会比 Python 更宽松', () => {
    for (const item of items) {
      const actual = decideCommandPolicy({
        command: item.command,
        tool: 'run_command',
        host: 'web-1',
      }).effect
      expect(rank[actual]).toBeGreaterThanOrEqual(rank[item.expectedRunCommandEffect])
    }
  })
})
