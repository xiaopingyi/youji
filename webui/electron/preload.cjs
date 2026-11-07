const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('opsDesktop', {
  isDesktop: true,
  openSessionWindow: (sessionId) =>
    ipcRenderer.invoke('ops-agent:open-session-window', String(sessionId)),
  getApiToken: () => ipcRenderer.invoke('ops-agent:api-token'),
})
