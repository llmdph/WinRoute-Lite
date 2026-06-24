const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getState: () => ipcRenderer.invoke('state:get'),
  addServer: (payload) => ipcRenderer.invoke('server:add', payload),
  updateServer: (serverId, fields) => ipcRenderer.invoke('server:update', { serverId, fields }),
  deleteServer: (serverId) => ipcRenderer.invoke('server:delete', { serverId }),
  toggleMaster: (serverId, on) => ipcRenderer.invoke('server:toggleMaster', { serverId, on }),
  addProxy: (serverId, proxy) => ipcRenderer.invoke('proxy:add', { serverId, proxy }),
  updateProxy: (serverId, proxyId, fields) =>
    ipcRenderer.invoke('proxy:update', { serverId, proxyId, fields }),
  deleteProxy: (serverId, proxyId) => ipcRenderer.invoke('proxy:delete', { serverId, proxyId }),
  setProxyStatus: (serverId, proxyId, status) =>
    ipcRenderer.invoke('proxy:setStatus', { serverId, proxyId, status }),
  onState: (callback) => ipcRenderer.on('state', (_event, state) => callback(state)),
  onLog: (callback) => ipcRenderer.on('log', (_event, entry) => callback(entry)),
});
