import { describe, expect, it } from 'vitest'
import { estimateToolSchemaTokens, type AgentTool } from '@ops-agent/core-agent'
import { selectVisibleTools } from '../src/tool-selection'

const tools: AgentTool[] = [
  { name: 'search_tools', description: '工具发现', parameters: { type: 'object' } },
  { name: 'update_plan', description: '待办', parameters: { type: 'object' } },
  ...['read_connection_config', 'network_probe', 'cloud_read'].map((name) => ({
    name,
    description: 'SSH OCI 连接诊断，端口与云查询',
    parameters: { type: 'object', properties: { target: { type: 'string' } } },
  })),
  ...Array.from({ length: 50 }, (_, index) => ({
    name: `unrelated_${index}`,
    description: '大范围文件写入配置与删除工具'.repeat(100),
    parameters: { type: 'object' },
  })),
]

describe('task tool visibility', () => {
  it('12k 预算下连接问题只加载控制工具和相关诊断，不带全部 Schema', () => {
    const selected = selectVisibleTools(tools, 'OCI SSH 连不上，1panel 服务仍能访问', 12000)
    expect(selected.map((tool) => tool.name)).toEqual([
      'search_tools',
      'update_plan',
      'read_connection_config',
      'network_probe',
      'cloud_read',
    ])
    expect(estimateToolSchemaTokens(selected)).toBeLessThanOrEqual(3000)
  })
  it('显式发现的工具进入下一轮，保留原始执行定义', () => {
    const selected = selectVisibleTools(tools, '连接问题', 12000, ['unrelated_4'])
    expect(selected.find((tool) => tool.name === 'unrelated_4')).toBe(
      tools.find((tool) => tool.name === 'unrelated_4'),
    )
  })
  it('静态工具网关不暴露运行中发现入口', () => {
    expect(
      selectVisibleTools(tools, 'SSH 连接问题', 12000, [], true).some(
        (tool) => tool.name === 'search_tools',
      ),
    ).toBe(false)
  })
  it('配置相关提问会加载配置查询与计划/执行工具', () => {
    const configTools: AgentTool[] = [
      { name: 'config_list', description: '查询配置对象', parameters: { type: 'object' } },
      { name: 'config_plan', description: '生成配置变更计划', parameters: { type: 'object' } },
      { name: 'config_apply', description: '执行配置计划', parameters: { type: 'object' } },
    ]
    const names = selectVisibleTools([...tools, ...configTools], '修改服务器配置', 12000).map(
      (tool) => tool.name,
    )
    expect(names).toContain('config_list')
    expect(names).toContain('config_plan')
    expect(names).toContain('config_apply')
  })
})
