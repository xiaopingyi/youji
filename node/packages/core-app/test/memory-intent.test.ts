import { describe, expect, it } from 'vitest'

import { planMemoryIntent } from '../src/services/memory-intent'

const candidates = [
  {
    id: 'm-1',
    environment: 'xinjiapo',
    entity: 'docker',
    predicate: '数据目录',
    content: '/opt/docker',
    status: 'active',
  },
  {
    id: 'm-2',
    environment: 'nas',
    entity: 'glados',
    predicate: '版本',
    content: 'v3.2.5',
    status: 'active',
  },
]

function stub(content: string) {
  return {
    chat: async () => ({ content, model: 'stub', usage: {} }),
  } as any
}

describe('memory intent planning', () => {
  it('parses add plans and keeps scope/environment', async () => {
    const plan = await planMemoryIntent(
      {} as any,
      {
        decrypt: (value) => value,
        model: stub(
          JSON.stringify({
            action: 'add',
            scope: 'project',
            environment: 'xinjiapo',
            entity: 'docker',
            predicate: '数据目录',
            content: 'Docker 数据目录在 /opt/docker',
            target_ids: [],
            reason: '用户给出明确主机和路径',
          }),
        ),
      },
      { scopeId: 'ws-1', scopeLabel: '测试工作区', text: '记住 xinjiapo 的 docker 数据目录', aliases: ['xinjiapo'], candidates },
    )
    expect(plan).toMatchObject({
      action: 'add',
      scope: 'project',
      environment: 'xinjiapo',
      entity: 'docker',
      predicate: '数据目录',
    })
  })

  it('filters delete targets to known candidates', async () => {
    const plan = await planMemoryIntent(
      {} as any,
      {
        decrypt: (value) => value,
        model: stub(
          JSON.stringify({
            action: 'delete',
            scope: 'project',
            target_ids: ['m-2', 'unknown'],
            reason: '用户要求忘掉 glados 版本',
          }),
        ),
      },
      { scopeId: 'ws-1', scopeLabel: '测试工作区', text: '忘掉 glados 版本', aliases: [], candidates },
    )
    expect(plan.action).toBe('delete')
    expect(plan.target_ids).toEqual(['m-2'])
  })

  it('rejects when the model output is not JSON', async () => {
    await expect(
      planMemoryIntent(
        {} as any,
        { decrypt: (value) => value, model: stub('不清楚') },
        { scopeId: 'global', scopeLabel: '全局记忆', text: '随便', aliases: [], candidates: [] },
      ),
    ).rejects.toThrow('没有返回可解析')
  })
})
