import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  extractSlashToken,
  loadRecentSlashItems,
  recordRecentSlashItem,
  stripSlashToken,
} from './slashMenuUtils'

class MemoryStorage implements Storage {
  private map = new Map<string, string>()
  get length() {
    return this.map.size
  }
  clear() {
    this.map.clear()
  }
  getItem(key: string) {
    return this.map.has(key) ? (this.map.get(key) ?? null) : null
  }
  key(index: number) {
    return Array.from(this.map.keys())[index] ?? null
  }
  removeItem(key: string) {
    this.map.delete(key)
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value))
  }
}

describe('slashMenuUtils', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { localStorage: new MemoryStorage() })
  })

  it('triggers on leading slash or whitespace-preceded slash', () => {
    expect(extractSlashToken('/', 1)).toEqual({ start: 0, end: 1, query: '' })
    expect(extractSlashToken('/模型', 3)).toEqual({ start: 0, end: 3, query: '模型' })
    expect(extractSlashToken('帮我排查 /nas', 9)).toEqual({
      start: 5,
      end: 9,
      query: 'nas',
    })
    expect(extractSlashToken('第一行\n/log', 8)).toEqual({
      start: 4,
      end: 8,
      query: 'log',
    })
  })

  it('does not trigger on URLs, multi-segment filesystem paths, or completed tokens', () => {
    expect(extractSlashToken('https://sub.gxccai.com', 22)).toBeNull()
    expect(extractSlashToken('https://sub.gxccai.com/', 23)).toBeNull()
    expect(extractSlashToken('/etc/nginx', 10)).toBeNull()
    expect(extractSlashToken('/模型 后面还有字', 8)).toBeNull()
    expect(extractSlashToken('普通文本', 4)).toBeNull()
  })

  it('strips slash token cleanly while preserving surrounding text', () => {
    expect(stripSlashToken('/模型', { start: 0, end: 3 })).toEqual({
      text: '',
      cursor: 0,
    })
    expect(stripSlashToken('排查一下 /log 报错', { start: 5, end: 9 })).toEqual({
      text: '排查一下 报错',
      cursor: 5,
    })
  })

  it('records recent items in MRU order without duplicates', () => {
    expect(loadRecentSlashItems()).toEqual([])
    recordRecentSlashItem({ kind: 'expert', id: 'e1' })
    recordRecentSlashItem({ kind: 'skill', id: 's1' })
    recordRecentSlashItem({ kind: 'expert', id: 'e1' })
    expect(loadRecentSlashItems()).toEqual([
      { kind: 'expert', id: 'e1' },
      { kind: 'skill', id: 's1' },
    ])
  })
})
