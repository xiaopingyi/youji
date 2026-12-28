import { describe, expect, it } from 'vitest'

import {
  normalizeAskQuestionArguments,
  normalizeAskQuestions,
  parseLooseJson,
} from '../src/ask-question'

const malformedQuestions = `[{"header": "配置目标", "question": "你希望我配的是哪一个「连接」？", "options": [{"label": "配 Agent 的 canlian", "description": "把 Agent 里 canlian 的 jump_target_id 设为 190、绑定交互流程，让 Agent 工具能直接操作残联服务器（推荐，之后查日志/磁盘不用手工）"}, {"label": "只校验 tssh 那条链路", "description": "不动 Agent 配置，我只读核对 ~/.ssh/config 与 tssh 行为，确认 本机→190→10.51.0.89:222 通即可"}, {"label": "两个都要", "description": "先配 Agent 的 canlian（供我使用），同时确保 tssh 手工链路也可用"}]}, {"header": "堡垒机菜单", "question": "堡垒机交互的真实步骤是哪一套？", "options": [{"label": "0 → 0 → 0 → 1 → 是", "description": "按你刚才描述的，连续三次选 0、再选 1、确认"], "options_note": "", "label2": null}, {"label": "0 → 输IP → 0 → 1 → 回车", "description": "用已存在的「残联设备网关」流程（第2步直接输入设备IP）"}]}, {"header": "认证方式", "question": "canlian 这一层登录（10.51.0.89:222）用的是什么认证？", "options": [{"label": "密码", "description": "需要你在设置里重新保存密码，Agent 才能代你登录"}, {"label": "密钥/免密", "description": "堡垒机确认后直接放行，不需要额外输密码"}, {"label": "不确定", "description": "我先只读探测一次握手阶段，看服务端提示哪些认证方式"}]}]`

describe('parseLooseJson', () => {
  it('解析标准 JSON', () => {
    expect(parseLooseJson('{"a": [1, 2]}')).toEqual({ a: [1, 2] })
  })

  it('解析缺少闭合花括号的选项数组', () => {
    const parsed = parseLooseJson(malformedQuestions) as Array<Record<string, unknown>>
    expect(Array.isArray(parsed)).toBe(true)
    expect(parsed).toHaveLength(3)
    const second = parsed[1] as { options: Array<Record<string, unknown>> }
    expect(second.options).toHaveLength(2)
    expect(second.options[0]).toMatchObject({
      label: '0 → 0 → 0 → 1 → 是',
      description: '按你刚才描述的，连续三次选 0、再选 1、确认',
    })
  })

  it('去掉代码块围栏与尾随逗号', () => {
    expect(parseLooseJson('```json\n[{"question": "q",},]\n```')).toEqual([{ question: 'q' }])
  })

  it('普通文本返回 undefined', () => {
    expect(parseLooseJson('你想选哪个方案？')).toBeUndefined()
  })
})

describe('normalizeAskQuestionArguments', () => {
  it('把字符串形式的损坏 questions 规范化为完整问题数组', () => {
    const normalized = normalizeAskQuestionArguments({ questions: malformedQuestions })
    const questions = normalized.questions as Array<{
      header?: string
      question: string
      options: Array<{ label: string; description?: string }>
      multiSelect: boolean
    }>
    expect(questions).toHaveLength(3)
    expect(questions[0]).toMatchObject({
      header: '配置目标',
      question: '你希望我配的是哪一个「连接」？',
      multiSelect: false,
    })
    expect(questions[0]!.options.map((item) => item.label)).toEqual([
      '配 Agent 的 canlian',
      '只校验 tssh 那条链路',
      '两个都要',
    ])
    expect(questions[1]).toMatchObject({
      header: '堡垒机菜单',
      question: '堡垒机交互的真实步骤是哪一套？',
    })
    expect(questions[1]!.options).toEqual([
      {
        label: '0 → 0 → 0 → 1 → 是',
        description: '按你刚才描述的，连续三次选 0、再选 1、确认',
      },
      {
        label: '0 → 输IP → 0 → 1 → 回车',
        description: '用已存在的「残联设备网关」流程（第2步直接输入设备IP）',
      },
    ])
    expect(questions[2]).toMatchObject({
      header: '认证方式',
      question: 'canlian 这一层登录（10.51.0.89:222）用的是什么认证？',
    })
    expect(questions[2]!.options).toHaveLength(3)
  })

  it('保留合法数组、多选标记与选项描述', () => {
    const normalized = normalizeAskQuestionArguments({
      questions: [
        {
          header: '方案',
          question: '选哪个？',
          multiSelect: true,
          options: [{ label: 'A', description: '先只读' }, { label: 'B' }],
        },
      ],
    })
    expect(normalized.questions).toEqual([
      {
        header: '方案',
        question: '选哪个？',
        multiSelect: true,
        options: [{ label: 'A', description: '先只读' }, { label: 'B' }],
      },
    ])
  })

  it('解析合法 JSON 字符串与单个问题对象', () => {
    const fromString = normalizeAskQuestionArguments({
      questions: JSON.stringify([
        { question: '第一问', options: [{ label: '是' }, { label: '否' }] },
      ]),
    })
    expect(fromString.questions).toEqual([
      {
        question: '第一问',
        multiSelect: false,
        options: [{ label: '是' }, { label: '否' }],
      },
    ])
    const single = normalizeAskQuestionArguments({
      questions: { question: '只有一个问题', options: '["甲", "乙"]' },
    })
    expect(single.questions).toEqual([
      {
        question: '只有一个问题',
        multiSelect: false,
        options: [{ label: '甲' }, { label: '乙' }],
      },
    ])
  })

  it('选项为字符串数组时转为 label', () => {
    const normalized = normalizeAskQuestionArguments({
      questions: [{ question: '选一个', options: ['甲', '乙'] }],
    })
    expect(normalized.questions).toEqual([
      {
        question: '选一个',
        multiSelect: false,
        options: [{ label: '甲' }, { label: '乙' }],
      },
    ])
  })

  it('完全无法解析时降级为纯文本问题，保留自由输入', () => {
    const normalized = normalizeAskQuestionArguments({
      questions: '请告诉我你想用哪个端口？',
    })
    expect(normalized.questions).toEqual([
      { question: '请告诉我你想用哪个端口？', options: [], multiSelect: false },
    ])
  })

  it('损坏 JSON 无法恢复结构时提取 question 文本', () => {
    const questions = normalizeAskQuestions('"question": "第一问", "question": "第二问"')
    expect(questions).toEqual([
      { question: '第一问', options: [], multiSelect: false },
      { question: '第二问', options: [], multiSelect: false },
    ])
  })

  it('缺少 questions 时给出可回答的兜底问题', () => {
    expect(normalizeAskQuestionArguments({}).questions).toEqual([
      { question: '请补充你的回答', options: [], multiSelect: false },
    ])
  })

  it('arguments 本身是 JSON 字符串时也能解析', () => {
    const normalized = normalizeAskQuestionArguments(
      JSON.stringify({ questions: [{ question: '字符串参数', options: [] }] }) as unknown as Record<
        string,
        unknown
      >,
    )
    expect(normalized.questions).toEqual([
      { question: '字符串参数', options: [], multiSelect: false },
    ])
  })
})
