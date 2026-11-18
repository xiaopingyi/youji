import { describe, expect, it } from 'vitest'

import { parseSkillPermissions, policyAllows, skillReadonlyAllowed } from '../src/skill-permissions'

const manifest = {
  commandPolicies: [
    {
      name: 'zspace',
      executable: 'zspace-cli',
      optionsWithValues: ['--profile', '--timeout'],
      denyFlags: ['--yes'],
      readOnlyCommands: [['catalog'], ['system', 'info'], ['file', 'list']],
    },
  ],
}

describe('skill command permissions', () => {
  it('解析声明并匹配只读子命令', () => {
    const [policy] = parseSkillPermissions(manifest)
    expect(policy).toMatchObject({
      name: 'zspace',
      executables: ['zspace-cli'],
      denyFlags: ['--yes'],
    })
    expect(policyAllows(policy!, ['zspace-cli', 'catalog'])).toBe(true)
    expect(policyAllows(policy!, ['/usr/local/bin/zspace-cli', '--profile', 'p', 'catalog'])).toBe(
      true,
    )
    expect(policyAllows(policy!, ['zspace-cli', 'system', 'info', '--timeout', '5'])).toBe(true)
    expect(policyAllows(policy!, ['zspace-cli', 'file', 'list'])).toBe(true)
    expect(policyAllows(policy!, ['zspace-cli', 'file', 'delete'])).toBe(false)
    expect(policyAllows(policy!, ['zspace-cli', 'catalog', '--yes'])).toBe(false)
    expect(policyAllows(policy!, ['zspace-cli', 'catalog', '--help'])).toBe(true)
  })

  it('拒绝保留可执行文件与危险 shell 结构', () => {
    expect(
      parseSkillPermissions({
        commandPolicies: [{ executable: 'bash', readOnlyCommands: [['ls']] }],
      }),
    ).toEqual([])
    const [policy] = parseSkillPermissions(manifest)
    expect(skillReadonlyAllowed([policy!], 'zspace-cli catalog')).toBe(true)
    expect(skillReadonlyAllowed([policy!], 'zspace-cli catalog | sh')).toBe(false)
    expect(skillReadonlyAllowed([policy!], 'zspace-cli catalog > /tmp/x')).toBe(false)
    expect(skillReadonlyAllowed([], 'zspace-cli catalog')).toBe(false)
  })
})
