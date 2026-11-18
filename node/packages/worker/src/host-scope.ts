/**
 * 会话级服务器选择范围：composer 的服务器选择器写入 sessions.project_aliases。
 * 选中主机后，访问其他主机必须单独审批；未选中表示「全部环境」，保持原有策略。
 */

export interface HostTargetLike {
  id: string
  alias: string
  address?: string | null
}

export function selectedHostScopes(aliases: readonly string[] | null | undefined): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const alias of aliases ?? []) {
    const value = String(alias ?? '').trim()
    if (!value) continue
    const key = value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(value)
  }
  return result
}

/** 返回 true 表示请求主机不在会话选择范围内。空选择或空主机不拦截。 */
export function hostOutsideSelection(
  selected: readonly string[],
  targets: readonly HostTargetLike[],
  host: string,
): boolean {
  const requested = host.trim().toLowerCase()
  if (selected.length === 0 || !requested) return false
  const allowed = new Set<string>()
  for (const alias of selected) {
    const key = alias.toLowerCase()
    allowed.add(key)
    for (const target of targets) {
      if (target.alias.toLowerCase() !== key) continue
      allowed.add(target.id.toLowerCase())
      if (target.address?.trim()) allowed.add(target.address.trim().toLowerCase())
    }
  }
  return !allowed.has(requested)
}
