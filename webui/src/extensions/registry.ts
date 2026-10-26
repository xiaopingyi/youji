/**
 * 前端扩展注册表：领域包声明自己的设置分组与工具显示名。
 * 后端 /api/extensions 决定哪些包处于启用状态，这里是它们的 UI 元数据。
 */

export interface UiExtension {
  id: string
  displayName: string
  settingsSections: string[]
  toolLabels: Record<string, string>
}

export interface UiNavEntry {
  id: string
  extensionId: string
  label: string
  settingsSection?: string
  page?: 'ops'
}

export interface ResourceItem {
  alias: string
  name?: string | null
  enabled?: boolean
  jump_only?: boolean
}

export interface ResourceOption {
  value: string
  label: string
}

export interface ResourcePicker {
  extensionId: string
  kind: string
  label: string
  options(resources: ResourceItem[], current?: string | null): ResourceOption[]
}

const registry = new Map<string, UiExtension>()
const navRegistry: UiNavEntry[] = []
const pickerRegistry = new Map<string, ResourcePicker>()

/** 由 core 提供的设置分组；不属于任何领域包。 */
export const CORE_SETTINGS_SECTIONS = new Set([
  'model',
  'mcp',
  'custom',
  'defaults',
  'approval',
  'knowledge',
  'monitor',
  'appearance',
  'advanced',
])

export function registerUiExtension(extension: UiExtension): void {
  registry.set(extension.id, extension)
}

export function uiExtensions(): UiExtension[] {
  return Array.from(registry.values())
}

export function isSettingsSectionEnabled(
  section: string,
  enabledIds: Set<string> | null,
): boolean {
  if (enabledIds === null) return true
  if (CORE_SETTINGS_SECTIONS.has(section)) return true
  return uiExtensions().some(
    (extension) =>
      enabledIds.has(extension.id) &&
      extension.settingsSections.includes(section),
  )
}

export function toolDisplayName(name: string): string {
  for (const extension of registry.values()) {
    const label = extension.toolLabels[name]
    if (label) return label
  }
  return name
}

export function registerNavEntry(entry: UiNavEntry): void {
  if (!navRegistry.some((item) => item.id === entry.id)) {
    navRegistry.push(entry)
  }
}

export function navEntries(enabledIds: Set<string> | null): UiNavEntry[] {
  if (enabledIds === null) return [...navRegistry]
  return navRegistry.filter((entry) => enabledIds.has(entry.extensionId))
}

export function registerResourcePicker(picker: ResourcePicker): void {
  pickerRegistry.set(`${picker.extensionId}:${picker.kind}`, picker)
}

export function resourcePicker(
  kind: string,
  enabledIds: Set<string> | null,
): ResourcePicker | null {
  for (const picker of pickerRegistry.values()) {
    if (picker.kind !== kind) continue
    if (enabledIds !== null && !enabledIds.has(picker.extensionId)) continue
    return picker
  }
  return null
}
