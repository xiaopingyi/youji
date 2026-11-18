import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import { EVENT_KINDS, RUN_STATUSES, TERMINAL_RUN_STATUSES } from '@ops-agent/contracts'

const contractsDir = resolve(process.cwd(), '..', 'contracts')
const readJson = (name: string) => JSON.parse(readFileSync(resolve(contractsDir, name), 'utf8'))

describe('frozen contracts', () => {
  it('exports every backend route', () => {
    const routes = readJson('routes.unique.json') as Array<{
      method: string
      path: string
      handlers: string[]
    }>
    expect(routes.length).toBe(301)
    expect(new Set(routes.map((route) => route.path)).size).toBe(237)
    expect(routes.every((route) => route.path.startsWith('/api/'))).toBe(true)
    expect(routes.every((route) => route.handlers.length > 0)).toBe(true)
  })

  it('keeps the UI event contract aligned', () => {
    const events = readJson('events.json') as { ui_kinds: string[] }
    expect(events.ui_kinds).toEqual([...EVENT_KINDS])
    expect(EVENT_KINDS).toContain('approval_required')
    expect(EVENT_KINDS).toContain('assistant_delta')
  })

  it('freezes the core tool inventory', () => {
    const tools = readJson('tools.json') as Array<{ name: string }>
    const names = new Set(tools.map((tool) => tool.name))
    for (const required of [
      'run_command',
      'run_shell',
      'run_diagnostic',
      'search_tools',
      'dispatch_subagent',
    ]) {
      expect(names.has(required)).toBe(true)
    }
  })

  it('freezes all 87 tables', () => {
    const ddl = readFileSync(resolve(contractsDir, 'schema.sql'), 'utf8')
    expect(ddl.match(/CREATE TABLE /g)).toHaveLength(87)
  })

  it('keeps run status semantics', () => {
    expect(RUN_STATUSES).toContain('waiting_client_tool')
    expect(TERMINAL_RUN_STATUSES).toEqual(['succeeded', 'failed', 'cancelled'])
  })
})
