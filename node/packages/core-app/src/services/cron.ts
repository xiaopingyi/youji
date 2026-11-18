/**
 * 5 字段 cron 解析与下一次触发时间计算。
 * 与 Python `core/scheduled_tasks.py` 对齐：按服务器本地时区解释表达式，返回值以 UTC 落库。
 */

export class CronError extends Error {}

const MAX_LOOKAHEAD_MS = 370 * 24 * 60 * 60 * 1000

const MONTH_NAMES = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
]

const WEEKDAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

interface CronField {
  min: number
  max: number
  values: Set<number>
  wildcard: boolean
}

interface CronSpec {
  minute: CronField
  hour: CronField
  dayOfMonth: CronField
  month: CronField
  dayOfWeek: CronField
}

function fieldError(): CronError {
  return new CronError('Cron 表达式不合法')
}

function parseValue(text: string, field: Pick<CronField, 'min' | 'max'>, names?: string[]): number {
  const lowered = text.toLowerCase()
  if (names) {
    const index = names.indexOf(lowered)
    if (index >= 0) return names === MONTH_NAMES ? index + 1 : index
  }
  if (!/^\d+$/.test(lowered)) throw fieldError()
  const value = Number(lowered)
  if (value < field.min || value > field.max) throw fieldError()
  return value
}

function parseField(raw: string, range: { min: number; max: number }, names?: string[]): CronField {
  const values = new Set<number>()
  let wildcard = false
  for (const part of raw.split(',')) {
    if (!part) throw fieldError()
    const [basePart, stepText] = part.split('/')
    const base = basePart ?? ''
    if (stepText !== undefined && !/^\d+$/.test(stepText)) throw fieldError()
    const step = stepText === undefined ? 1 : Number(stepText)
    if (step <= 0) throw fieldError()

    let start: number
    let end: number
    if (base === '*') {
      wildcard = true
      start = range.min
      end = range.max
    } else if (base.includes('-')) {
      const [left, right] = base.split('-')
      if (!left || !right) throw fieldError()
      start = parseValue(left, range, names)
      end = parseValue(right, range, names)
      if (start > end) throw fieldError()
    } else {
      start = parseValue(base, range, names)
      end = stepText === undefined ? start : range.max
    }
    for (let value = start; value <= end; value += step) values.add(value)
  }
  // 周字段允许 7 表示周日，统一收敛到 0，避免与 getDay() 不一致。
  if (range.max === 7 && values.has(7)) {
    values.delete(7)
    values.add(0)
  }
  if (values.size === 0) throw fieldError()
  return { ...range, values, wildcard }
}

function parseCron(expression: string): CronSpec {
  const value = String(expression ?? '')
    .trim()
    .split(/\s+/)
    .join(' ')
  if (value.split(' ').length !== 5 || !value) {
    throw new CronError('Cron 表达式必须包含 5 个字段：分 时 日 月 周')
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = value.split(' ') as [
    string,
    string,
    string,
    string,
    string,
  ]
  return {
    minute: parseField(minute, { min: 0, max: 59 }),
    hour: parseField(hour, { min: 0, max: 23 }),
    dayOfMonth: parseField(dayOfMonth, { min: 1, max: 31 }),
    month: parseField(month, { min: 1, max: 12 }, MONTH_NAMES),
    dayOfWeek: parseField(dayOfWeek, { min: 0, max: 7 }, WEEKDAY_NAMES),
  }
}

export function validateCron(expression: string): string {
  const value = String(expression ?? '')
    .trim()
    .split(/\s+/)
    .join(' ')
  const spec = parseCron(value)
  // 与 Python 一致：解析成功但 370 天内无触发点也视为非法。
  nextWithSpec(new Date(), spec)
  return value
}

function matchesDay(spec: CronSpec, date: Date): boolean {
  if (!spec.month.values.has(date.getMonth() + 1)) return false
  const dom = spec.dayOfMonth.values.has(date.getDate())
  const dow = spec.dayOfWeek.values.has(date.getDay())
  // 标准 cron：日与周都被限定时取并集。
  if (spec.dayOfMonth.wildcard && spec.dayOfWeek.wildcard) return true
  if (spec.dayOfMonth.wildcard) return dow
  if (spec.dayOfWeek.wildcard) return dom
  return dom || dow
}

function matchesTime(spec: CronSpec, date: Date): boolean {
  return spec.minute.values.has(date.getMinutes()) && spec.hour.values.has(date.getHours())
}

/** 按本地时区解释 cron，返回对应的 UTC 时刻。 */
export function nextRunAt(expression: string, base: Date = new Date()): Date {
  return nextWithSpec(base, parseCron(expression))
}

function nextWithSpec(base: Date, spec: CronSpec): Date {
  const start = new Date(base.getTime())
  start.setSeconds(0, 0)
  let cursor = new Date(start.getTime())
  cursor.setMinutes(cursor.getMinutes() + 1)
  const limit = start.getTime() + MAX_LOOKAHEAD_MS

  while (cursor.getTime() <= limit) {
    if (matchesDay(spec, cursor)) {
      if (matchesTime(spec, cursor)) return cursor
      if (!spec.hour.values.has(cursor.getHours())) {
        const next = new Date(cursor.getTime())
        next.setHours(next.getHours() + 1, 0, 0, 0)
        cursor = next
        continue
      }
    } else {
      const next = new Date(cursor.getTime())
      next.setHours(0, 0, 0, 0)
      next.setDate(next.getDate() + 1)
      cursor = next
      continue
    }
    const next = new Date(cursor.getTime())
    next.setMinutes(next.getMinutes() + 1)
    cursor = next
  }
  throw new CronError('Cron 表达式触发间隔过长')
}

/** SQLite 存储的 UTC 时间字符串。 */
export function sqliteTime(value: Date): string {
  return value
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
}

/** 解析 SQLite 中的 UTC 时间字符串；无时区后缀按 UTC 处理。 */
export function parseSqliteTime(value: string | null | undefined): Date | null {
  if (!value) return null
  const normalized = value.includes('T') ? value : value.replace(' ', 'T')
  const withZone = /(?:Z|[+-]\d{2}:\d{2})$/.test(normalized) ? normalized : `${normalized}Z`
  const parsed = new Date(withZone)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}
