import { describe, expect, it } from 'vitest'

import { childProcessEnv } from '../src/child-env'

describe('childProcessEnv', () => {
  const source = {
    PATH: '/usr/bin',
    HOME: '/home/u',
    LC_ALL: 'zh_CN.UTF-8',
    OPS_AGENT_API_TOKEN: 'secret',
    OPENAI_API_KEY: 'sk-x',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
  }

  it('只保留系统必需变量并合并显式配置', () => {
    expect(childProcessEnv({ FAKE_TOKEN: 'v' }, { source })).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/u',
      LC_ALL: 'zh_CN.UTF-8',
      FAKE_TOKEN: 'v',
    })
  })

  it('SSH Agent 只在显式允许时透传', () => {
    expect(childProcessEnv({}, { source, allowSshAgent: true })).toHaveProperty(
      'SSH_AUTH_SOCK',
      '/tmp/agent.sock',
    )
  })
})
