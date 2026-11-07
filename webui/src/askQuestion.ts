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

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function parseAskQuestionPayload(
  payload: Record<string, unknown>,
): PendingAskQuestion | null {
  if (String(payload.tool ?? '') !== ASK_USER_QUESTION_TOOL) return null
  const callId = String(payload.call_id ?? '')
  if (!callId) return null
  const arguments_ =
    payload.arguments && typeof payload.arguments === 'object'
      ? (payload.arguments as Record<string, unknown>)
      : {}
  const rawQuestions = Array.isArray(arguments_.questions)
    ? arguments_.questions
    : []
  const questions: AskQuestion[] = []
  for (const raw of rawQuestions) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    const question = text(item.question)
    if (!question) continue
    const rawOptions = Array.isArray(item.options) ? item.options : []
    const options: AskQuestionOption[] = []
    for (const rawOption of rawOptions) {
      if (typeof rawOption === 'string') {
        const label = rawOption.trim()
        if (label) options.push({ label })
        continue
      }
      if (!rawOption || typeof rawOption !== 'object') continue
      const option = rawOption as Record<string, unknown>
      const label = text(option.label)
      if (!label) continue
      const description = text(option.description)
      options.push(description ? { label, description } : { label })
    }
    if (options.length === 0) continue
    const header = text(item.header)
    questions.push({
      ...(header ? { header } : {}),
      question,
      options,
      multiSelect: item.multiSelect === true,
    })
  }
  if (questions.length === 0) return null
  return { callId, questions }
}
