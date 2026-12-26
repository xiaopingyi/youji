import { describe, expect, it } from 'vitest'

import { buildNextStepSuggestion, extractQuickChoices } from './nextStepSuggestion'

describe('nextStepSuggestion', () => {
  it('能从 A/B/C 方案文本中提取快捷选项并生成默认 Tab 建议', () => {
    const sample = `
所以我需要你确认，这件事直接影响部署方式：

**A. 你清楚 quickproxy 的存在，magpie 是新增需求，两者并存**：那我按原计划部署，端口用 3425。
**B. magpie 是用来替代 quickproxy 的**：那我先不动 quickproxy，部署完 magpie 再决定。
**C. 你忘了 quickproxy 在跑**：建议先看看它现在是不是在提供服务。

\`\`\`yaml
services:
  magpie:
    image: ghcr.io/yetone/magpie:latest
\`\`\`
`
    const suggestion = buildNextStepSuggestion(sample)
    expect(suggestion).not.toBeNull()
    expect(suggestion?.choices.map((item) => item.key)).toEqual(['A', 'B', 'C'])
    expect(suggestion?.choices[0]?.label).toContain('A.')
    expect(suggestion?.fillText).toBe('按方案 A 继续执行')
    expect(suggestion?.placeholder).toBe('按方案 A 继续执行...')
  })

  it('能从 方案 1 / 方案 2 文本中提取选项并忽略代码块内文本', () => {
    const sample = `
\`\`\`text
A. 代码块里的干扰项
B. 代码块里的干扰项
\`\`\`
- **方案 1**：保留现有容器，新开端口部署
- **方案 2**：直接覆盖并重启服务
`
    const choices = extractQuickChoices(sample)
    expect(choices.map((item) => item.key)).toEqual(['1', '2'])
    expect(choices[0]?.fillText).toContain('按方案 1')
  })

  it('无明确选项但处于等待确认阶段时给出确认执行建议', () => {
    const suggestion = buildNextStepSuggestion('我准备写的 compose 大致如下（先给你审，不写入）：\n下一步确认后启动。')
    expect(suggestion?.choices).toEqual([])
    expect(suggestion?.fillText).toBe('确认无误，按上述方案继续执行')
  })

  it('普通已完成回复给出“继续这个任务”默认幽灵提示，空内容返回 null', () => {
    expect(buildNextStepSuggestion('验证：tsc --noEmit 与生产构建均通过。')?.fillText).toBe(
      '继续这个任务',
    )
    expect(buildNextStepSuggestion('')).toBeNull()
    expect(buildNextStepSuggestion(null)).toBeNull()
  })
})
