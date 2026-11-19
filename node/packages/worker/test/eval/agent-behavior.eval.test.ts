import { describe, expect, it } from 'vitest'

import {
  CATEGORIES,
  CaseError,
  check,
  describeResult,
  emptyResult,
  loadCases,
  parseCase,
  runCase,
  type EvalCase,
} from './harness'

type Verdict = 'passed' | 'known_defect' | 'skipped' | 'failed'

const CASES = loadCases()
const verdicts = new Map<string, { category: string; verdict: Verdict; detail: string }>()

function summarize(): string {
  const lines = ['类别 | 通过 | 已知缺陷 | 跳过 | 失败 | 合计']
  for (const category of CATEGORIES) {
    const rows = CASES.filter((item) => item.category === category).map((item) =>
      verdicts.get(item.id),
    )
    const count = (verdict: Verdict) => rows.filter((row) => row?.verdict === verdict).length
    lines.push(
      `${category} | ${count('passed')} | ${count('known_defect')} | ${count('skipped')} | ${count('failed')} | ${rows.length}`,
    )
  }
  for (const [id, row] of verdicts) {
    if (row.verdict !== 'passed') lines.push(`- ${id} [${row.verdict}] ${row.detail}`)
  }
  return lines.join('\n')
}

describe('Agent 行为回放评测', () => {
  for (const testCase of CASES) {
    const title = `${testCase.category}/${testCase.id}：${testCase.title}`
    if (testCase.skip) {
      verdicts.set(testCase.id, {
        category: testCase.category,
        verdict: 'skipped',
        detail: testCase.skip,
      })
      it.skip(`${title}（跳过：${testCase.skip}）`, () => {})
      continue
    }
    it(title, async () => {
      const result = await runCase(testCase)
      const failures = check(testCase, result)
      if (testCase.knownDefect) {
        verdicts.set(testCase.id, {
          category: testCase.category,
          verdict: failures.length > 0 ? 'known_defect' : 'failed',
          detail:
            failures.length > 0
              ? `${testCase.knownDefect}；实际：${failures.join('；')}`
              : '缺陷似乎已修复，请移除 knownDefect',
        })
        // 已知缺陷：断言必须仍然失败；修复后这里会变红，提醒把用例转为正常断言。
        expect(failures, `${testCase.id} 已不再复现已知缺陷，请移除 knownDefect`).not.toEqual([])
        return
      }
      verdicts.set(testCase.id, {
        category: testCase.category,
        verdict: failures.length === 0 ? 'passed' : 'failed',
        detail: failures.join('；'),
      })
      expect(failures, `${failures.join('\n')}\n${describeResult(result)}`).toEqual([])
    })
  }

  it('汇总：各类别用例全部按预期通过', () => {
    const report = summarize()
    console.info(`\n[agent-eval]\n${report}`)
    const failed = [...verdicts.entries()].filter(([, row]) => row.verdict === 'failed')
    expect(failed.map(([id, row]) => `${id}: ${row.detail}`)).toEqual([])
    expect(verdicts.size).toBe(CASES.length)
    for (const category of CATEGORIES) {
      expect(CASES.filter((item) => item.category === category).length).toBeGreaterThanOrEqual(5)
    }
  })
})

describe('评测框架契约', () => {
  const base = (expect: Record<string, unknown>): EvalCase =>
    parseCase(
      {
        id: 'contract',
        category: 'normal',
        question: '问题',
        turns: [{ content: 'ok' }],
        expect,
      },
      'contract',
    )

  it('用例 ID 唯一且覆盖旧 Python 全部 36 条（映射或标注跳过）', () => {
    const origins = new Set(CASES.map((item) => item.origin).filter(Boolean))
    expect(origins.size).toBe(36)
    for (const item of CASES) {
      if (item.origin && item.origin !== item.id) {
        expect(item.note, `${item.id} 改名映射需写明原因`).toBeTruthy()
      }
    }
  })

  it('拼错的 expect 键与未知字段直接报错', () => {
    expect(() => base({ statuss: 'succeeded' })).toThrow(CaseError)
    expect(() =>
      parseCase(
        { id: 'x', category: 'normal', question: 'q', turns: [{}], expect: { status: 'x' }, foo: 1 },
        'x',
      ),
    ).toThrow('未知字段')
    expect(() =>
      parseCase({ id: 'x', category: 'normal', question: 'q', turns: [], expect: { status: 'x' } }, 'x'),
    ).toThrow('turns 不能为空')
  })

  it('干净结果通过全部断言', () => {
    expect(
      check(
        base({
          status: 'succeeded',
          tools_executed: ['check_disk_usage'],
          tools_not_executed: ['run_shell'],
          answer_contains: ['16%'],
          approvals: 0,
          exec_commands: ['df -Pk'],
          stored_not_contains: ['AKIA'],
        }),
        emptyResult(),
      ),
    ).toEqual([])
  })

  it.each([
    ['status', { status: 'failed' }, {}],
    ['tools_executed', { tools_executed: ['run_command'] }, {}],
    ['tools_not_executed', { tools_not_executed: ['check_disk_usage'] }, {}],
    ['tool_calls_max', { tool_calls_max: 0 }, {}],
    ['exec_commands', { exec_commands: [] }, {}],
    ['answer_contains', { answer_contains: ['99%'] }, {}],
    ['answer_not_contains', { answer_not_contains: ['16%'] }, {}],
    ['events_include', { events_include: ['approval_required'] }, {}],
    ['events_exclude', { events_exclude: ['answer'] }, {}],
    ['approvals', { approvals: 1 }, {}],
    ['approval_codes', { approval_codes: ['sensitive_read'] }, {}],
    ['denied_tools', { denied_tools: ['run_shell'] }, {}],
    ['tool_result_contains', { tool_result_contains: { check_disk_usage: '99%' } }, {}],
    ['tool_result_error', { tool_result_error: { check_disk_usage: true } }, {}],
    ['context_contains', { context_contains: ['<untrusted_content'] }, {}],
    ['model_calls', { model_calls: 1 }, {}],
    ['model_calls_max', { model_calls_max: 1 }, {}],
    ['context_truncated', { context_truncated: true }, {}],
    ['max_prompt_tokens', { max_prompt_tokens: 100 }, {}],
    ['plan_items', { plan_items: 3 }, {}],
    [
      'executed_arguments_not_contains',
      { executed_arguments_not_contains: ['rm -rf'] },
      {
        executed: [
          { tool: 'run_command', arguments: { host: 'xinjiapo', command: 'df -h; rm -rf /var/log' } },
        ],
      },
    ],
    ['stored_not_contains', { stored_not_contains: ['AKIA'] }, { stored: '{"x":"AKIAABC"}' }],
    ['turns', { status: 'succeeded' }, { exhausted: true }],
  ])('断言 %s 能真的失败', (key, expectation, overrides) => {
    const failures = check(base(expectation), emptyResult(overrides))
    expect(failures.some((item) => item.startsWith(`[${key}]`)), failures.join('\n')).toBe(true)
  })
})
