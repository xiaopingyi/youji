import type { RunEventInfo, RunInfo } from './api'
import { ACTIVE_STATUSES } from './status'

export const UPDATE_PLAN_TOOL = 'update_plan'

export type RunPlanStatus = 'pending' | 'in_progress' | 'completed'

export interface RunPlanItem {
  id: string
  title: string
  status: RunPlanStatus
}

export interface RunPlan {
  items: RunPlanItem[]
  source: 'model' | 'steps'
  active: boolean
}

function normalizeStatus(value: unknown): RunPlanStatus {
  const status = String(value || '')
  if (status === 'in_progress' || status === 'completed') return status
  return 'pending'
}

function normalizeItems(raw: unknown): RunPlanItem[] {
  if (!Array.isArray(raw)) return []
  const items: RunPlanItem[] = []
  raw.slice(0, 8).forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') return
    const record = entry as Record<string, unknown>
    const title = String(record.title || '').trim()
    if (!title) return
    items.push({
      id: String(record.id || `item-${index + 1}`),
      title: title.slice(0, 200),
      status: normalizeStatus(record.status),
    })
  })
  return items
}

export function buildRunPlan(
  events: RunEventInfo[],
  run: RunInfo | null,
): RunPlan | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.kind !== 'plan_updated') continue
    let items = normalizeItems(event.payload.items)
    if (items.length === 0) break
    if (run?.status === 'succeeded') {
      items = items.map((item) =>
        item.status === 'in_progress' ? { ...item, status: 'completed' } : item,
      )
    }
    return { items, source: 'model', active: Boolean(run && ACTIVE_STATUSES.has(run.status)) }
  }
  // 没有模型给出的计划就不显示，避免把工具调用冒充成计划步骤
  return null
}
