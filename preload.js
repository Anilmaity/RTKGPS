const { contextBridge, ipcRenderer } = require('electron');

// Secure bridge between the renderer (map UI) and the main process (serial I/O).
contextBridge.exposeInMainWorld('rtk', {
  listPorts: () => ipcRenderer.invoke('serial:list'),
  connect: (path, baudRate) => ipcRenderer.invoke('serial:connect', { path, baudRate }),
  disconnect: () => ipcRenderer.invoke('serial:disconnect'),
  startSim: () => ipcRenderer.invoke('sim:start'),
  stopSim: () => ipcRenderer.invoke('sim:stop'),
  // Streamed events from main -> renderer
  onFix: (cb) => ipcRenderer.on('gnss:fix', (_e, data) => cb(data)),
  onRaw: (cb) => ipcRenderer.on('gnss:raw', (_e, line) => cb(line)),
  onStatus: (cb) => ipcRenderer.on('serial:status', (_e, s) => cb(s)),
  onHealth: (cb) => ipcRenderer.on('gnss:health', (_e, h) => cb(h)),
  onSats: (cb) => ipcRenderer.on('gnss:sats', (_e, s) => cb(s)),
});
