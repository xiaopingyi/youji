import type { OpsWikiPageDetail } from '../api'

export const SERVER_WIKI_CATEGORIES: Array<{ code: string; label: string }> = [
  { code: 'identity', label: '身份与访问' },
  { code: 'services', label: '服务与端口' },
  { code: 'network', label: '网络与暴露面' },
  { code: 'storage', label: '存储与容量' },
  { code: 'runtime', label: '运行时与依赖' },
  { code: 'security', label: '安全与合规' },
  { code: 'monitoring', label: '监控与健康' },
  { code: 'changes', label: '变更与事件' },
]

const CATEGORY_ORDER = new Map(SERVER_WIKI_CATEGORIES.map((item, index) => [item.code, index]))

export function isServerSectionCategory(category: string): boolean {
  return CATEGORY_ORDER.has(category)
}

export function serverCategoryLabel(code: string): string {
  return (
    SERVER_WIKI_CATEGORIES.find((item) => item.code === code)?.label ??
    (code === 'handbook' ? '运维手册' : code === 'deploy' ? '运行态与部署' : code)
  )
}

export function sortServerSections<T extends { category: string }>(pages: T[]): T[] {
  return [...pages].sort(
    (left, right) =>
      (CATEGORY_ORDER.get(left.category) ?? 99) - (CATEGORY_ORDER.get(right.category) ?? 99),
  )
}

/** 只有带覆盖率信息的投影页才能判定为空；旧格式页面一律照常展示。 */
export function serverSectionIsEmpty(page: OpsWikiPageDetail): boolean {
  const meta = (page.content_json ?? {}) as {
    coverage?: { fact_count?: unknown }
    events?: Record<string, unknown>
  }
  if (typeof meta.coverage?.fact_count !== 'number') return false
  if (meta.coverage.fact_count > 0) return false
  return Object.values(meta.events ?? {}).every(
    (value) => !Array.isArray(value) || value.length === 0,
  )
}

const GENERIC_INTRO = /^>\s*(本页)?由只读采集器/

/** 去掉页面一级标题与通用说明，并把标题整体降一级，代码块内的 # 不动。 */
export function serverSectionMarkdown(contentMd: string): string {
  const lines = contentMd.split('\n')
  const output: string[] = []
  let fenced = false
  let droppedTitle = false
  let beforeFirstHeading = true
  for (const line of lines) {
    const trimmed = line.trim()
    if (/^(```|~~~)/.test(trimmed)) {
      fenced = !fenced
      output.push(line)
      continue
    }
    if (!fenced) {
      if (!droppedTitle && /^#\s/.test(trimmed)) {
        droppedTitle = true
        continue
      }
      if (beforeFirstHeading && GENERIC_INTRO.test(trimmed)) continue
      const heading = /^(#{1,5})(\s.*)$/.exec(trimmed)
      if (heading) {
        beforeFirstHeading = false
        output.push(`#${heading[1]}${heading[2]}`)
        continue
      }
    }
    output.push(line)
  }
  while (output.length > 0 && !output[0]?.trim()) output.shift()
  while (output.length > 0 && !output[output.length - 1]?.trim()) output.pop()
  return output.join('\n')
}

export function latestFreshness(pages: Array<{ freshness_at: string | null }>): string | null {
  return (
    pages
      .map((page) => page.freshness_at)
      .filter((value): value is string => Boolean(value))
      .sort()
      .at(-1) ?? null
  )
}

export function composeServerMarkdown(
  serverId: string,
  sections: OpsWikiPageDetail[],
  note: string,
): string {
  const ordered = sortServerSections(sections)
  const filled = ordered.filter((page) => !serverSectionIsEmpty(page))
  const empty = ordered.filter((page) => serverSectionIsEmpty(page))
  const missing = SERVER_WIKI_CATEGORIES.filter(
    (item) => !ordered.some((page) => page.category === item.code),
  )
  const lines = [`# ${serverId}`, '']
  const latest = latestFreshness(ordered)
  if (latest) lines.push(`> 最后采集：${latest}`, '')
  for (const page of filled) {
    lines.push(`## ${serverCategoryLabel(page.category)}`, '')
    if (page.freshness_at) lines.push(`> 更新于 ${page.freshness_at}`, '')
    lines.push(serverSectionMarkdown(page.content_md), '')
  }
  const absent = [
    ...empty.map((page) => serverCategoryLabel(page.category)),
    ...missing.map((item) => item.label),
  ]
  if (absent.length > 0) lines.push(`> 暂无数据：${absent.join('、')}`, '')
  if (note.trim()) lines.push('## 人工备注', '', note.trim(), '')
  return lines.join('\n')
}
