/* 输入框草稿：按会话保存，切走再回来内容还在。 */

const DRAFTS = new Map<string, string>()
const LIMIT = 100

export function getComposerDraft(sessionId: string): string {
  return DRAFTS.get(sessionId) ?? ''
}

export function rememberComposerDraft(sessionId: string, value: string): void {
  if (!value) {
    DRAFTS.delete(sessionId)
    return
  }
  if (DRAFTS.size >= LIMIT && !DRAFTS.has(sessionId)) {
    const oldest = DRAFTS.keys().next().value
    if (oldest) DRAFTS.delete(oldest)
  }
  DRAFTS.set(sessionId, value)
}
