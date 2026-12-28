export const ASK_USER_QUESTION_TOOL = 'AskUserQuestion'

export interface AskQuestionOption {
  label: string
  description?: string
}

export interface AskQuestion {
  header?: string
  question: string
  options: AskQuestionOption[]
  multiSelect: boolean
}

export interface PendingAskQuestion {
  callId: string
  questions: AskQuestion[]
}

interface LooseParserState {
  source: string
  index: number
}

const FALLBACK_QUESTION = '请补充你的回答'

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function skipSpace(state: LooseParserState): void {
  while (state.index < state.source.length && /\s/.test(state.source[state.index]!)) {
    state.index += 1
  }
}

function parseLooseString(state: LooseParserState): string {
  const quote = state.source[state.index]
  state.index += 1
  let result = ''
  while (state.index < state.source.length) {
    const ch = state.source[state.index]!
    if (ch === '\\') {
      state.index += 1
      if (state.index >= state.source.length) break
      const escaped = state.source[state.index]!
      state.index += 1
      switch (escaped) {
        case 'n':
          result += '\n'
          break
        case 'r':
          result += '\r'
          break
        case 't':
          result += '\t'
          break
        case 'b':
          result += '\b'
          break
        case 'f':
          result += '\f'
          break
        case 'u': {
          const hex = state.source.slice(state.index, state.index + 4)
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            result += String.fromCharCode(Number.parseInt(hex, 16))
            state.index += 4
          } else {
            result += 'u'
          }
          break
        }
        default:
          result += escaped
      }
      continue
    }
    if (ch === quote) {
      state.index += 1
      return result
    }
    result += ch
    state.index += 1
  }
  return result
}

function parseLooseNumber(state: LooseParserState): number | undefined {
  const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(
    state.source.slice(state.index),
  )
  if (!match) return undefined
  state.index += match[0].length
  const value = Number(match[0])
  return Number.isFinite(value) ? value : undefined
}

function parseLooseValue(state: LooseParserState): unknown {
  skipSpace(state)
  if (state.index >= state.source.length) return undefined
  const ch = state.source[state.index]!
  if (ch === '{') return parseLooseObject(state)
  if (ch === '[') return parseLooseArray(state)
  if (ch === '"' || ch === "'") return parseLooseString(state)
  if (ch === '-' || (ch >= '0' && ch <= '9')) {
    const number = parseLooseNumber(state)
    if (number !== undefined) return number
  }
  if (state.source.startsWith('true', state.index)) {
    state.index += 4
    return true
  }
  if (state.source.startsWith('false', state.index)) {
    state.index += 5
    return false
  }
  if (state.source.startsWith('null', state.index)) {
    state.index += 4
    return null
  }
  const start = state.index
  while (
    state.index < state.source.length &&
    !/[\s,\]}]/.test(state.source[state.index]!)
  ) {
    state.index += 1
  }
  if (state.index === start) state.index += 1
  return state.source.slice(start, state.index)
}

function parseLooseObject(state: LooseParserState): Record<string, unknown> {
  state.index += 1
  const result: Record<string, unknown> = {}
  while (state.index < state.source.length) {
    skipSpace(state)
    if (state.index >= state.source.length) break
    const ch = state.source[state.index]!
    if (ch === '}') {
      state.index += 1
      break
    }
    if (ch === ']') {
      // 错位的右方括号：忽略后继续按对象解析，兼容选项对象漏写 } 的情况
      state.index += 1
      continue
    }
    if (ch === ',') {
      const before = state.index
      state.index += 1
      skipSpace(state)
      const next = state.source[state.index]
      if (next === '{' || next === '[') {
        // 对象缺少闭合 }，逗号后已经是下一个数组元素
        state.index = before
        break
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      const key = parseLooseString(state)
      skipSpace(state)
      if (state.source[state.index] === ':') {
        state.index += 1
        const value = parseLooseValue(state)
        if (value !== undefined) result[key] = value
      }
      continue
    }
    const start = state.index
    while (
      state.index < state.source.length &&
      !/[\s,:{}\[\]]/.test(state.source[state.index]!)
    ) {
      state.index += 1
    }
    if (state.index === start) {
      state.index += 1
      continue
    }
    const key = state.source.slice(start, state.index)
    skipSpace(state)
    if (state.source[state.index] === ':') {
      state.index += 1
      const value = parseLooseValue(state)
      if (value !== undefined) result[key] = value
    }
  }
  return result
}

function parseLooseArray(state: LooseParserState): unknown[] {
  state.index += 1
  const result: unknown[] = []
  while (state.index < state.source.length) {
    skipSpace(state)
    if (state.index >= state.source.length) break
    const ch = state.source[state.index]!
    if (ch === ']') {
      state.index += 1
      break
    }
    if (ch === '}') {
      state.index += 1
      continue
    }
    if (ch === ',') {
      state.index += 1
      continue
    }
    const before = state.index
    const value = parseLooseValue(state)
    if (state.index === before) {
      state.index += 1
      continue
    }
    if (value !== undefined) result.push(value)
  }
  return result
}

function stripCodeFence(raw: string): string {
  const trimmed = raw.trim()
  const fence = /^```(?:json|JSON)?\s*\n?([\s\S]*?)\n?```$/.exec(trimmed)
  return fence ? fence[1]!.trim() : trimmed
}

export function parseLooseJson(raw: string): unknown {
  const source = stripCodeFence(raw)
  if (!source) return undefined
  try {
    const parsed = JSON.parse(source)
    if (typeof parsed === 'string') return parseLooseJson(parsed)
    return parsed
  } catch {
    // 继续尝试容错解析
  }
  try {
    const repaired = source.replace(/,\s*([}\]])/g, '$1')
    const parsed = JSON.parse(repaired)
    if (typeof parsed === 'string') return parseLooseJson(parsed)
    return parsed
  } catch {
    // 继续尝试容错解析
  }
  const start = source.search(/[\[{]/)
  if (start < 0) return undefined
  const state: LooseParserState = { source: source.slice(start), index: 0 }
  return parseLooseValue(state)
}

function normalizeOption(raw: unknown): AskQuestionOption | null {
  if (typeof raw === 'string') {
    const parsed = parseLooseJson(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return normalizeOption(parsed)
    }
    const label = raw.trim()
    return label ? { label } : null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const item = raw as Record<string, unknown>
  const label = text(item.label ?? item.text ?? item.value ?? item.name ?? item.title)
  if (!label) return null
  const description = text(item.description ?? item.desc ?? item.detail ?? item.hint ?? item.note)
  return description ? { label, description } : { label }
}

function normalizeOptions(raw: unknown): AskQuestionOption[] {
  let value: unknown = raw
  if (typeof value === 'string') {
    const parsed = parseLooseJson(value)
    if (parsed !== undefined) value = parsed
    else {
      const label = value.trim()
      return label ? [{ label }] : []
    }
  }
  const list: unknown[] = Array.isArray(value)
    ? value
    : value && typeof value === 'object'
      ? [value]
      : []
  const options: AskQuestionOption[] = []
  for (const item of list) {
    const option = normalizeOption(item)
    if (option) options.push(option)
  }
  return options
}

function normalizeQuestion(raw: unknown): AskQuestion | null {
  if (typeof raw === 'string') {
    const parsed = parseLooseJson(raw)
    if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const question = normalizeQuestion(item)
          if (question) return question
        }
        return null
      }
      return normalizeQuestion(parsed)
    }
    const question = raw.trim()
    return question ? { question, options: [], multiSelect: false } : null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const item = raw as Record<string, unknown>
  const header = text(item.header ?? item.title)
  const question = text(
    item.question ?? item.text ?? item.prompt ?? item.message ?? item.title ?? item.header,
  )
  const options = normalizeOptions(item.options ?? item.choices)
  if (!question && options.length === 0) return null
  const multiSelect =
    item.multiSelect === true ||
    item.multi_select === true ||
    item.multiple === true ||
    item.multi === true
  return {
    ...(header && header !== question ? { header } : {}),
    question: question || header || '请选择',
    options,
    multiSelect,
  }
}

