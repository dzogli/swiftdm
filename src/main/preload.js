'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const on = (channel, cb) => {
  const h = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
};

contextBridge.exposeInMainWorld('api', {
  list: () => ipcRenderer.invoke('dl:list'),
  add: (urls, dir, segments) => ipcRenderer.invoke('dl:add', { urls, dir, segments }),
  pause: (id) => ipcRenderer.invoke('dl:pause', id),
  resume: (id) => ipcRenderer.invoke('dl:resume', id),
  retry: (id) => ipcRenderer.invoke('dl:retry', id),
  cancel: (id, deleteFile) => ipcRenderer.invoke('dl:cancel', { id, deleteFile }),
  pauseAll: () => ipcRenderer.invoke('dl:pauseAll'),
  resumeAll: () => ipcRenderer.invoke('dl:resumeAll'),
  clearCompleted: () => ipcRenderer.invoke('dl:clearCompleted'),
  open: (id) => ipcRenderer.invoke('dl:open', id),
  show: (id) => ipcRenderer.invoke('dl:show', id),
  copyUrl: (id) => ipcRenderer.invoke('dl:copyUrl', id),
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  chooseDir: () => ipcRenderer.invoke('dir:choose'),
  onUpdate: (cb) => on('dl:update', cb),
  onAdded: (cb) => on('dl:added', cb),
  onRemoved: (cb) => on('dl:removed', cb),
  onPrefill: (cb) => on('prefill:add', cb),
  onUpdateAvailable: (cb) => on('update:available', cb),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  openRelease: (url) => ipcRenderer.invoke('app:openRelease', url),
});
