'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * The only bridge between the renderer and the main process.
 *
 * Two namespaces, both narrow:
 *   onyxEngine — engine calls plus push subscriptions
 *   onyxWindow — window chrome and shell actions
 *
 * Channel names are a closed set. The renderer cannot invoke arbitrary IPC.
 */

const INVOKE_CHANNELS = new Set([
  'engine:info',
  'engine:clients',
  'engine:attach',
  'engine:kill',
  'engine:killAll',
  'engine:execute',
  'engine:setSetting',
  'engine:searchScripts',
  'engine:getWorkspace',
  'engine:saveWorkspace',
  'window:get-debug',
  'window:open-workspace',
  'window:open-autoexec',
]);

const PUSH_CHANNELS = new Set(['engine:clients', 'engine:log']);

contextBridge.exposeInMainWorld('onyxEngine', {
  invoke(channel, ...args) {
    if (!INVOKE_CHANNELS.has(channel)) {
      return Promise.reject(new Error(`blocked channel: ${channel}`));
    }
    return ipcRenderer.invoke(channel, ...args);
  },
  on(channel, listener) {
    if (!PUSH_CHANNELS.has(channel) || typeof listener !== 'function') {
      return () => {};
    }
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on(channel, wrapped);
    return () => {
      try {
        ipcRenderer.removeListener(channel, wrapped);
      } catch (_) {}
    };
  },
});

contextBridge.exposeInMainWorld('onyxWindow', {
  minimize: () => ipcRenderer.send('window:minimize'),
  maximize: () => ipcRenderer.send('window:maximize'),
  close: () => ipcRenderer.send('window:close'),
  readyToShow: () => ipcRenderer.send('window:ready-to-show'),
  setTaskbarStatus: (payload) => ipcRenderer.send('window:taskbar-status', payload),
  setMinimizeToTray: (value) => ipcRenderer.send('window:minimize-to-tray', !!value),
  getDebugConsole: () => ipcRenderer.invoke('window:get-debug'),
  setDebugConsole: (value) => ipcRenderer.send('window:set-debug', !!value),
  openWorkspaceDir: () => ipcRenderer.invoke('window:open-workspace'),
  openAutoexecDir: () => ipcRenderer.invoke('window:open-autoexec'),
  restartApp: () => ipcRenderer.send('window:restart'),
  reportError: (payload) => ipcRenderer.send('window:renderer-error', payload),
  onMaximizeChange: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const wrapped = (_event, value) => cb(!!value);
    ipcRenderer.on('window:maximize-change', wrapped);
    return () => {
      try {
        ipcRenderer.removeListener('window:maximize-change', wrapped);
      } catch (_) {}
    };
  },
});