function normalizeQuestions(raw: unknown): AskQuestion[] {
  let value = raw
  if (typeof value === 'string') {
    const parsed = parseLooseJson(value)
    if (parsed !== undefined) value = parsed
  }
  const questions: AskQuestion[] = []
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const record = item as Record<string, unknown>
        const hasQuestion = Boolean(
          text(record.question ?? record.text ?? record.prompt ?? record.message ?? record.title),
        )
        if (!hasQuestion && (record.label !== undefined || record.description !== undefined)) {
          const option = normalizeOption(record)
          const previous = questions[questions.length - 1]
          if (option && previous) {
            previous.options.push(option)
            continue
          }
        }
      }
      const question = normalizeQuestion(item)
      if (question) questions.push(question)
    }
  } else if (value && typeof value === 'object') {
    const question = normalizeQuestion(value)
    if (question) questions.push(question)
  }
  return questions
}

function extractQuestionTexts(raw: string): string[] {
  const texts: string[] = []
  const pattern = /"(?:question|text|prompt)"\s*:\s*"((?:[^"\\]|\\.)*)"/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(raw)) !== null) {
    const value = match[1] ?? ''
    let decoded = value
    try {
      decoded = JSON.parse(`"${value}"`) as string
    } catch {
      // 保留原文
    }
    const trimmed = decoded.trim()
    if (trimmed) texts.push(trimmed)
  }
  return texts
}

function fallbackQuestions(
  raw: unknown,
  arguments_?: Record<string, unknown>,
): AskQuestion[] {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed) {
      const extracted = extractQuestionTexts(trimmed)
      if (extracted.length > 0) {
        return extracted.map((question) => ({ question, options: [], multiSelect: false }))
      }
      return [{ question: trimmed, options: [], multiSelect: false }]
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>
    const question = text(record.question ?? record.text ?? record.prompt ?? record.message)
    if (question) return [{ question, options: [], multiSelect: false }]
  }
  const direct = text(
    arguments_?.question ?? arguments_?.prompt ?? arguments_?.text ?? arguments_?.message,
  )
  if (direct) return [{ question: direct, options: [], multiSelect: false }]
  return [{ question: FALLBACK_QUESTION, options: [], multiSelect: false }]
}

export function normalizeAskQuestions(raw: unknown): AskQuestion[] {
  const questions = normalizeQuestions(raw)
  return questions.length > 0 ? questions : fallbackQuestions(raw)
}

export function parseAskQuestionPayload(
  payload: Record<string, unknown>,
): PendingAskQuestion | null {
  const toolName = String(payload.tool ?? payload.name ?? '')
  if (toolName !== ASK_USER_QUESTION_TOOL) return null
  const callId = String(payload.call_id ?? '')
  if (!callId) return null
  let arguments_: Record<string, unknown> = {}
  const rawArguments = payload.arguments
  if (typeof rawArguments === 'string') {
    const parsed = parseLooseJson(rawArguments)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      arguments_ = parsed as Record<string, unknown>
    } else if (rawArguments.trim()) {
      arguments_ = { questions: rawArguments }
    }
  } else if (rawArguments && typeof rawArguments === 'object' && !Array.isArray(rawArguments)) {
    arguments_ = rawArguments as Record<string, unknown>
  }
  const rawQuestions = arguments_.questions ?? arguments_.question ?? arguments_.items
  const questions = normalizeAskQuestions(rawQuestions)
  return { callId, questions }
}
