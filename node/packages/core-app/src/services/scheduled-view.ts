import {
  getAgent,
  getRun,
  getWorkspace,
  listNotificationChannels,
  type OpsDatabase,
  type RunRow,
  type ScheduledTaskRow,
} from '@ops-agent/core-db'

import { redactText } from './redaction'

/** Python `_iso`：SQLite 的 UTC 字符串转带 +00:00 的 ISO。 */
function iso(value: string | null | undefined): string | null {
  if (!value) return null
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)) {
    return `${value.replace(' ', 'T')}+00:00`
  }
  return value
}

export interface ScheduledRunView {
  id: string
  session_id: string
  status: string
  answer: string | null
  error: string | null
  created_at: string | null
  finished_at: string | null
}

export function scheduledRunView(run: RunRow): ScheduledRunView {
  return {
    id: run.id,
    session_id: run.sessionId,
    status: run.status,
    answer: run.answer ? redactText(run.answer).slice(0, 600) : null,
    error: run.error ? redactText(run.error) : null,
    created_at: iso(run.createdAt),
    finished_at: iso(run.finishedAt),
  }
}

export interface ScheduledTaskView {
  id: string
  name: string
  prompt: string
  cron_expression: string
  agent_id: string | null
  agent_name: string | null
  agent_version_id: string | null
  workspace_id: string | null
  workspace_name: string | null
  project_alias: string | null
  notification_channel_ids: string[]
  notification_channel_names: string[]
  enabled: boolean
  last_run_id: string | null
  last_run_at: string | null
  last_status: string | null
  last_error: string | null
  last_finished_at: string | null
  next_run_at: string | null
  last_run: ScheduledRunView | null
  created_at: string | null
  updated_at: string | null
}

export function scheduledTaskView(db: OpsDatabase, row: ScheduledTaskRow): ScheduledTaskView {
  const lastRun = row.lastRunId ? getRun(db, row.lastRunId) : null
  const workspace = row.workspaceId ? getWorkspace(db, row.workspaceId) : null
  const agent = row.agentId ? getAgent(db, row.agentId) : null
  const channelNames = new Map(
    listNotificationChannels(db).map((channel) => [channel.id, channel.name]),
  )
  const channelIds = (row.notificationChannelIds as string[] | null) ?? []
  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    cron_expression: row.cronExpression,
    agent_id: row.agentId,
    agent_name: agent?.name ?? null,
    agent_version_id: row.agentVersionId,
    workspace_id: row.workspaceId,
    workspace_name: workspace?.name ?? null,
    project_alias: row.projectAlias,
    notification_channel_ids: channelIds,
    notification_channel_names: channelIds
      .map((id) => channelNames.get(id))
      .filter((name): name is string => Boolean(name)),
    enabled: row.enabled,
    last_run_id: row.lastRunId,
    last_run_at: iso(row.lastRunAt),
    last_status: row.lastStatus,
    last_error: row.lastError ? redactText(row.lastError) : null,
    last_finished_at: iso(row.lastFinishedAt),
    next_run_at: iso(row.nextRunAt),
    last_run: lastRun ? scheduledRunView(lastRun) : null,
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  }
}
