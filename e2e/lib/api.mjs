/* API 助手：全部走隔离后端，带 token。 */

export const api = {
  createWorkspace(ctx, name, folders) {
    return ctx.request('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify({ name, folders, index_enabled: false, enabled: true }),
    });
  },
  createSession(ctx, body) {
    return ctx.request('/api/sessions', { method: 'POST', body: JSON.stringify(body) });
  },
  listSessions(ctx) {
    return ctx.request('/api/sessions');
  },
  sendRun(ctx, sessionId, question, extra = {}) {
    return ctx.request(`/api/sessions/${sessionId}/runs`, {
      method: 'POST',
      body: JSON.stringify({ question, ...extra }),
    });
  },
  getRun(ctx, runId) {
    return ctx.request(`/api/runs/${runId}`);
  },
  listApprovals(ctx, runId) {
    return ctx.request(`/api/runs/${runId}/approvals`);
  },
  decide(ctx, approvalId, decision = 'approved') {
    return ctx.request(`/api/approvals/${approvalId}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision, decided_by: 'e2e' }),
    });
  },
  history(ctx, runId) {
    return ctx.request(`/api/runs/${runId}/events/history`);
  },
  listRuns(ctx, sessionId) {
    return ctx.request(`/api/sessions/${sessionId}/runs`);
  },
  updateSession(ctx, sessionId, body) {
    return ctx.request(`/api/sessions/${sessionId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },
  taskState(ctx, sessionId) {
    return ctx.request(`/api/sessions/${sessionId}/task-state`);
  },
  sessionContext(ctx, sessionId) {
    return ctx.request(`/api/sessions/${sessionId}/context`);
  },
  compactContext(ctx, sessionId) {
    return ctx.request(`/api/sessions/${sessionId}/context/compact`, { method: 'POST' });
  },
  uploadAttachment(ctx, sessionId, { filename, contentType, data }) {
    return ctx.request(`/api/sessions/${sessionId}/attachments`, {
      method: 'POST',
      body: JSON.stringify({
        filename,
        content_type: contentType,
        data_base64: Buffer.from(data).toString('base64'),
      }),
    });
  },
  clientTools(ctx, runId) {
    return ctx.request(`/api/runs/${runId}/client-tools`);
  },
  submitClientTool(ctx, runId, callId, content) {
    return ctx.request(`/api/runs/${runId}/client-tools/${callId}/result`, {
      method: 'POST',
      body: JSON.stringify({ content }),
    });
  },
  createAgent(ctx, body) {
    return ctx.request('/api/agents', { method: 'POST', body: JSON.stringify(body) });
  },
  publishAgent(ctx, agentId) {
    return ctx.request(`/api/agents/${agentId}/publish`, { method: 'POST' });
  },
  listAgents(ctx) {
    return ctx.request('/api/agents');
  },
  modelProviders(ctx) {
    return ctx.request('/api/settings/model-providers');
  },
  addProviderModels(ctx, providerId, models) {
    return ctx.request(`/api/settings/model-providers/${providerId}/models`, {
      method: 'POST',
      body: JSON.stringify({ models }),
    });
  },
  createMcpServer(ctx, body) {
    return ctx.request('/api/settings/mcp-servers', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },
  createDataSource(ctx, body) {
    return ctx.request('/api/ops/data-sources', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },
  testDataSource(ctx, id) {
    return ctx.request(`/api/ops/data-sources/${id}/test`, { method: 'POST' });
  },
  queryDataSource(ctx, id, statement) {
    return ctx.request(`/api/ops/data-sources/${id}/query`, {
      method: 'POST',
      body: JSON.stringify({ statement }),
    });
  },
  createMonitorSource(ctx, body) {
    return ctx.request('/api/ops/monitor-sources', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },
  testMonitorSource(ctx, id) {
    return ctx.request(`/api/ops/monitor-sources/${id}/test`, { method: 'POST' });
  },
  syncMonitorSource(ctx, id) {
    return ctx.request(`/api/ops/monitor-sources/${id}/sync`, { method: 'POST' });
  },
  async waitRun(ctx, runId, statuses, timeout = 30000) {
    const deadline = Date.now() + timeout;
    let last = null;
    while (Date.now() < deadline) {
      try {
        last = await api.getRun(ctx, runId);
      } catch (error) {
        // 后端重启后 keep-alive 连接会短暂失效，属于可重试的网络错误。
        if (error?.name !== 'TypeError' || !String(error.message).includes('fetch')) throw error;
      }
      if (last && statuses.includes(last.status)) return last;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`运行 ${runId} 未进入 ${statuses.join('/')}（当前 ${last?.status}）`);
  },
};
