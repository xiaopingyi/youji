/** 自动抽取只覆盖 fact 10 类；规范/经验/偏好显式触发（对齐 Qoder）。 */
export const OPS_AUTO_CATEGORIES = [
  'project_intro',
  'architecture',
  'tech_stack',
  'engineering_config',
  'environment_config',
  'domain_knowledge',
  'event',
  'goal',
  'relationship',
  'resource',
] as const

const KIND_TO_CATEGORY: Record<string, string> = {
  fact: 'domain_knowledge',
  preference: 'user_info',
  decision: 'decision',
  environment: 'environment_config',
  pitfall: 'diagnosis',
  architecture: 'architecture',
  task_summary: 'task_summary',
}

export function opsCategoryForKind(kind: string | null | undefined): string {
  return KIND_TO_CATEGORY[String(kind ?? 'fact')] ?? 'others'
}

export function isOpsAutoCategory(category: string): boolean {
  return (OPS_AUTO_CATEGORIES as readonly string[]).includes(category)
}

const HEADING_SECTIONS: Array<{ pattern: RegExp; key: string }> = [
  { pattern: /任务|需求|背景目标/, key: 'task' },
  { pattern: /背景/, key: 'background' },
  { pattern: /过程|步骤|执行/, key: 'process' },
  { pattern: /结论|结果|结果与结论/, key: 'result' },
  { pattern: /验证|复核/, key: 'verification' },
  { pattern: /坑|问题|风险/, key: 'pitfalls' },
  { pattern: /下一步|后续/, key: 'next_steps' },
  { pattern: /备注|其他/, key: 'notes' },
]

/** 把旧任务总结 Markdown 拆成八段；没有标题时退回 task/process，不伪造细节。 */
export function splitTaskSummary(
  content: string,
  title: string,
): Record<string, string> {
  const text = String(content ?? '').trim()
  if (!text) return title ? { task: title } : {}
  const lines = text.split(/\r?\n/)
  const hasHeadings = lines.some((line) => /^#{1,6}\s+/.test(line.trim()))
  if (!hasHeadings) {
    return { task: title || text.slice(0, 200), process: text }
  }
  const sections: Record<string, string> = {}
  let current = 'process'
  for (const line of lines) {
    const match = /^#{1,6}\s+(.+)$/.exec(line.trim())
    if (match) {
      const heading = String(match[1] ?? '')
      current = HEADING_SECTIONS.find((item) => item.pattern.test(heading))?.key ?? 'notes'
      continue
    }
    if (!line.trim()) continue
    sections[current] = sections[current] ? `${sections[current]}\n${line.trim()}` : line.trim()
  }
  if (!sections.task && title) sections.task = title
  return sections
}
