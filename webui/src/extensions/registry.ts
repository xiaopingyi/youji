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
  group_name?: string | null
}

export interface ResourceOption {
  value: string
  label: string
  /** 归入哪个分组标题；为空表示平铺在最前面（如「全部环境」） */
  group?: string | null
}

export interface ResourceOptionGroup {
  label: string
  options: { value: string; label: string }[]
}

/**
 * 把带 group 的扁平淡选项转成 antd Select 的分组结构：
 * 无分组的项平铺在前，分组按首次出现的顺序排在后面。
 */
export function groupResourceOptions(
  list: ResourceOption[],
): Array<{ value: string; label: string } | ResourceOptionGroup> {
  const flat: { value: string; label: string }[] = []
  const groups = new Map<string, { value: string; label: string }[]>()
  for (const item of list) {
    const leaf = { value: item.value, label: item.label }
    if (!item.group) {
      flat.push(leaf)
      continue
    }
    const bucket = groups.get(item.group)
    if (bucket) bucket.push(leaf)
    else groups.set(item.group, [leaf])
  }
  return [
    ...flat,
    ...Array.from(groups, ([label, options]) => ({ label, options })),
  ]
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
  'proxy',
  'approval',
  'knowledge',
  'local',
  'monitor',
  'devices',
  'remote',
  'remote-access',
  'appearance',
  'advanced',
])

export function registerUiExtension(extension: UiExtension): void {
  registry.set(extension.id, extension)
}

export function uiExtensions(): UiExtension[] {
  return Array.from(registry.values())
}

/** 远程模式下隐藏的本机专属设置分组：目录授权与桌面应用打开方式。 */
export const REMOTE_HIDDEN_SECTIONS = new Set(['local', 'external'])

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

export function isSettingsSectionAvailable(
  section: string,
  enabledIds: Set<string> | null,
  remote: boolean,
): boolean {
  if (remote && REMOTE_HIDDEN_SECTIONS.has(section)) return false
  return isSettingsSectionEnabled(section, enabledIds)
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
