import { useState } from 'react'
import { Segmented, Select, Slider, Tag } from 'antd'
import {
  BgColorsOutlined,
  BorderOutlined,
  ColumnWidthOutlined,
  DesktopOutlined,
  EnterOutlined,
  FontColorsOutlined,
  FontSizeOutlined,
  GlobalOutlined,
  HighlightOutlined,
  MenuOutlined,
} from '@ant-design/icons'

import {
  CONTENT_FONT_METRICS,
  DISPLAY_PREF_LIMITS,
  type DisplayPrefs,
  useDisplayPrefs,
} from '../../app/displayPrefs'
import {
  getInputWhileRunning,
  setInputWhileRunning,
  type InputWhileRunning,
} from '../../app/inputPrefs'
import { PALETTES, type PaletteId } from '../../app/palettes'
import type { ResolvedTheme, ThemeMode } from '../../app/useTheme'
import { SettingsList, SettingsPanel, SettingsRow } from './shared'

const THEME_LABELS: Record<ThemeMode, string> = {
  light: '浅色',
  dark: '深色',
  system: '跟随系统',
}

/* 配色有 6 个色板，放不进右对齐的 control 列，所以单独占一块：说明 + 色板条 */
function PaletteBlock({
  themeResolved,
  colorPalette,
  onColorPaletteChange,
}: {
  themeResolved: ResolvedTheme
  colorPalette: PaletteId
  onColorPaletteChange: (palette: PaletteId) => void
}) {
  const active =
    PALETTES.find((palette) => palette.id === colorPalette) ?? PALETTES[0]
  return (
    <div className="settings-palette-block">
      <div className="settings-palette-head">
        <span className="settings-row-icon">
          <HighlightOutlined />
        </span>
        <div className="settings-palette-heading">
          <div className="settings-row-title">配色</div>
          <div className="settings-row-desc">
            当前「{active.label}」· {active.hint}
          </div>
        </div>
      </div>
      <div className="palette-picker" role="radiogroup" aria-label="配色方案">
        {PALETTES.map((palette) => {
          const [canvas, surface, accent] = palette.preview[themeResolved]
          const selected = palette.id === colorPalette
          return (
            <button
              key={palette.id}
              type="button"
              role="radio"
              aria-checked={selected}
              className={`palette-option${selected ? ' is-selected' : ''}`}
              title={`${palette.label} · ${palette.hint}`}
              onClick={() => onColorPaletteChange(palette.id)}
            >
              <span className="palette-swatch" aria-hidden="true">
                <i style={{ background: canvas }} />
                <i style={{ background: surface }} />
                <i style={{ background: accent }} />
              </span>
              <span className="palette-option-label">{palette.label}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function AppearanceSection({
  themeMode,
  onThemeModeChange,
  themeResolved,
  colorPalette,
  onColorPaletteChange,
}: {
  themeMode: ThemeMode
  onThemeModeChange: (mode: ThemeMode) => void
  themeResolved: ResolvedTheme
  colorPalette: PaletteId
  onColorPaletteChange: (palette: PaletteId) => void
}) {
  const { prefs, update } = useDisplayPrefs()
  const [inputWhileRunning, setInputWhileRunningState] =
    useState<InputWhileRunning>(getInputWhileRunning)
  return (
    <div className="settings-section-stack">
      <SettingsPanel
        icon={<BgColorsOutlined />}
        title="外观"
        description="主题与配色切换会立即生效并保存在本机；跟随系统会随操作系统的深色模式自动切换。"
        extra={<Tag>{THEME_LABELS[themeMode]}</Tag>}
      >
        <SettingsList>
          <SettingsRow
            icon={<BgColorsOutlined />}
            title="主题"
            control={
              <Segmented
                value={themeMode}
                onChange={(value) => onThemeModeChange(value as ThemeMode)}
                options={[
                  { label: '浅色', value: 'light' },
                  { label: '深色', value: 'dark' },
                  { label: '跟随系统', value: 'system' },
                ]}
              />
            }
          />
          <PaletteBlock
            themeResolved={themeResolved}
            colorPalette={colorPalette}
            onColorPaletteChange={onColorPaletteChange}
          />
          <SettingsRow
            icon={<FontSizeOutlined />}
            title="内容字号"
            description="对话正文和输入框的字号；行距随字号一起调整"
            control={
              <Segmented
                value={prefs.contentFontSize}
                onChange={(value) =>
                  update({
                    contentFontSize: value as DisplayPrefs['contentFontSize'],
                  })
                }
                options={(
                  Object.keys(CONTENT_FONT_METRICS) as Array<
                    keyof typeof CONTENT_FONT_METRICS
                  >
                ).map((key) => ({
                  value: key,
                  label: CONTENT_FONT_METRICS[key].label,
                }))}
              />
            }
          />
          <SettingsRow
            icon={<FontColorsOutlined />}
            title="字体风格"
            description="对话内容使用无衬线或衬线字体"
            control={
              <Segmented
                value={prefs.contentFontStyle}
                onChange={(value) =>
                  update({
                    contentFontStyle: value as DisplayPrefs['contentFontStyle'],
                  })
                }
                options={[
                  { label: '无衬线', value: 'sans' },
                  { label: '衬线', value: 'serif' },
                ]}
              />
            }
          />
          <SettingsRow
            icon={<MenuOutlined />}
            title="菜单字号"
            description="左侧导航与功能菜单的字号"
            control={
              <div className="settings-slider">
                <Slider
                  min={DISPLAY_PREF_LIMITS.sidebarFontSize.min}
                  max={DISPLAY_PREF_LIMITS.sidebarFontSize.max}
                  step={DISPLAY_PREF_LIMITS.sidebarFontSize.step}
                  value={prefs.sidebarFontSize}
                  onChange={(value) => update({ sidebarFontSize: value })}
                />
                <span className="settings-row-value">
                  {prefs.sidebarFontSize}px
                </span>
              </div>
            }
          />
          <SettingsRow
            icon={<ColumnWidthOutlined />}
            title="内容宽度"
            description="对话区最大宽度，宽屏下更易阅读"
            control={
              <div className="settings-slider">
                <Slider
                  min={DISPLAY_PREF_LIMITS.contentWidth.min}
                  max={DISPLAY_PREF_LIMITS.contentWidth.max}
                  step={DISPLAY_PREF_LIMITS.contentWidth.step}
                  value={prefs.contentWidth}
                  onChange={(value) => update({ contentWidth: value })}
                />
                <span className="settings-row-value">
                  {prefs.contentWidth}px
                </span>
              </div>
            }
          />
          <SettingsRow
            icon={<EnterOutlined />}
            title="运行中发送"
            description="任务执行时按 Enter 的默认行为；⌘/Ctrl+Enter 始终直接插话。"
            control={
              <Select
                aria-label="运行中发送"
                value={inputWhileRunning}
                style={{ width: 160 }}
                options={[
                  { value: 'queue', label: '排队等待' },
                  { value: 'interject', label: '直接插话' },
                ]}
                onChange={(value: InputWhileRunning) => {
                  setInputWhileRunningState(value)
                  setInputWhileRunning(value)
                }}
              />
            }
          />
          <SettingsRow
            icon={<GlobalOutlined />}
            title="语言"
            control={<span className="settings-row-value">简体中文</span>}
          />
          <SettingsRow
            icon={<DesktopOutlined />}
            title="布局密度"
            control={<span className="settings-row-value">桌面端舒适</span>}
          />
          <SettingsRow
            icon={<BorderOutlined />}
            title="圆角"
            control={<span className="settings-row-value">8px</span>}
          />
        </SettingsList>
      </SettingsPanel>
    </div>
  )
}