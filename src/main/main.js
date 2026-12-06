'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Notification, clipboard, nativeTheme, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { DownloadEngine } = require('./engine');
const { startBridge } = require('./bridge');
const { categoryFor } = require('./categories');
const { Scheduler } = require('./scheduler');
const { checkForUpdate } = require('./updates');

const REPO = 'dzogli/swiftdm';
const startHidden = process.argv.includes('--hidden'); // launched by "start with the system"

let win = null;
let engine = null;
let settings = null;
let bridge = null;
let tray = null;
let scheduler = null;
let quitting = false;
let sessionActive = false; // something was downloaded since the last "when all done" action
let afterAllTimer = null;

const defaults = () => ({
  downloadDir: app.getPath('downloads'),
  segments: 8,
  maxConcurrent: 3,
  speedLimitKB: 0, // KB/s, 0 = unlimited
  theme: 'system', // system | light | dark
  notify: true,
  sortByType: true, // finished files go to <downloads>/<Видео|Музыка|Архивы|...>
  autoStart: false, // start with the system (hidden, in the tray)
  closeToTray: true, // the close button hides the window, downloads keep going
  checkUpdates: true,
  schedule: { enabled: false, start: '01:00', stop: '07:00' },
  afterAll: 'none', // none | quit | sleep | shutdown
});

function settingsFile() { return path.join(app.getPath('userData'), 'settings.json'); }

function loadSettings() {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch (_) { /* first run */ }
  settings = { ...defaults(), ...s, schedule: { ...defaults().schedule, ...(s.schedule || {}) } };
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
  if (app.isPackaged) {
    try { app.setLoginItemSettings({ openAtLogin: !!settings.autoStart, args: ['--hidden'] }); } catch (_) { /* ignore */ }
  }
  if (scheduler) scheduler.tick();
}

// ---------------------------------------------------------------------------
// Window and tray
// ---------------------------------------------------------------------------
function showWindow() {
  if (!win) createWindow(true);
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow(forceShow = false) {
  win = new BrowserWindow({
    width: 1100,
    height: 700,
    minWidth: 760,
    minHeight: 460,
    title: 'SwiftDM',
    backgroundColor: '#14161a',
    show: forceShow || !startHidden,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.on('close', (e) => {
    if (!quitting && settings.closeToTray && tray && process.platform !== 'darwin') {
      e.preventDefault(); // keep downloading in the tray
      win.hide();
    }
  });
  win.on('closed', () => { win = null; });
}

function createTray() {
  try {
    const icon = nativeImage.createFromPath(path.join(__dirname, '..', '..', 'build', 'icon.png')).resize({ width: 18, height: 18 });
    tray = new Tray(icon);
    tray.setToolTip('SwiftDM');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Открыть SwiftDM', click: showWindow },
      { type: 'separator' },
      { label: 'Возобновить все', click: () => engine.resumeAll() },
      { label: 'Приостановить все', click: () => engine.pauseAll() },
      { type: 'separator' },
      { label: 'Выход', click: () => { quitting = true; app.quit(); } },
    ]));
    tray.on('click', showWindow);
  } catch (_) { tray = null; /* no tray: the close button then simply quits */ }
}

// ---------------------------------------------------------------------------
// "When all downloads are finished": quit / sleep / shut down (with a 60 s cancel window)
// ---------------------------------------------------------------------------
function powerCommand(action) {
  if (process.platform === 'win32') {
    return action === 'shutdown' ? ['shutdown', ['/s', '/t', '5']] : ['rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0']];
  }
  return action === 'shutdown' ? ['osascript', ['-e', 'tell app "System Events" to shut down']] : ['pmset', ['sleepnow']];
}

function runAfterAll(action) {
  if (action === 'quit') { quitting = true; app.quit(); return; }
  if (action !== 'sleep' && action !== 'shutdown') return;
  const [cmd, args] = powerCommand(action);
  clearTimeout(afterAllTimer);
  afterAllTimer = setTimeout(() => {
    afterAllTimer = null;
    try { spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref(); } catch (_) { /* ignore */ }
  }, 60000);
  dialog.showMessageBox({
    type: 'info',
    buttons: ['Отменить'],
    title: 'SwiftDM',
    message: (action === 'shutdown' ? 'Компьютер выключится' : 'Компьютер перейдёт в спящий режим') + ' через 60 секунд',
    detail: 'Все загрузки завершены.',
  }).then(() => { if (afterAllTimer) { clearTimeout(afterAllTimer); afterAllTimer = null; } });
}

