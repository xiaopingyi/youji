export interface QuickChoice {
  key: string
  label: string
  fillText: string
}

export interface NextStepSuggestion {
  /** 输入框灰色幽灵提示（按 Tab 回填） */
  placeholder: string
  /** 按 Tab 后实际填入输入框的文本 */
  fillText: string
  /** 从最新回答中提取出的明确选项（至少 2 个才展示） */
  choices: QuickChoice[]
}

function stripCodeBlocks(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, '')
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\*{1,2}|_{2}/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function shortenLabel(text: string, maxLen = 28): string {
  const clean = stripInlineMarkdown(text)
  const head = clean.split(/[：:。！？!?]/)[0]?.trim() || clean
  if (head.length <= maxLen) return head
  return `${head.slice(0, maxLen - 1)}…`
}

/**
 * 从最新一条助手回复中提取明确方案选项（如 A. / B. / C. 或 方案 A / 方案 B）。
 * 仅在检测到至少 2 个连续/明确选项时返回，避免把普通正文列表误判为交互选项。
 */
export function extractQuickChoices(markdown: string): QuickChoice[] {
  const body = stripCodeBlocks(markdown)
  const lines = body.split(/\r?\n/)

  // 1) 字母选项：A. / **A.** / A、 / A： / - **A.**
  const letterRe = /^\s*(?:[-*]\s+)?(?:\*{1,2})?([A-D])(?:\*{1,2})?\s*[.、：:)]\s*(.+)$/
  const letterChoices: QuickChoice[] = []
  const seenLetters = new Set<string>()
  for (const line of lines) {
    const match = letterRe.exec(line)
    if (!match) continue
    const key = match[1]!.toUpperCase()
    const rawRest = match[2]!.trim()
    if (!rawRest || seenLetters.has(key)) continue
    seenLetters.add(key)
    const label = shortenLabel(rawRest, 26)
    letterChoices.push({
      key,
      label: `${key}. ${label}`,
      fillText: `选 ${key}（${label}），请按此方案继续`,
    })
  }
  if (letterChoices.length >= 2 && seenLetters.has('A') && seenLetters.has('B')) {
    return letterChoices.slice(0, 4)
  }

  // 2) 中文“方案 A/B”或“方案 1/2”或“选项 1/2”
  const planRe =
    /^\s*(?:[-*]\s+)?(?:#{1,4}\s+)?(?:\*{1,2})?(?:方案|选项)\s*([A-D1-4])(?:\*{1,2})?\s*[：:.\-—）)\s]\s*(.+)$/
  const planChoices: QuickChoice[] = []
  const seenPlans = new Set<string>()
  for (const line of lines) {
    const match = planRe.exec(line)
    if (!match) continue
    const key = match[1]!.toUpperCase()
    const rawRest = match[2]!.trim()
    if (!rawRest || seenPlans.has(key)) continue
    seenPlans.add(key)
    const label = shortenLabel(rawRest, 26)
    planChoices.push({
      key,
      label: `方案 ${key} · ${label}`,
      fillText: `按方案 ${key}（${label}）继续`,
    })
  }
  if (planChoices.length >= 2) {
    return planChoices.slice(0, 4)
  }

  return []
}

/**
 * 根据当前会话最后一条助手回复，推导输入框的 Tab 智能补全建议与快捷选项。
 */
export function buildNextStepSuggestion(lastAssistantContent: string | null | undefined): NextStepSuggestion | null {
  const raw = (lastAssistantContent ?? '').trim()
  if (!raw) return null

  const choices = extractQuickChoices(raw)
  if (choices.length >= 2) {
    const first = choices[0]!
    const shortFill = /^[A-D]$/.test(first.key)
      ? `按方案 ${first.key} 继续执行`
      : `按方案 ${first.key} 继续执行`
    return {
      placeholder: `${shortFill}...`,
      fillText: shortFill,
      choices,
    }
  }

  const plain = stripCodeBlocks(raw)

  // 等待用户确认方案 / 预览后写入
  if (
    /(?:先给你审|确认(?:后|无误)|需要你确认|是否(?:继续|执行|写入|部署|启动)|同意后(?:再)?(?:写入|执行|部署)|下一步)/.test(
      plain,
    )
  ) {
    return {
      placeholder: '确认无误，按上述方案继续执行...',
      fillText: '确认无误，按上述方案继续执行',
      choices: [],
    }
  }

  // 等待用户先在外部完成某项操作（如重存密码、改配置、提供信息）
  if (/(?:重新保存|改好后|配置好后|完成后告诉我|需要你做的操作|提供.*(?:信息|密码|地址))/.test(plain)) {
    return {
      placeholder: '已处理好，请继续...',
      fillText: '已处理好，请继续',
      choices: [],
    }
  }

  // 普通已完成任务：轻量续跑建议
  return {
    placeholder: '继续这个任务...',
    fillText: '继续这个任务',
    choices: [],
  }
}
