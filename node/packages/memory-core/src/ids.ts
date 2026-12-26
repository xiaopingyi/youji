import { createHash, randomUUID } from 'node:crypto'

export function newId(): string {
  return randomUUID()
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function nowIso(now?: Date): string {
  return (now ?? new Date()).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '')
}

export function isoFromMs(ms: number): string {
  return nowIso(new Date(ms))
}

export function normalizeText(value: string | null | undefined): string {
  return String(value ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ')
    .trim()
    .slice(0, 200)
}

export function collapseText(value: string, limit = 4000): string {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, limit)
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

export function parseStringList(value: unknown, limit = 24): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => String(item ?? '').trim())
      .filter(Boolean)
      .slice(0, limit)
  }
  const raw = String(value ?? '').trim()
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) {
      return parsed
        .map((item) => String(item ?? '').trim())
        .filter(Boolean)
        .slice(0, limit)
    }
  } catch {
    // 兼容逗号/换行分隔的历史值
  }
  return raw
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, limit)
}

export function encodeStringList(value: unknown): string | null {
  const items = parseStringList(value)
  return items.length > 0 ? JSON.stringify(items) : null
}

export function parseEmbedding(value: unknown): number[] | null {
  if (Array.isArray(value)) {
    const vector = value.map((item) => Number(item))
    return vector.every((item) => Number.isFinite(item)) ? vector : null
  }
  if (typeof value !== 'string' || !value) return null
  try {
    const parsed = JSON.parse(value) as unknown
    if (!Array.isArray(parsed)) return null
    const vector = parsed.map((item) => Number(item))
    return vector.every((item) => Number.isFinite(item)) ? vector : null
  } catch {
    return null
  }
}

export function cosine(a: number[], b: number[]): number {
  const size = Math.min(a.length, b.length)
  if (size === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let index = 0; index < size; index += 1) {
    const x = a[index] ?? 0
    const y = b[index] ?? 0
    dot += x * y
    na += x * x
    nb += y * y
  }
  if (na === 0 || nb === 0) return 0
  return dot / Math.sqrt(na * nb)
}

/**
 * trigram FTS 查询词：拉丁词整词保留，CJK 连续片段切成 3 字滑窗。
 * trigram 分词器要求命中片段至少 3 个字符，短于此的查询词直接丢弃。
 */
export function trigramQueryTokens(query: string, maxTokens = 24): string[] {
  const runs = String(query ?? '')
    .toLowerCase()
    .match(/[\p{L}\p{N}_]+/gu)
  if (!runs) return []
  const tokens = new Set<string>()
  for (const run of runs) {
    if (/[^\x00-\x7F]/.test(run)) {
      let added = 0
      for (let index = 0; index + 3 <= run.length && added < 12; index += 1) {
        tokens.add(run.slice(index, index + 3))
        added += 1
      }
      if (run.length >= 3) tokens.add(run.slice(0, 64))
      continue
    }
    if (run.length >= 3) tokens.add(run)
    else {
      for (let index = 0; index + 2 <= run.length; index += 1) {
        tokens.add(run.slice(index, index + 2))
      }
    }
  }
  return [...tokens].slice(0, maxTokens)
}

export function ftsMatchExpression(tokens: string[]): string | null {
  const usable = tokens.filter((token) => token.length >= 2).slice(0, 24)
  if (usable.length === 0) return null
  return usable.map((token) => `"${token.replace(/"/g, '""')}"`).join(' OR ')
}

/** 提取适合短词/双字中文（如“磁盘”“内存”“端口”“db”）回退匹配的关键词列表。 */
export function shortQueryTokens(query: string, maxTokens = 16): string[] {
  const runs = String(query ?? '')
    .toLowerCase()
    .match(/[\p{L}\p{N}_]+/gu)
  if (!runs) return []
  const tokens = new Set<string>()
  for (const run of runs) {
    if (/[^\x00-\x7F]/.test(run)) {
      if (run.length === 2) {
        tokens.add(run)
      } else if (run.length >= 3) {
        for (let i = 0; i + 2 <= run.length && tokens.size < maxTokens; i += 1) {
          tokens.add(run.slice(i, i + 2))
        }
      }
      continue
    }
    if (run.length >= 2 && run.length <= 32) {
      tokens.add(run)
    }
  }
  return [...tokens].slice(0, maxTokens)
}

/** 估算 token：CJK 按 1 字≈1 token，其余按 ~4 字符≈1 token。 */
export function estimateTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const char of text) {
    if (/[^\x00-\x7F]/.test(char)) cjk += 1
    else other += 1
  }
  return cjk + Math.ceil(other / 4)
}

export function truncateToTokens(text: string, budget: number): string {
  if (budget <= 0) return ''
  let used = 0
  let out = ''
  for (const char of text) {
    const cost = /[^\x00-\x7F]/.test(char) ? 1 : 0.25
    if (used + cost > budget) break
    used += cost
    out += char
  }
  return out
}
