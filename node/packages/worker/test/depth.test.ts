import { describe, expect, it } from 'vitest'

import { depthHintForRun, runDepth } from '../src/depth'

describe('run depth', () => {
  it('classifies diagnosis questions as deep and inspections as fast', () => {
    expect(runDepth('帮我排查一下 ssh 连不上')).toBe('deep')
    expect(runDepth('为什么服务起不来')).toBe('deep')
    expect(runDepth('做一次安全基线检查')).toBe('deep')
    expect(runDepth('对比两台主机的监听端口并指出差异和风险')).toBe('deep')
    expect(runDepth('列出磁盘和内存')).toBe('fast')
    expect(runDepth('检查今天的证书')).toBe('fast')
  })

  it('preserves the task strategy hints', () => {
    expect(depthHintForRun('列出磁盘和内存')).toContain('查询/巡检类任务（fast）')
    expect(depthHintForRun('为什么服务起不来')).toContain('排查类任务（deep）')
    expect(depthHintForRun('为什么服务起不来')).toContain('update_plan')
  })
})