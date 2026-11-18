import { z } from 'zod'

export const EVENT_KINDS = [
  'status',
  'tool_call',
  'tool_result',
  'assistant_thinking',
  'assistant_delta',
  'tool_output_delta',
  'agent_step',
  'plan_updated',
  'answer',
  'answer_retry',
  'answer_incomplete',
  'error',
  'approval_required',
  'approval_decided',
  'client_tool_required',
  'client_tool_result',
  'subagent_started',
  'subagent_finished',
  'context_usage',
  'context_compacting',
  'context_compacted',
  'budget_exceeded',
  'limit_reached',
  'user_injection',
] as const

export type EventKind = (typeof EVENT_KINDS)[number]
export const EventKindSchema = z.enum(EVENT_KINDS)

export const RUN_STATUSES = [
  'queued',
  'running',
  'waiting_approval',
  'waiting_client_tool',
  'succeeded',
  'failed',
  'cancelled',
] as const

export type RunStatus = (typeof RUN_STATUSES)[number]
export const RunStatusSchema = z.enum(RUN_STATUSES)

export const TERMINAL_RUN_STATUSES = ['succeeded', 'failed', 'cancelled'] as const
export const ACTIVE_RUN_STATUSES = ['running', 'waiting_approval', 'waiting_client_tool'] as const

export const PERMISSION_MODES = ['always_ask', 'auto', 'full'] as const
export type PermissionMode = (typeof PERMISSION_MODES)[number]
export const PermissionModeSchema = z.enum(PERMISSION_MODES)

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
export type HttpMethod = (typeof HTTP_METHODS)[number]

export interface RouteContract {
  method: HttpMethod
  path: string
  handlers: string[]
}

export interface ToolContract {
  name: string
  description?: string
  source?: string
  domain?: string
  tags?: string[]
  read_only?: boolean
  destructive?: boolean
  version?: string
  defer_loading?: boolean
  required_mode?: PermissionMode
  executor?: 'server' | 'client'
  file?: string
}

export const ApiErrorSchema = z.object({
  detail: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
})
export type ApiError = z.infer<typeof ApiErrorSchema>

export interface RunEventEnvelope {
  seq: number
  kind: EventKind
  payload: Record<string, unknown>
}

export function isTerminalRunStatus(status: string): boolean {
  return (TERMINAL_RUN_STATUSES as readonly string[]).includes(status)
}
