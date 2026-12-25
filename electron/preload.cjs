'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function safeSource(raw) {
  if (!raw) return '';
  try {
    const parsed = new URL(String(raw));
    if (parsed.protocol === 'file:') return 'local-file';
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return String(raw).split('?')[0].split('#')[0].slice(0, 160);
  }
}

function forwardLog(level, source, message) {
  try {
    void ipcRenderer.invoke('rin:log-event', {
      level,
      source: String(source || 'preload').slice(0, 24),
      message: String(message || '').slice(0, 600),
    });
  } catch {
    // Never throw from diagnostic logging
  }
}

// Forward unhandled renderer errors and promise rejections cleanly to the desktop log.
window.addEventListener('error', (event) => {
  try {
    const loc = event.filename ? `${safeSource(event.filename)}:${event.lineno || 0}` : 'window';
    forwardLog('error', 'error', `${event.message || 'Unhandled error'} (${loc})`);
  } catch {
    // Ignore
  }
});

window.addEventListener('unhandledrejection', (event) => {
  try {
    const reason = event.reason;
    const msg = reason && typeof reason === 'object' && 'message' in reason
      ? String(reason.message)
      : String(reason || 'Unhandled promise rejection');
    forwardLog('error', 'rejection', msg);
  } catch {
    // Ignore
  }
});

// Expose only strictly scoped desktop controls to the renderer (never raw ipcRenderer or Node APIs).
contextBridge.exposeInMainWorld('rinDesktop', Object.freeze({
  isDesktop: true,
  platform: process.platform,
  getInfo: () => ipcRenderer.invoke('rin:get-info'),
  getDiagnostics: () => ipcRenderer.invoke('rin:get-diagnostics'),
  openLogsFolder: () => ipcRenderer.invoke('rin:open-logs-folder'),
  checkServer: (url) => ipcRenderer.invoke('rin:check-server', url ? String(url) : undefined),
  toggleGpuFallback: (enabled) =>
    ipcRenderer.invoke('rin:toggle-gpu-fallback', typeof enabled === 'boolean' ? enabled : undefined),
  logEvent: (entry) => ipcRenderer.invoke('rin:log-event', entry),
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
  onFailureUpdated: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('rin:failure-updated', handler);
    return () => ipcRenderer.removeListener('rin:failure-updated', handler);
  },
}));

forwardLog('info', 'preload', `Preload ready at ${safeSource(window.location.href)}`);
