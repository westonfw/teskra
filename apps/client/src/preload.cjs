// Installed in the packaged selector only. Workbench windows have no preload.
const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('connector', {
  connect: (origin) => ipcRenderer.invoke('teskra:connect', origin),
})
