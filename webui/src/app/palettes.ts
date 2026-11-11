/* 配色方案注册表。
 * 颜色的唯一真源是 styles/palettes.css（含 tokens-sidebar.css / dark.css 里的默认「石墨」套）；
 * 这里只登记 id/名称/说明和色板预览，以及把 CSS 变量喂给 antd ConfigProvider。
 */
import { useEffect, useState } from 'react'

export type PaletteId = 'graphite' | 'pine' | 'ink' | 'iris' | 'paper' | 'mono'

export interface PaletteMeta {
  id: PaletteId
  label: string
  hint: string
  /* 仅用于设置页/侧栏的色板预览：[页面底, 卡片, 主操作色, 文字] */
  preview: { light: [string, string, string, string]; dark: [string, string, string, string] }
}

export const PALETTES: PaletteMeta[] = [
  {
    id: 'graphite',
    label: '石墨',
    hint: '冷灰中性 + 蓝紫主操作，系统默认',
    preview: {
      light: ['#f2f2f3', '#ffffff', '#4f6bff', '#1f2329'],
      dark: ['#141416', '#1e1e22', '#6b82ff', '#ececef'],
    },
  },
  {
    id: 'pine',
    label: '松绿',
    hint: '白纸底 + 深绿主操作，与官网一致',
    preview: {
      light: ['#f7f8f5', '#ffffff', '#0d6b4f', '#101410'],
      dark: ['#0f1412', '#171d19', '#58b894', '#e8eee9'],
    },
  },
  {
    id: 'ink',
    label: '黛蓝',
    hint: '蓝灰中性 + 深靛主操作，长时间读代码不刺眼',
    preview: {
      light: ['#eef1f6', '#ffffff', '#2a52c4', '#1b2230'],
      dark: ['#10141c', '#191e28', '#5b7cf0', '#e9ecf2'],
    },
  },
  {
    id: 'iris',
    label: '紫罗兰',
    hint: '紫灰中性 + 紫主操作，与青/绿状态色分得最开',
    preview: {
      light: ['#f2f1f5', '#ffffff', '#6a4ae0', '#201f28'],
      dark: ['#141218', '#1d1b22', '#9b7cf5', '#eceaf1'],
    },
  },
  {
    id: 'paper',
    label: '暖纸',
    hint: '米色暖中性 + 陶土主操作，警告色已改芥末黄避免混淆',
    preview: {
      light: ['#f4f1ea', '#fffdf8', '#b45a2b', '#26211a'],
      dark: ['#16130e', '#1f1b15', '#e0854a', '#f0ece4'],
    },
  },
  {
    id: 'mono',
    label: '素黑',
    hint: '纯灰阶，选中与主操作靠深浅不靠色相',
    preview: {
      light: ['#f2f2f2', '#ffffff', '#2b2f36', '#1d1e21'],
      dark: ['#131315', '#1d1d20', '#c9cbd2', '#ececee'],
    },
  },
]

export const DEFAULT_PALETTE: PaletteId = 'graphite'

export function isPaletteId(value: unknown): value is PaletteId {
  return PALETTES.some((palette) => palette.id === value)
}

/* antd 需要的种子值：全部从 CSS 变量取，避免和 palettes.css 各写一份。 */
export interface ThemeTokens {
  accent: string
  accentHover: string
  accentActive: string
  accentLink: string
  canvas: string
  surface: string
  bgLayout: string
  bgElevated: string
  text: string
  textSecondary: string
  textTertiary: string
  border: string
  borderSoft: string
  fillTertiary: string
  selectedBg: string
  focusShadow: string
}

const VAR_NAMES: Record<keyof ThemeTokens, string> = {
  accent: '--accent',
  accentHover: '--accent-hover',
  accentActive: '--accent-active',
  accentLink: '--accent-link',
  canvas: '--canvas',
  surface: '--surface',
  bgLayout: '--antd-bg-layout',
  bgElevated: '--antd-bg-elevated',
  text: '--text',
  textSecondary: '--antd-text-secondary',
  textTertiary: '--antd-text-tertiary',
  border: '--antd-border',
  borderSoft: '--antd-border-soft',
  fillTertiary: '--antd-fill-tertiary',
  selectedBg: '--antd-selected-bg',
  focusShadow: '--antd-focus-shadow',
}

const FALLBACK: ThemeTokens = {
  accent: '#4f6bff',
  accentHover: '#3f59e8',
  accentActive: '#3348cf',
  accentLink: '#4f6bff',
  canvas: '#f2f2f3',
  surface: '#ffffff',
  bgLayout: '#f7f7f8',
  bgElevated: '#ffffff',
  text: '#1f2329',
  textSecondary: '#43464b',
  textTertiary: '#a1a1a6',
  border: '#ececef',
  borderSoft: '#f2f2f4',
  fillTertiary: '#f2f2f4',
  selectedBg: '#ececef',
  focusShadow: '0 0 0 3px rgba(16, 24, 40, 0.05)',
}

export function readThemeTokens(): ThemeTokens {
  if (typeof document === 'undefined') return FALLBACK
  const styles = getComputedStyle(document.documentElement)
  const tokens = { ...FALLBACK }
  for (const key of Object.keys(VAR_NAMES) as (keyof ThemeTokens)[]) {
    const value = styles.getPropertyValue(VAR_NAMES[key]).trim()
    if (value) tokens[key] = value
  }
  return tokens
}

/* data-theme / data-palette 变更后要等一帧，样式才真正落到 :root 上 */
export function useThemeTokens(deps: unknown[]) {
  const [tokens, setTokens] = useState<ThemeTokens>(readThemeTokens)
  useEffect(() => {
    const frame = requestAnimationFrame(() => setTokens(readThemeTokens()))
    return () => cancelAnimationFrame(frame)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  return tokens
}
