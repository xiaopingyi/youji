import { request } from './client'
import type { AccessNodeInfo, AccessNodePayload, CommandPolicyObservability, CommandPolicyPayload, CommandPolicyRuleInfo, CommandPolicyRulePayload, CommandPolicyTestResult, ConnectSessionSpec, ConnectionGroupInfo, ConnectionLinkInfo, ConnectionLinkPayload, ExternalToolAction, ExternalToolAvailability, ExternalToolCategory, ExternalToolDefinition, ExternalToolLaunchResult, ExternalToolPreset, ExternalToolsConfig, InteractionProfileInfo, InteractionProfilePayload, InteractionRecording, InteractionRecordingStart, OtpCredentialInfo, OtpCredentialPayload, OtpImportResult, ServerTargetInfo, ServerTargetPayload, ServerTestBatchResult, ServerTestResult, SshConfigHostList, SshConfigImportResult } from './types'

export const opsApi = {
    getExternalToolsConfig: () =>
    request<ExternalToolsConfig>('/api/external-tools/config'),
    selectExternalToolPath: () =>
    request<{ path: string | null }>('/api/external-tools/select-path', {
      method: 'POST',
    }),
    listExternalToolPresets: () =>
    request<{
      presets: ExternalToolPreset[]
      availability: ExternalToolAvailability
    }>('/api/external-tools/presets'),
    saveExternalToolsConfig: (payload: {
    tools: ExternalToolDefinition[]
    defaults: Record<ExternalToolCategory, string>
  }) =>
    request<ExternalToolsConfig>('/api/external-tools/config', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    launchExternalTool: (payload: {
    action: ExternalToolAction
    workspace_id?: string
    folder_index?: number
    server_target_id?: string
    environment_alias?: string
    dry_run?: boolean
  }) =>
    request<ExternalToolLaunchResult>('/api/external-tools/launch', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    getCommandPolicy: () => request<CommandPolicyPayload>('/api/settings/command-policy'),
    getCommandPolicyObservability: (days = 7) =>
    request<CommandPolicyObservability>(
      `/api/settings/command-policy/observability?days=${days}`,
    ),
    updateCommandPolicyEnforcement: (payload: {
    enforcement?: 'enforce' | 'observe'
    strict?: boolean
    enabled?: boolean
  }) =>
    request<{ revision: number; enforcement: 'enforce' | 'observe'; strict: boolean; enabled: boolean }>(
      '/api/settings/command-policy/enforcement',
      { method: 'PATCH', body: JSON.stringify(payload) },
    ),
    createCommandPolicyRule: (payload: CommandPolicyRulePayload) =>
    request<CommandPolicyRuleInfo>('/api/settings/command-policy/rules', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateCommandPolicyRule: (ruleId: string, payload: Partial<CommandPolicyRulePayload>) =>
    request<CommandPolicyRuleInfo>(
      `/api/settings/command-policy/rules/${encodeURIComponent(ruleId)}`,
      { method: 'PATCH', body: JSON.stringify(payload) },
    ),
    toggleCommandPolicyRule: (ruleId: string, enabled: boolean) =>
    request<CommandPolicyRuleInfo>(
      `/api/settings/command-policy/rules/${encodeURIComponent(ruleId)}/toggle?enabled=${enabled}`,
      { method: 'POST' },
    ),
    deleteCommandPolicyRule: (ruleId: string) =>
    request<{ deleted: boolean }>(
      `/api/settings/command-policy/rules/${encodeURIComponent(ruleId)}`,
      { method: 'DELETE' },
    ),
    testCommandPolicy: (payload: {
    command?: string
    host?: string | null
    service?: string | null
    arguments?: Record<string, unknown>
    tool?: string
    mode?: 'full' | 'auto' | 'always_ask'
    unattended?: boolean
  }) =>
    request<CommandPolicyTestResult>('/api/settings/command-policy/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    listServerTargets: () => request<ServerTargetInfo[]>('/api/settings/servers'),
    createServerTarget: (payload: ServerTargetPayload) =>
    request<ServerTargetInfo>('/api/settings/servers', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateServerTarget: (targetId: string, payload: Partial<ServerTargetPayload>) =>
    request<ServerTargetInfo>(`/api/settings/servers/${targetId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    deleteServerTarget: (targetId: string) =>
    request<{ id: string; deleted: boolean }>(`/api/settings/servers/${targetId}`, {
      method: 'DELETE',
    }),
    listOtpCredentials: (includeCode = false) =>
    request<OtpCredentialInfo[]>(
      `/api/settings/otp-credentials?include_code=${includeCode}`,
    ),
    createOtpCredential: (payload: OtpCredentialPayload) =>
    request<OtpCredentialInfo>('/api/settings/otp-credentials', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateOtpCredential: (
    credentialId: string,
    payload: Partial<OtpCredentialPayload>,
  ) =>
    request<OtpCredentialInfo>(
      `/api/settings/otp-credentials/${credentialId}`,
      { method: 'PUT', body: JSON.stringify(payload) },
    ),
    deleteOtpCredential: (credentialId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/settings/otp-credentials/${credentialId}`,
      { method: 'DELETE' },
    ),
    getOtpCode: (credentialId: string) =>
    request<{ id: string; code: string; remaining_seconds: number; period: number }>(
      `/api/settings/otp-credentials/${credentialId}/code`,
    ),
    importOtpCredentials: (uris: string[]) =>
    request<OtpImportResult>('/api/settings/otp-credentials/import', {
      method: 'POST',
      body: JSON.stringify({ uris }),
    }),
    importOtpBackup: (data: Record<string, unknown>, password: string) =>
    request<OtpImportResult>('/api/settings/otp-credentials/import-backup', {
      method: 'POST',
      body: JSON.stringify({ data, password }),
    }),
    exportOtpUri: (credentialId: string) =>
    request<{ uri: string }>(
      `/api/settings/otp-credentials/${credentialId}/uri`,
    ),
    testServerTarget: (targetId: string) =>
    request<ServerTestResult>(`/api/settings/servers/${targetId}/test`, {
      method: 'POST',
    }),
    testAllServerTargets: () =>
    request<ServerTestBatchResult>('/api/settings/servers/test-all', {
      method: 'POST',
    }),
    connectServerTarget: (
    targetId: string,
    options?: { launch?: boolean; linkId?: string | null },
  ) =>
    request<ConnectSessionSpec>(`/api/settings/servers/${targetId}/connect`, {
      method: 'POST',
      body: JSON.stringify({
        launch: options?.launch ?? true,
        link_id: options?.linkId ?? null,
      }),
    }),
    startInteractionRecording: (targetId: string, options?: { launch?: boolean }) =>
    request<InteractionRecordingStart>(
      `/api/settings/servers/${targetId}/recordings`,
      {
        method: 'POST',
        body: JSON.stringify({ launch: options?.launch ?? true }),
      },
    ),
    getInteractionRecording: (recordingId: string) =>
    request<InteractionRecording>(
      `/api/settings/interaction-recordings/${recordingId}`,
    ),
    listInteractionProfiles: () =>
    request<InteractionProfileInfo[]>('/api/settings/interaction-profiles'),
    createInteractionProfile: (payload: InteractionProfilePayload) =>
    request<InteractionProfileInfo>('/api/settings/interaction-profiles', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateInteractionProfile: (
    profileId: string,
    payload: Partial<InteractionProfilePayload>,
  ) =>
    request<InteractionProfileInfo>(
      `/api/settings/interaction-profiles/${profileId}`,
      { method: 'PUT', body: JSON.stringify(payload) },
    ),
    deleteInteractionProfile: (profileId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/settings/interaction-profiles/${profileId}`,
      { method: 'DELETE' },
    ),
    listSshConfigHosts: () =>
    request<SshConfigHostList>('/api/settings/ssh-config/hosts'),
    importSshConfig: (aliases: string[], groupName?: string | null) =>
    request<SshConfigImportResult>('/api/settings/ssh-config/import', {
      method: 'POST',
      body: JSON.stringify({
        aliases,
        group_name: groupName ?? null,
      }),
    }),
    listAccessNodes: () => request<AccessNodeInfo[]>('/api/settings/access-nodes'),
    createAccessNode: (payload: AccessNodePayload) =>
    request<AccessNodeInfo>('/api/settings/access-nodes', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateAccessNode: (nodeId: string, payload: Partial<AccessNodePayload>) =>
    request<AccessNodeInfo>(`/api/settings/access-nodes/${nodeId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    deleteAccessNode: (nodeId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/settings/access-nodes/${nodeId}`,
      { method: 'DELETE' },
    ),
    listConnections: () =>
    request<ConnectionLinkInfo[]>('/api/settings/connections'),
    createConnection: (payload: ConnectionLinkPayload) =>
    request<ConnectionLinkInfo>('/api/settings/connections', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateConnection: (
    linkId: string,
    payload: Partial<ConnectionLinkPayload>,
  ) =>
    request<ConnectionLinkInfo>(`/api/settings/connections/${linkId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    deleteConnection: (linkId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/settings/connections/${linkId}`,
      { method: 'DELETE' },
    ),
    testConnection: (linkId: string) =>
    request<ServerTestResult>(`/api/settings/connections/${linkId}/test`, {
      method: 'POST',
    }),
    listConnectionGroups: () =>
    request<ConnectionGroupInfo[]>('/api/settings/connection-groups'),
    renameConnectionGroup: (fromName: string, toName: string) =>
    request<{
      from_name: string
      to_name: string
      updated: number
      groups: ConnectionGroupInfo[]
    }>('/api/settings/connection-groups/rename', {
      method: 'POST',
      body: JSON.stringify({ from_name: fromName, to_name: toName }),
    }),
    deleteConnectionGroup: (name: string) =>
    request<{
      name: string
      updated: number
      groups: ConnectionGroupInfo[]
    }>('/api/settings/connection-groups/delete', {
      method: 'POST',
      body: JSON.stringify({ name }),
    })
}