function checkAfterAll() {
  if (!sessionActive || settings.afterAll === 'none') return;
  if (engine.list().some((i) => i.status === 'queued' || i.status === 'downloading')) return;
  sessionActive = false;
  runAfterAll(settings.afterAll);
}

// ---------------------------------------------------------------------------
// Updates (notify only)
// ---------------------------------------------------------------------------
async function runUpdateCheck(manual) {
  try {
    const r = await checkForUpdate({ repo: REPO, currentVersion: app.getVersion() });
    if (r.available) send('update:available', { version: r.version, url: r.url });
    return r;
  } catch (e) {
    if (manual) return { available: false, error: String(e.message || e) };
    return null;
  }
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
    if (it && it.status === 'completed') return shell.openPath(path.join(it.dir, it.filename));
  });
  ipcMain.handle('dl:show', (_e, id) => {
    const it = engine.get(id);
    if (!it) return;
    const p = path.join(it.dir, it.filename);
    if (fs.existsSync(p)) shell.showItemInFolder(p);
    else shell.openPath(it.dir);
  });
  ipcMain.handle('dl:copyUrl', (_e, id) => {
    const it = engine.get(id);
    if (it) clipboard.writeText(it.url);
  });
  ipcMain.handle('clipboard:read', () => clipboard.readText());
  ipcMain.handle('settings:get', () => settings);
  ipcMain.handle('settings:set', (_e, patch) => {
    settings = { ...settings, ...patch, schedule: { ...settings.schedule, ...((patch && patch.schedule) || {}) } };
    saveSettings();
    applySettings();
    return settings;
  });
  ipcMain.handle('dir:choose', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('app:version', () => app.getVersion());
  ipcMain.handle('update:check', () => runUpdateCheck(true));
  ipcMain.handle('app:openRelease', (_e, url) => {
    // Only our own GitHub releases may be opened from the UI.
    if (typeof url === 'string' && url.startsWith(`https://github.com/${REPO}/`)) return shell.openExternal(url);
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    showWindow();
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
    scheduler = new Scheduler({ engine, getConfig: () => settings.schedule });
    applySettings();
    setInterval(() => scheduler.tick(), 30 * 1000).unref();

    engine.on('update', (s) => {
      send('dl:update', s);
      if (s.status === 'downloading') sessionActive = true;
      if (s.status === 'completed' || s.status === 'error') checkAfterAll();
    });
    engine.on('added', (s) => send('dl:added', s));
    engine.on('removed', (id) => send('dl:removed', id));
    engine.on('completed', (s) => {
      let finalPath = s.path;
      // Sort by type, only for the default folder (a folder chosen by hand is respected).
      if (settings.sortByType && path.resolve(s.dir).toLowerCase() === path.resolve(settings.downloadDir).toLowerCase()) {
        finalPath = engine.moveCompleted(s.id, path.join(settings.downloadDir, categoryFor(s.filename))) || finalPath;
      }
      if (settings.notify && Notification.isSupported()) {
        const n = new Notification({ title: 'Загрузка завершена', body: s.filename });
        n.on('click', () => shell.showItemInFolder(finalPath));
        n.show();
      }
    });
    registerIpc();
    bridge = startBridge({
      version: app.getVersion(),
      onAdd: ({ url, filename, headers }) => engine.add({ url, filename, headers, dir: settings.downloadDir, segments: settings.segments }),
      onLinks: (urls) => { // "download all files on the page": let the user review the list first
        showWindow();
        send('prefill:add', urls);
      },
    });
    createTray();
    createWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(true); else showWindow(); });
    if (settings.checkUpdates) {
      setTimeout(() => runUpdateCheck(false), 30 * 1000).unref();
      setInterval(() => { if (settings.checkUpdates) runUpdateCheck(false); }, 12 * 3600 * 1000).unref();
    }
  });

  app.on('before-quit', () => { quitting = true; if (bridge) bridge.close(); if (engine) engine.destroy(); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !(tray && settings.closeToTray)) app.quit(); });
}
