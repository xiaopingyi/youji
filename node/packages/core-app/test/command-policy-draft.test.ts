import { describe, expect, it } from 'vitest'

import {
  draftCommandPolicyRules,
  previewCommandPolicyRules,
  validateDraftRules,
} from '../src/services/command-policy-draft'

function stub(content: string) {
  return {
    chat: async () => ({ content, model: 'stub', usage: {} }),
  } as any
}

const validDraft = {
  summary: '禁止删除业务目录',
  questions: [],
  rules: [
    {
      name: '禁止删除业务目录',
      reason: '业务目录不允许删除',
      tools: ['run_shell'],
      matcher: {
        executables: ['rm', 'mv'],
        path_prefixes: ['/opt/app', '/data'],
        path_match: 'within_or_ancestor',
      },
    },
    {
      name: '需要审批的规则',
      effect: 'ask',
      reason: '不应出现在草稿里',
      matcher: { executables: ['chmod'] },
    },
  ],
}

function stubResponse(response: Record<string, unknown>) {
  return { chat: async () => ({ model: 'stub', usage: {}, toolCalls: [], ...response }) } as any
}

describe('natural language command policy drafts', () => {
  it('normalizes model output into deny-only safe rules', async () => {
    const draft = await draftCommandPolicyRules(
      {} as any,
      { decrypt: (value) => value, model: stub(JSON.stringify(validDraft)) },
      { text: '禁止删除 /opt/app 和 /data 下的文件', aliases: ['web-1'] },
    )
    expect(draft.model).toBe('stub')
    expect(draft.rules).toHaveLength(1)
    expect(draft.rules[0]?.effect).toBe('deny')
    expect(draft.warnings.join('')).toContain('不是禁止规则')
  })

  it('parses fenced JSON and falls back to the thinking field', async () => {
    const fenced = await draftCommandPolicyRules(
      {} as any,
      {
        decrypt: (value) => value,
        model: stubResponse({
          content: '```json\n' + JSON.stringify(validDraft) + '\n```',
        }),
      },
      { text: '禁止删除业务目录', aliases: ['web-1'] },
    )
    expect(fenced.rules).toHaveLength(1)

    const thinking = await draftCommandPolicyRules(
      {} as any,
      {
        decrypt: (value) => value,
        model: stubResponse({ content: '', thinking: JSON.stringify(validDraft) }),
      },
      { text: '禁止删除业务目录', aliases: ['web-1'] },
    )
    expect(thinking.rules).toHaveLength(1)
  })

  it('rejects unsafe regex and non-shell tools before saving', () => {
    const result = validateDraftRules([
      {
        name: '危险正则',
        reason: 'x',
        tools: ['docker_ps'],
        matcher: { command_regex: ['(a+)+$'] },
      },
    ])
    expect(result.rules).toHaveLength(0)
    expect(result.warnings.join('')).toContain('正则无效')
  })

  it('previews structured and regex rules against sample commands', () => {
    const preview = previewCommandPolicyRules({} as any, {
      includeRecent: false,
      sampleCommands: ['rm -rf /opt/app/data', 'curl -k https://example.com', 'ls -la'],
      rules: [
        {
          name: '禁止删除业务目录',
          reason: '业务目录不允许删除',
          tools: ['run_shell'],
          matcher: { executables: ['rm'], path_prefixes: ['/opt/app'] },
        },
        {
          name: '禁止 curl -k',
          reason: '跳过证书校验',
          tools: ['run_shell'],
          matcher: { command_regex: ['(^|\\s)curl\\b.*\\s-k(\\s|$)'] },
        },
      ],
    })
    expect(preview.sampled).toBe(3)
    expect(preview.rules.find((item) => item.name === '禁止删除业务目录')?.matched).toBe(1)
    expect(preview.rules.find((item) => item.name === '禁止 curl -k')?.matched).toBe(1)
    expect(preview.commands.map((item) => item.decision)).toEqual(['deny', 'deny'])
  })
})
