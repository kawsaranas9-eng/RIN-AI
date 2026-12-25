'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Expose only strictly scoped desktop controls to the renderer (never raw ipcRenderer or Node APIs).
contextBridge.exposeInMainWorld('rinDesktop', Object.freeze({
  isDesktop: true,
  platform: process.platform,
  getInfo: () => ipcRenderer.invoke('rin:get-info'),
  reload: () => ipcRenderer.invoke('rin:reload'),
  restart: () => ipcRenderer.invoke('rin:restart'),
  checkDesktopUpdates: () => ipcRenderer.invoke('rin:check-updates'),
  setServerUrl: (url) => ipcRenderer.invoke('rin:set-server-url', String(url || '')),
  resetServerUrl: () => ipcRenderer.invoke('rin:reset-server-url'),
  quit: () => ipcRenderer.invoke('rin:quit'),
  onUpdateStatus: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('rin:update-status', handler);
    return () => ipcRenderer.removeListener('rin:update-status', handler);
  },
}));
