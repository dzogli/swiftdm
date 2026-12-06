'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Notification, clipboard, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const { DownloadEngine } = require('./engine');
const { startBridge } = require('./bridge');

let win = null;
let engine = null;
let settings = null;
let bridge = null;

const defaults = () => ({
  downloadDir: app.getPath('downloads'),
  segments: 8,
  maxConcurrent: 3,
  speedLimitKB: 0, // KB/s, 0 = unlimited
  theme: 'system', // system | light | dark
  notify: true,
});

function settingsFile() { return path.join(app.getPath('userData'), 'settings.json'); }

function loadSettings() {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch (_) { /* first run */ }
  settings = { ...defaults(), ...s };
}

function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
  } catch (_) { /* ignore */ }
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function applySettings() {
  engine.setSegments(settings.segments);
  engine.setMaxConcurrent(settings.maxConcurrent);
  engine.setSpeedLimit(Math.max(0, settings.speedLimitKB) * 1024);
  nativeTheme.themeSource = settings.theme;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1100,
    height: 700,
    minWidth: 760,
    minHeight: 460,
    title: 'SwiftDM',
    backgroundColor: '#14161a',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.on('closed', () => { win = null; });
}

function isHttpUrl(u) { return typeof u === 'string' && /^https?:\/\//i.test(u.trim()); }

function registerIpc() {
  ipcMain.handle('dl:list', () => engine.list());
  ipcMain.handle('dl:add', (_e, { urls, dir, segments }) => {
    const ids = [];
    for (const raw of urls || []) {
      const url = String(raw).trim();
      if (!isHttpUrl(url)) continue;
      ids.push(engine.add({ url, dir: dir || settings.downloadDir, segments: segments || settings.segments }));
    }
    return ids;
  });
  ipcMain.handle('dl:pause', (_e, id) => engine.pause(id));
  ipcMain.handle('dl:resume', (_e, id) => engine.resume(id));
  ipcMain.handle('dl:retry', (_e, id) => engine.retry(id));
  ipcMain.handle('dl:cancel', (_e, { id, deleteFile }) => engine.cancel(id, !!deleteFile));
  ipcMain.handle('dl:pauseAll', () => engine.pauseAll());
  ipcMain.handle('dl:resumeAll', () => engine.resumeAll());
  ipcMain.handle('dl:clearCompleted', () => engine.clearCompleted());
  ipcMain.handle('dl:open', (_e, id) => {
    const it = engine.get(id);
    if (it && it.status === 'completed') return shell.openPath(it.path);
  });
  ipcMain.handle('dl:show', (_e, id) => {
    const it = engine.get(id);
    if (!it) return;
    if (fs.existsSync(it.path)) shell.showItemInFolder(it.path);
    else shell.openPath(it.dir);
  });
  ipcMain.handle('dl:copyUrl', (_e, id) => {
    const it = engine.get(id);
    if (it) clipboard.writeText(it.url);
  });
  ipcMain.handle('clipboard:read', () => clipboard.readText());
  ipcMain.handle('settings:get', () => settings);
  ipcMain.handle('settings:set', (_e, patch) => {
    settings = { ...settings, ...patch };
    saveSettings();
    applySettings();
    return settings;
  });
  ipcMain.handle('dir:choose', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
    const urls = argv.filter(isHttpUrl);
    if (urls.length && engine) urls.forEach((url) => engine.add({ url, dir: settings.downloadDir }));
  });

  app.whenReady().then(() => {
    loadSettings();
    engine = new DownloadEngine({
      stateFile: path.join(app.getPath('userData'), 'downloads.json'),
      defaultDir: settings.downloadDir,
      segments: settings.segments,
      maxConcurrent: settings.maxConcurrent,
      speedLimit: settings.speedLimitKB * 1024,
    });
    applySettings();
    engine.on('update', (s) => send('dl:update', s));
    engine.on('added', (s) => send('dl:added', s));
    engine.on('removed', (id) => send('dl:removed', id));
    engine.on('completed', (s) => {
      if (settings.notify && Notification.isSupported()) {
        const n = new Notification({ title: 'Загрузка завершена', body: s.filename });
        n.on('click', () => shell.showItemInFolder(s.path));
        n.show();
      }
    });
    registerIpc();
    bridge = startBridge({
      version: app.getVersion(),
      onAdd: ({ url, filename, headers }) => engine.add({ url, filename, headers, dir: settings.downloadDir, segments: settings.segments }),
    });
    createWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });

  app.on('before-quit', () => { if (bridge) bridge.close(); if (engine) engine.destroy(); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
