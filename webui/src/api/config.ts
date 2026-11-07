import { request } from './client'

export interface ConfigPlanStep {
  seq: number
  op: string
  ref?: string
  title: string
  status: string
  error?: string
}

export interface ConfigPlanSecretRequest {
  key: string
  kind: string
  label: string
  target: string
}

export interface ConfigPlanInfo {
  id: string
  title: string
  status: string
  summary?: string
  steps: ConfigPlanStep[]
  missing: string[]
  conflicts: string[]
  warnings: string[]
  secret_requests: ConfigPlanSecretRequest[]
  plan_hash?: string
  result?: { steps?: Array<Record<string, unknown>> }
  error?: string
}

export const configApi = {
  listConfigPlans: () => request<ConfigPlanInfo[]>('/api/config-plans'),
  getConfigPlan: (planId: string) =>
    request<ConfigPlanInfo>(`/api/config-plans/${planId}`),
  saveConfigPlanSecrets: (planId: string, secrets: Record<string, string>) =>
    request<{ ok: boolean; saved: string[] }>(
      `/api/config-plans/${planId}/secrets`,
      {
        method: 'POST',
        body: JSON.stringify({ secrets }),
      },
    ),
}
