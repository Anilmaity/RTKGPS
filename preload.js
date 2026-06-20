const { contextBridge, ipcRenderer } = require('electron');

// Secure bridge between the renderer (map UI) and the main process (serial I/O).
// 'role' selects a receiver: 'pos' = C-RTK 9Ps (position), 'hdg' = C-RTK 2HP (heading).
contextBridge.exposeInMainWorld('rtk', {
  listPorts: () => ipcRenderer.invoke('serial:list'),
  connect: (role, path, baudRate, unicore) => ipcRenderer.invoke('serial:connect', { role, path, baudRate, unicore }),
  disconnect: (role) => ipcRenderer.invoke('serial:disconnect', { role }),
  ntripStart: (cfg) => ipcRenderer.invoke('ntrip:start', cfg),
  ntripStop: () => ipcRenderer.invoke('ntrip:stop'),
  // Streamed events from main -> renderer
  onFix: (cb) => ipcRenderer.on('gnss:fix', (_e, data) => cb(data)),
  onRaw: (cb) => ipcRenderer.on('gnss:raw', (_e, line) => cb(line)),
  onStatus: (cb) => ipcRenderer.on('serial:status', (_e, s) => cb(s)),
  onHealth: (cb) => ipcRenderer.on('gnss:health', (_e, h) => cb(h)),
  onSats: (cb) => ipcRenderer.on('gnss:sats', (_e, s) => cb(s)),
  onHeading: (cb) => ipcRenderer.on('gnss:heading', (_e, h) => cb(h)),
  onNtrip: (cb) => ipcRenderer.on('ntrip:status', (_e, s) => cb(s)),
  onBase: (cb) => ipcRenderer.on('base:status', (_e, s) => cb(s)),
});
