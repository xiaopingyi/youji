import { describe, expect, it } from 'vitest'

import { toolFingerprint } from '../src/tool-fingerprint'
import type { AgentTool } from '../src/types'

describe('toolFingerprint', () => {
  it('相同定义稳定，参数键顺序不影响指纹', () => {
    const a: AgentTool = {
      name: 'custom__weather',
      parameters: { type: 'object', properties: { city: { type: 'string' } } },
    }
    const b: AgentTool = {
      name: 'custom__weather',
      parameters: { properties: { city: { type: 'string' } }, type: 'object' },
    }
    expect(toolFingerprint(a)).toBe(toolFingerprint(b))
  })

  it('实际执行定义（config_digest）变化会改变指纹', () => {
    const base: AgentTool = {
      name: 'custom__weather',
      source: 'custom_http',
      config_digest: 'get:https://api.example.com/weather',
    }
    const changed: AgentTool = { ...base, config_digest: 'post:https://api.example.com/weather' }
    expect(toolFingerprint(changed)).not.toBe(toolFingerprint(base))
  })

  it('描述、参数或权限标记变化都会改变指纹', () => {
    const base: AgentTool = {
      name: 'run_command',
      read_only: false,
      parameters: { type: 'object' },
    }
    expect(toolFingerprint({ ...base, description: '新描述' })).not.toBe(toolFingerprint(base))
    expect(
      toolFingerprint({ ...base, parameters: { type: 'object', required: ['cmd'] } }),
    ).not.toBe(toolFingerprint(base))
    expect(toolFingerprint({ ...base, read_only: true })).not.toBe(toolFingerprint(base))
  })
})
