const { contextBridge, ipcRenderer } = require('electron')

// OPS_AGENT_TRANSPORT=http 强制 HTTP 回退；沙箱 preload 下 process.env 可能缺失
const TRANSPORT =
  typeof process !== 'undefined' && process.env && process.env.OPS_AGENT_TRANSPORT === 'http'
    ? 'http'
    : 'rpc'

contextBridge.exposeInMainWorld('opsDesktop', {
  isDesktop: true,
  transport: TRANSPORT,
  openSessionWindow: (sessionId) =>
    ipcRenderer.invoke('ops-agent:open-session-window', String(sessionId)),
  getApiToken: () => ipcRenderer.invoke('ops-agent:api-token'),
  getBootstrapToken: () => ipcRenderer.invoke('ops-agent:bootstrap-token'),
  getConnection: () => ipcRenderer.invoke('ops-agent:connection'),
  saveConnection: (input) => ipcRenderer.invoke('ops-agent:connection-save', input ?? {}),
  activateConnection: (profileId) =>
    ipcRenderer.invoke('ops-agent:connection-activate', { profileId: profileId ?? null }),
  saveConnectionProfile: (input) =>
    ipcRenderer.invoke('ops-agent:connection-profile-save', input ?? {}),
  deleteConnectionProfile: (id) =>
    ipcRenderer.invoke('ops-agent:connection-profile-delete', { id: String(id ?? '') }),
  probeConnection: (input) =>
    ipcRenderer.invoke('ops-agent:connection-probe', input ?? {}),
  setActiveRuns: (count) => ipcRenderer.send('ops-agent:active-runs', Number(count) || 0),
  onOpenSettings: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, section) => callback(section)
    ipcRenderer.on('ops-agent:open-settings', listener)
    return () => ipcRenderer.removeListener('ops-agent:open-settings', listener)
  },
  relaunch: () => ipcRenderer.invoke('ops-agent:relaunch'),
  getDeviceToken: () => ipcRenderer.invoke('ops-agent:device-token'),
  getApiOrigin: () => ipcRenderer.invoke('ops-agent:api-origin'),
  rpcInvoke: (method, payload) =>
    ipcRenderer.invoke('ops-agent:rpc-invoke', String(method), payload ?? {}),
  rpcSubscribe: (method, payload) =>
    ipcRenderer.invoke('ops-agent:rpc-subscribe', String(method), payload ?? {}),
  rpcCancel: (subscriptionId) => ipcRenderer.invoke('ops-agent:rpc-cancel', String(subscriptionId)),
  onRpcEvent: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const onEvent = (_event, subscriptionId, payload) => callback(subscriptionId, payload)
    const onEnd = (_event, subscriptionId) => callback(subscriptionId, { type: 'end' })
    ipcRenderer.on('ops-agent:rpc-event', onEvent)
    ipcRenderer.on('ops-agent:rpc-end', onEnd)
    return () => {
      ipcRenderer.removeListener('ops-agent:rpc-event', onEvent)
      ipcRenderer.removeListener('ops-agent:rpc-end', onEnd)
    }
  },
  updater: {
    getStatus: () => ipcRenderer.invoke('ops-agent:update-status'),
    check: () => ipcRenderer.invoke('ops-agent:update-check'),
    download: () => ipcRenderer.invoke('ops-agent:update-download'),
    install: () => ipcRenderer.invoke('ops-agent:update-install'),
    onStatus: (callback) => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event, status) => callback(status)
      ipcRenderer.on('ops-agent:update-status-changed', listener)
      return () => ipcRenderer.removeListener('ops-agent:update-status-changed', listener)
    },
  },
})
