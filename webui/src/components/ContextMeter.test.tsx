import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import type { SessionContextInfo } from '../api'
import { ContextMeter } from './ContextMeter'

function makeInfo(overrides: Partial<SessionContextInfo> = {}): SessionContextInfo {
  return {
    session_id: 's-1',
    model: 'caict-DeepSeek-V4.1-Flash-1017',
    event_count: 65,
    live_event_count: 65,
    dropped_event_count: 0,
    dropped_turns: 0,
    folded_results: 0,
    truncated_results: 0,
    raw_tokens: 5237,
    projected_tokens: 3937,
    used_tokens: 17255,
    usage_source: 'run',
    summary_tokens: 0,
    budget_tokens: 1024000,
    model_window: 1024000,
    percent: 1.6851,
    has_compaction: false,
    last_compaction: null,
    segments: [],
    hidden_segments: 0,
    active_run: false,
    ...overrides,
  }
}

describe('ContextMeter', () => {
  it('显示一位小数百分比，不把 1.7% 四舍五入成 0%', () => {
    const html = renderToStaticMarkup(
      <ContextMeter
        info={makeInfo()}
        compacting={false}
        onCompact={async () => {}}
        onOpenDetails={() => {}}
        variant="inline"
      />,
    )
    expect(html).toContain('1.7%')
    expect(html).toContain('上下文占用 1.7%')
  })

  it('0.4% 显示为 0.4% 而不是 0%', () => {
    const html = renderToStaticMarkup(
      <ContextMeter
        info={makeInfo({ percent: 0.4, used_tokens: 4096 })}
        compacting={false}
        onCompact={async () => {}}
        onOpenDetails={() => {}}
      />,
    )
    expect(html).toContain('0.4%')
    expect(html).not.toContain('>0%<')
  })
})
