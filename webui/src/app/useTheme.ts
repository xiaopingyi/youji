/* 浅色 / 深色 / 跟随系统，以及可切换的配色方案。 */
import { useEffect, useState } from 'react'

import { DEFAULT_PALETTE, isPaletteId, type PaletteId } from './palettes'

export type ThemeMode = 'light' | 'dark' | 'system'
export type ResolvedTheme = 'light' | 'dark'

const STORAGE_KEY = 'ops-agent.theme'
const PALETTE_KEY = 'ops-agent.palette'
const QUERY = '(prefers-color-scheme: dark)'

function readMode(): ThemeMode {
  if (typeof window === 'undefined') return 'light'
  const value = window.localStorage.getItem(STORAGE_KEY)
  return value === 'dark' || value === 'system' ? value : 'light'
}

function readPalette(): PaletteId {
  if (typeof window === 'undefined') return DEFAULT_PALETTE
  const value = window.localStorage.getItem(PALETTE_KEY)
  return isPaletteId(value) ? value : DEFAULT_PALETTE
}

export function useTheme() {
  const [mode, setMode] = useState<ThemeMode>(readMode)
  const [colorPalette, setColorPalette] = useState<PaletteId>(readPalette)
  const [systemDark, setSystemDark] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(QUERY).matches,
  )

  useEffect(() => {
    const media = window.matchMedia(QUERY)
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches)
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])

  const resolved: ResolvedTheme =
    mode === 'system' ? (systemDark ? 'dark' : 'light') : mode

  useEffect(() => {
    document.documentElement.dataset.theme = resolved
    window.localStorage.setItem(STORAGE_KEY, mode)
  }, [mode, resolved])

  /* 默认「石墨」不写属性：palettes.css 里没有它的覆盖块，直接吃基础 token */
  useEffect(() => {
    const root = document.documentElement
    if (colorPalette === DEFAULT_PALETTE) delete root.dataset.palette
    else root.dataset.palette = colorPalette
    window.localStorage.setItem(PALETTE_KEY, colorPalette)
  }, [colorPalette])

  return { mode, setMode, resolved, colorPalette, setColorPalette }
}
