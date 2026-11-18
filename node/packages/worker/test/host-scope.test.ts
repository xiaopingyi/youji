import { describe, expect, it } from 'vitest'

import { hostOutsideSelection, selectedHostScopes } from '../src/host-scope'

const targets = [
  { id: 'ff6dd245-2fef-4bc3-b212-4eb92274e743', alias: 'nas', address: '192.168.1.226' },
  { id: '0386b04d-f3c1-410c-a3ff-2a0b8ddb0989', alias: 'kaizhou', address: '100.92.10.201' },
]

describe('host selection scope', () => {
  it('打开全部环境时不限制主机', () => {
    expect(selectedHostScopes([])).toEqual([])
    expect(hostOutsideSelection([], targets, 'kaizhou')).toBe(false)
  })

  it('选中 nas 后只允许 nas 的别名、ID 和地址', () => {
    const selected = selectedHostScopes(['nas'])
    expect(hostOutsideSelection(selected, targets, 'nas')).toBe(false)
    expect(
      hostOutsideSelection(selected, targets, 'ff6dd245-2fef-4bc3-b212-4eb92274e743'),
    ).toBe(false)
    expect(hostOutsideSelection(selected, targets, '192.168.1.226')).toBe(false)
    expect(hostOutsideSelection(selected, targets, 'kaizhou')).toBe(true)
    expect(hostOutsideSelection(selected, targets, '100.92.10.201')).toBe(true)
  })

  it('多选与大小写、空值处理', () => {
    const selected = selectedHostScopes([' NAS ', 'kaizhou', 'nas', ''])
    expect(selected).toEqual(['NAS', 'kaizhou'])
    expect(hostOutsideSelection(selected, targets, 'nas')).toBe(false)
    expect(hostOutsideSelection(selected, targets, 'kaizhou')).toBe(false)
    expect(hostOutsideSelection(selected, targets, '')).toBe(false)
    expect(hostOutsideSelection(selected, targets, 'hw-253')).toBe(true)
  })
})
