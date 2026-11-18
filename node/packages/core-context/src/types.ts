export interface ProjectedMessage {
  id: number
  role: string
  content: string
  attachment_ids: string[]
  run_id: string | null
  created_at: string | null
}

export interface SessionEventLike {
  id: number
  session_id: string
  run_id: string | null
  kind: string
  role: string
  content: string
  call_id?: string | null
  tool_name?: string | null
  payload?: Record<string, unknown> | null
  created_at?: string | null
}
