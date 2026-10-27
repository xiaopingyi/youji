import { Segmented, Tag } from 'antd'
import {
  BgColorsOutlined,
  BorderOutlined,
  DesktopOutlined,
  GlobalOutlined,
} from '@ant-design/icons'

import type { ThemeMode } from '../../app/useTheme'
import { SettingsList, SettingsPanel, SettingsRow } from './shared'

const THEME_LABELS: Record<ThemeMode, string> = {
  light: '浅色',
  dark: '深色',
  system: '跟随系统',
}

export function AppearanceSection({
  themeMode,
  onThemeModeChange,
}: {
  themeMode: ThemeMode
  onThemeModeChange: (mode: ThemeMode) => void
}) {
  return (
    <div className="settings-section-stack">
      <SettingsPanel
        icon={<BgColorsOutlined />}
        title="外观"
        description="主题切换会立即生效并保存在本机；跟随系统会随操作系统的深色模式自动切换。"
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