const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('opsDesktop', {
  isDesktop: true,
  openSessionWindow: (sessionId) =>
    ipcRenderer.invoke('ops-agent:open-session-window', String(sessionId)),
  getApiToken: () => ipcRenderer.invoke('ops-agent:api-token'),
  updater: {
    getStatus: () => ipcRenderer.invoke('ops-agent:update-status'),
    check: () => ipcRenderer.invoke('ops-agent:update-check'),
    download: () => ipcRenderer.invoke('ops-agent:update-download'),
    install: () => ipcRenderer.invoke('ops-agent:update-install'),
    onStatus: (callback) => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event, status) => callback(status)
      ipcRenderer.on('ops-agent:update-status-changed', listener)
      return () =>
        ipcRenderer.removeListener('ops-agent:update-status-changed', listener)
    },
  },
})
