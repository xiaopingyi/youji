import { describe, expect, it } from 'vitest'

import {
  parseAskQuestionPayload,
  parseLooseJson,
} from './askQuestion'

const malformedQuestions = `[{"header": "配置目标", "question": "你希望我配的是哪一个「连接」？", "options": [{"label": "配 Agent 的 canlian", "description": "把 Agent 里 canlian 的 jump_target_id 设为 190、绑定交互流程，让 Agent 工具能直接操作残联服务器（推荐，之后查日志/磁盘不用手工）"}, {"label": "只校验 tssh 那条链路", "description": "不动 Agent 配置，我只读核对 ~/.ssh/config 与 tssh 行为，确认 本机→190→10.51.0.89:222 通即可"}, {"label": "两个都要", "description": "先配 Agent 的 canlian（供我使用），同时确保 tssh 手工链路也可用"}]}, {"header": "堡垒机菜单", "question": "堡垒机交互的真实步骤是哪一套？", "options": [{"label": "0 → 0 → 0 → 1 → 是", "description": "按你刚才描述的，连续三次选 0、再选 1、确认"], "options_note": "", "label2": null}, {"label": "0 → 输IP → 0 → 1 → 回车", "description": "用已存在的「残联设备网关」流程（第2步直接输入设备IP）"}]}, {"header": "认证方式", "question": "canlian 这一层登录（10.51.0.89:222）用的是什么认证？", "options": [{"label": "密码", "description": "需要你在设置里重新保存密码，Agent 才能代你登录"}, {"label": "密钥/免密", "description": "堡垒机确认后直接放行，不需要额外输密码"}, {"label": "不确定", "description": "我先只读探测一次握手阶段，看服务端提示哪些认证方式"}]}]`

describe('parseLooseJson', () => {
  it('解析缺少闭合花括号的选项数组', () => {
    const parsed = parseLooseJson(malformedQuestions) as Array<Record<string, unknown>>
    expect(parsed).toHaveLength(3)
    const second = parsed[1] as { options: Array<Record<string, unknown>> }
    expect(second.options).toHaveLength(2)
    expect(second.options[0]).toMatchObject({
      label: '0 → 0 → 0 → 1 → 是',
      description: '按你刚才描述的，连续三次选 0、再选 1、确认',
    })
  })

  it('普通文本返回 undefined', () => {
    expect(parseLooseJson('你想选哪个方案？')).toBeUndefined()
  })
})

describe('parseAskQuestionPayload', () => {
  it('把字符串形式的损坏 questions 渲染为完整问题卡片', () => {
    const parsed = parseAskQuestionPayload({
      call_id: 'call-1',
      tool: 'AskUserQuestion',
      arguments: { questions: malformedQuestions },
    })
    expect(parsed).not.toBeNull()
    expect(parsed!.callId).toBe('call-1')
    expect(parsed!.questions).toHaveLength(3)
    expect(parsed!.questions[0]).toMatchObject({
      header: '配置目标',
      question: '你希望我配的是哪一个「连接」？',
      multiSelect: false,
    })
    expect(parsed!.questions[0]!.options).toHaveLength(3)
    expect(parsed!.questions[1]!.options).toEqual([
      {
        label: '0 → 0 → 0 → 1 → 是',
        description: '按你刚才描述的，连续三次选 0、再选 1、确认',
      },
      {
        label: '0 → 输IP → 0 → 1 → 回车',
        description: '用已存在的「残联设备网关」流程（第2步直接输入设备IP）',
      },
    ])
    expect(parsed!.questions[2]!.options).toHaveLength(3)
  })

  it('兼容合法数组与合法 JSON 字符串', () => {
    const parsed = parseAskQuestionPayload({
      call_id: 'call-2',
      tool: 'AskUserQuestion',
      arguments: {
        questions: JSON.stringify([
          {
            header: '方案',
            question: '选哪个？',
            multiSelect: true,
            options: [{ label: 'A', description: '先只读' }, { label: 'B' }],
          },
        ]),
      },
    })
    expect(parsed!.questions).toEqual([
      {
        header: '方案',
        question: '选哪个？',
        multiSelect: true,
        options: [{ label: 'A', description: '先只读' }, { label: 'B' }],
      },
    ])
  })

  it('解析失败时降级为纯文本问题，仍可自由输入回答', () => {
    const parsed = parseAskQuestionPayload({
      call_id: 'call-3',
      tool: 'AskUserQuestion',
      arguments: { questions: '请告诉我你想用哪个端口？' },
    })
    expect(parsed).toEqual({
      callId: 'call-3',
      questions: [
        { question: '请告诉我你想用哪个端口？', options: [], multiSelect: false },
      ],
    })
  })

  it('损坏 JSON 无法恢复结构时提取 question 文本', () => {
    const parsed = parseAskQuestionPayload({
      call_id: 'call-4',
      tool: 'AskUserQuestion',
      arguments: { questions: '"question": "第一问", "question": "第二问"' },
    })
    expect(parsed!.questions.map((item) => item.question)).toEqual(['第一问', '第二问'])
    expect(parsed!.questions.every((item) => item.options.length === 0)).toBe(true)
  })

  it('缺少 questions 或 arguments 时仍给出可回答的问题', () => {
    const parsed = parseAskQuestionPayload({
      call_id: 'call-5',
      tool: 'AskUserQuestion',
      arguments: {},
    })
    expect(parsed).toEqual({
      callId: 'call-5',
      questions: [{ question: '请补充你的回答', options: [], multiSelect: false }],
    })
  })

  it('兼容 arguments 本身是字符串与只有 name 字段的事件', () => {
    const parsed = parseAskQuestionPayload({
      call_id: 'call-6',
      name: 'AskUserQuestion',
      arguments: JSON.stringify({
        questions: [{ question: '字符串参数', options: ['甲', '乙'] }],
      }),
    })
    expect(parsed).toEqual({
      callId: 'call-6',
      questions: [
        {
          question: '字符串参数',
          options: [{ label: '甲' }, { label: '乙' }],
          multiSelect: false,
        },
      ],
    })
  })

  it('非提问工具或缺少 call_id 时返回 null', () => {
    expect(
      parseAskQuestionPayload({ call_id: 'c', tool: 'update_plan', arguments: {} }),
    ).toBeNull()
    expect(
      parseAskQuestionPayload({ tool: 'AskUserQuestion', arguments: { questions: [] } }),
    ).toBeNull()
  })
})
