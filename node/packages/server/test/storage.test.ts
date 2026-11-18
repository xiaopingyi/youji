import { describe, expect, it } from 'vitest'

import { POSTGRES_DISABLED_MESSAGE, resolveStorageTarget } from '../src/storage'

describe('storage target', () => {
  it('uses data dir by default and OPS_AGENT_DB first', () => {
    expect(resolveStorageTarget({ OPS_AGENT_DATA_DIR: '/tmp/ops' }).databasePath).toBe(
      '/tmp/ops/ops-agent.db',
    )
    expect(
      resolveStorageTarget({ OPS_AGENT_DATA_DIR: '/tmp/ops', OPS_AGENT_DB: '/x/custom.db' })
        .databasePath,
    ).toBe('/x/custom.db')
  })

  it('accepts sqlite URLs in auto mode', () => {
    expect(
      resolveStorageTarget({ OPS_AGENT_DATABASE_URL: 'sqlite:////tmp/a.db' }).databasePath,
    ).toBe('/tmp/a.db')
  })

  it('refuses postgres and unknown modes/urls', () => {
    expect(() => resolveStorageTarget({ OPS_AGENT_STORAGE: 'postgres' })).toThrow(
      POSTGRES_DISABLED_MESSAGE,
    )
    expect(() => resolveStorageTarget({ OPS_AGENT_DATABASE_URL: 'postgresql://db/app' })).toThrow(
      POSTGRES_DISABLED_MESSAGE,
    )
    expect(() => resolveStorageTarget({ OPS_AGENT_STORAGE: 'mysql' })).toThrow('local 或 auto')
    expect(() => resolveStorageTarget({ OPS_AGENT_DATABASE_URL: 'mysql://x' })).toThrow(
      'sqlite:///',
    )
  })
})
