import { describe, expect, it } from 'vitest'

import { findHostTarget, hostOutsideSelection, selectedHostScopes } from '../src/host-scope'

const targets = [
  { id: 'ff6dd245-2fef-4bc3-b212-4eb92274e743', alias: 'nas', address: '192.168.1.226' },
  { id: '0386b04d-f3c1-410c-a3ff-2a0b8ddb0989', alias: 'kaizhou', address: '100.92.10.201' },
]
const noSshConfig = () => undefined

describe('host selection scope', () => {
  it('打开全部环境时不限制主机', () => {
    expect(selectedHostScopes([])).toEqual([])
    expect(hostOutsideSelection([], targets, 'kaizhou')).toBe(false)
  })

  it('选中 nas 后只允许 nas 的别名、ID 和地址', () => {
    const selected = selectedHostScopes(['nas'])
    expect(hostOutsideSelection(selected, targets, 'nas', { addressForAlias: noSshConfig })).toBe(
      false,
    )
    expect(
      hostOutsideSelection(selected, targets, 'ff6dd245-2fef-4bc3-b212-4eb92274e743', {
        addressForAlias: noSshConfig,
      }),
    ).toBe(false)
    expect(
      hostOutsideSelection(selected, targets, '192.168.1.226', { addressForAlias: noSshConfig }),
    ).toBe(false)
    expect(hostOutsideSelection(selected, targets, 'kaizhou', { addressForAlias: noSshConfig })).toBe(
      true,
    )
    expect(
      hostOutsideSelection(selected, targets, '100.92.10.201', { addressForAlias: noSshConfig }),
    ).toBe(true)
  })

  it('多选与大小写、空值处理', () => {
    const selected = selectedHostScopes([' NAS ', 'kaizhou', 'nas', ''])
    expect(selected).toEqual(['NAS', 'kaizhou'])
    expect(hostOutsideSelection(selected, targets, 'nas', { addressForAlias: noSshConfig })).toBe(
      false,
    )
    expect(
      hostOutsideSelection(selected, targets, 'kaizhou', { addressForAlias: noSshConfig }),
    ).toBe(false)
    expect(hostOutsideSelection(selected, targets, '', { addressForAlias: noSshConfig })).toBe(false)
    expect(hostOutsideSelection(selected, targets, 'hw-253', { addressForAlias: noSshConfig })).toBe(
      true,
    )
  })
})

const sshTargets = [
  { id: 't1', alias: 'xinjiapo', address: '', configAlias: '' },
  { id: 't2', alias: 'tokyo', address: '', configAlias: '' },
]
const sshAddresses: Record<string, string> = {
  xinjiapo: '140.245.55.195',
  tokyo: '140.238.63.251',
}
const resolve = (alias: string) => sshAddresses[alias]

describe('host scope SSH config resolution', () => {
  it('选中别名经 HostName 识别目标 IP', () => {
    expect(
      hostOutsideSelection(['xinjiapo'], sshTargets, '140.245.55.195', {
        addressForAlias: resolve,
      }),
    ).toBe(false)
    expect(
      hostOutsideSelection(['xinjiapo'], sshTargets, '140.238.63.251', { addressForAlias: resolve }),
    ).toBe(true)
  })

  it('按地址反查已配置服务器', () => {
    expect(findHostTarget(sshTargets, '140.245.55.195', { addressForAlias: resolve })?.alias).toBe(
      'xinjiapo',
    )
    expect(findHostTarget(sshTargets, '140.238.63.251', { addressForAlias: resolve })?.alias).toBe(
      'tokyo',
    )
    expect(findHostTarget(sshTargets, '10.0.0.9', { addressForAlias: resolve })).toBeNull()
  })

  it('配置别名优先于会话别名解析', () => {
    const relay = [{ id: 't3', alias: 'relay-a', address: '', configAlias: 'tokyo' }]
    expect(
      hostOutsideSelection(['relay-a'], relay, '140.238.63.251', { addressForAlias: resolve }),
    ).toBe(false)
  })
})