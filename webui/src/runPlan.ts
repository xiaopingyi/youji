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

function firstLine(value: string): string {
  const line = value
    .split('\n')
    .map((item) => item.trim())
    .find((item) => item.length > 0)
  const sentence = (line || '').split(/[。！？!?]/)[0]?.trim() || line || ''
  return sentence.slice(0, 120)
}

function stepsPlan(events: RunEventInfo[], run: RunInfo | null): RunPlan | null {
  const steps = events.filter((event) => event.kind === 'agent_step')
  if (steps.length === 0) return null
  const running = run ? ACTIVE_STATUSES.has(run.status) : false
  const lastSeq = steps[steps.length - 1].seq
  const items: RunPlanItem[] = []
  steps.forEach((event, index) => {
    const tools = Array.isArray(event.payload.tools)
      ? Array.from(
          new Set(
            event.payload.tools
              .map((item) => String(item))
              .filter((item) => item && item !== UPDATE_PLAN_TOOL),
          ),
        )
      : []
    const narration = firstLine(String(event.payload.narration || ''))
    if (!narration && tools.length === 0) return
    const title = narration || `执行 ${tools.join('、')}`
    items.push({
      id: `step-${event.seq}`,
      title: title || `步骤 ${index + 1}`,
      status: running && event.seq === lastSeq ? 'in_progress' : 'completed',
    })
  })
  return items.length > 0 ? { items, source: 'steps', active: running } : null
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
  return stepsPlan(events, run)
}
