/* 显示偏好：内容字号、字体风格、菜单字号、内容区宽度；保存在本机并实时生效。 */
import { useEffect, useState } from 'react'

export type ContentFontSize = 'small' | 'medium' | 'large'
export type ContentFontStyle = 'sans' | 'serif'

export interface DisplayPrefs {
  contentFontSize: ContentFontSize
  contentFontStyle: ContentFontStyle
  sidebarFontSize: number
  contentWidth: number
}

export const CONTENT_FONT_METRICS: Record<
  ContentFontSize,
  { size: number; lineHeight: number; codeSize: number; label: string }
> = {
  small: { size: 13, lineHeight: 24, codeSize: 12, label: '小' },
  medium: { size: 14, lineHeight: 24, codeSize: 13, label: '中' },
  large: { size: 16, lineHeight: 28, codeSize: 14, label: '大' },
}

export const DISPLAY_PREF_LIMITS = {
  sidebarFontSize: { min: 12, max: 17, step: 1 },
  contentWidth: { min: 720, max: 1200, step: 20 },
} as const

export const DISPLAY_PREF_DEFAULTS: DisplayPrefs = {
  contentFontSize: 'medium',
  contentFontStyle: 'sans',
  sidebarFontSize: 13,
  contentWidth: 950,
}

const STORAGE_KEY = 'ops-agent.display-prefs'
const CHANGE_EVENT = 'ops-agent:display-prefs'

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

function normalizeContentFontSize(value: unknown): ContentFontSize {
  if (value === 'small' || value === 'medium' || value === 'large') return value
  const numeric = Number(value)
  if (Number.isFinite(numeric)) {
    if (numeric >= 16) return 'large'
    // 旧版本没有三档预设；13/14/15 都按 Qoder 的“中”处理。
    return 'medium'
  }
  return DISPLAY_PREF_DEFAULTS.contentFontSize
}

function normalizeContentFontStyle(value: unknown): ContentFontStyle {
  return value === 'serif' ? 'serif' : 'sans'
}

export function readDisplayPrefs(): DisplayPrefs {
  if (typeof window === 'undefined') return DISPLAY_PREF_DEFAULTS
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return DISPLAY_PREF_DEFAULTS
    const parsed = JSON.parse(raw) as Partial<DisplayPrefs>
    const prefs: DisplayPrefs = {
      contentFontSize: normalizeContentFontSize(parsed.contentFontSize),
      contentFontStyle: normalizeContentFontStyle(parsed.contentFontStyle),
      sidebarFontSize: clamp(
        Number(parsed.sidebarFontSize) || DISPLAY_PREF_DEFAULTS.sidebarFontSize,
        DISPLAY_PREF_LIMITS.sidebarFontSize.min,
        DISPLAY_PREF_LIMITS.sidebarFontSize.max,
      ),
      contentWidth: clamp(
        Number(parsed.contentWidth) || DISPLAY_PREF_DEFAULTS.contentWidth,
        DISPLAY_PREF_LIMITS.contentWidth.min,
        DISPLAY_PREF_LIMITS.contentWidth.max,
      ),
    }
    return prefs
  } catch {
    return DISPLAY_PREF_DEFAULTS
  }
}

export function applyDisplayPrefs(prefs: DisplayPrefs) {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  const metrics = CONTENT_FONT_METRICS[prefs.contentFontSize]
  root.dataset.fontStyle = prefs.contentFontStyle
  root.style.setProperty('--chat-font-size', `${metrics.size}px`)
  root.style.setProperty('--chat-line-height', `${metrics.lineHeight}px`)
  root.style.setProperty('--chat-code-size', `${metrics.codeSize}px`)
  root.style.setProperty('--sidebar-font-size', `${prefs.sidebarFontSize}px`)
  root.style.setProperty('--chat-width', `${prefs.contentWidth}px`)
}

export function updateDisplayPrefs(patch: Partial<DisplayPrefs>) {
  const next = { ...readDisplayPrefs(), ...patch }
  applyDisplayPrefs(next)
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  } catch {
    // 存储不可用时仅本次生效
  }
  window.dispatchEvent(new CustomEvent<DisplayPrefs>(CHANGE_EVENT, { detail: next }))
}

export function useDisplayPrefs() {
  const [prefs, setPrefs] = useState(readDisplayPrefs)
  useEffect(() => {
    const onChange = (event: Event) =>
      setPrefs((event as CustomEvent<DisplayPrefs>).detail)
    window.addEventListener(CHANGE_EVENT, onChange)
    return () => window.removeEventListener(CHANGE_EVENT, onChange)
  }, [])
  return { prefs, update: updateDisplayPrefs }
}
