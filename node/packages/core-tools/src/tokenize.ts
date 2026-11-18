/**
 * 轻量分词：英文/数字/下划线按单词切分，中文整段 + 二元组切分。
 *
 * 与 Python 实现保持一致：`[a-z0-9_]+` 保留下划线，因此
 * `check_disk_usage` 是一个完整 token，而不是三个词。
 */

const WORD_RE = /[a-z0-9_]+/g
const CJK_RE = /[\u4e00-\u9fff]+/g

export function tokenize(text: string): string[] {
  const lowered = text.toLowerCase()
  const tokens: string[] = lowered.match(WORD_RE) ?? []
  const cjkSegments: string[] = lowered.match(CJK_RE) ?? []
  for (const segment of cjkSegments) {
    tokens.push(segment)
    for (let index = 0; index < segment.length - 1; index += 1) {
      tokens.push(segment.slice(index, index + 2))
    }
  }
  return tokens
}

export function queryTerms(text: string): Set<string> {
  const terms = new Set<string>()
  for (const token of tokenize(text)) {
    if (token) terms.add(token)
  }
  return terms
}

/** 按 UTF-16 code unit 比较，等价于 Python 的字符串默认排序（BMP 范围）。 */
export function compareNames(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}
