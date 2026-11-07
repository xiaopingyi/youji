import { request } from './client'
import type { WorkspaceBrowseInfo, WorkspaceInfo, WorkspacePayload } from './types'

export const workspaceApi = {
    listWorkspaces: () => request<WorkspaceInfo[]>('/api/workspaces'),
    browseWorkspaceFolders: (path?: string) =>
    request<WorkspaceBrowseInfo>(
      `/api/workspaces/browse${path ? `?path=${encodeURIComponent(path)}` : ''}`,
    ),
    pickWorkspaceFolders: () =>
    request<{ paths: string[] }>('/api/workspaces/browse-native', {
      method: 'POST',
    }),
    createWorkspace: (payload: WorkspacePayload) =>
    request<WorkspaceInfo>('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateWorkspace: (workspaceId: string, payload: Partial<WorkspacePayload>) =>
    request<WorkspaceInfo>(`/api/workspaces/${workspaceId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    reorderWorkspaces: (ids: string[]) =>
    request<WorkspaceInfo[]>('/api/workspaces/reorder', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }),
    deleteWorkspace: (workspaceId: string) =>
    request<{ id: string; archived: boolean; deleted: boolean; workspace: WorkspaceInfo }>(
      `/api/workspaces/${workspaceId}`,
      { method: 'DELETE' },
    ),
    restoreWorkspace: (workspaceId: string) =>
    request<WorkspaceInfo>(`/api/workspaces/${workspaceId}/restore`, {
      method: 'POST',
    })
}
