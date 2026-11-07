/* 显示偏好：内容字号、菜单字号、内容区宽度；保存在本机并实时生效。 */
import { useEffect, useState } from 'react'

export interface DisplayPrefs {
  contentFontSize: number
  sidebarFontSize: number
  contentWidth: number
}

export const DISPLAY_PREF_LIMITS = {
  contentFontSize: { min: 13, max: 19, step: 1 },
  sidebarFontSize: { min: 12, max: 17, step: 1 },
  contentWidth: { min: 720, max: 1200, step: 20 },
} as const

export const DISPLAY_PREF_DEFAULTS: DisplayPrefs = {
  contentFontSize: 15,
  sidebarFontSize: 13,
  contentWidth: 950,
}

const STORAGE_KEY = 'ops-agent.display-prefs'
const CHANGE_EVENT = 'ops-agent:display-prefs'

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

export function readDisplayPrefs(): DisplayPrefs {
  if (typeof window === 'undefined') return DISPLAY_PREF_DEFAULTS
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return DISPLAY_PREF_DEFAULTS
    const parsed = JSON.parse(raw) as Partial<DisplayPrefs>
    return {
      contentFontSize: clamp(
        Number(parsed.contentFontSize) || DISPLAY_PREF_DEFAULTS.contentFontSize,
        DISPLAY_PREF_LIMITS.contentFontSize.min,
        DISPLAY_PREF_LIMITS.contentFontSize.max,
      ),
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
  } catch {
    return DISPLAY_PREF_DEFAULTS
  }
}

export function applyDisplayPrefs(prefs: DisplayPrefs) {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.style.setProperty('--chat-font-size', `${prefs.contentFontSize}px`)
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
