'use strict';

const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs');

const { Engine } = require('../core/engine');
const { Store } = require('../core/store');

const isDev = !app.isPackaged;
const DEV_URL = process.env.ONYX_DEV_URL || 'http://127.0.0.1:5273';

let mainWindow = null;
let tray = null;
let engine = null;
let isQuitting = false;
let minimizeToTray = true;
let debugConsole = false;
let trayNoticeShown = false;

/** Settings live on disk so the core and the shell agree on startup flags. */
function settingsFile() {
  return path.join(process.env.LOCALAPPDATA || app.getPath('userData'), 'oNyX', 'bridge.json');
}

function readBridgeSettings() {
  try {
    return JSON.parse(fs.readFileSync(settingsFile(), 'utf8') || '{}');
  } catch {
    return {};
  }
}

function writeBridgeSettings(next) {
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify(next, null, 2), 'utf8');
  } catch (_) {
    /* non-fatal: settings are a convenience */
  }
}

function openDevConsole() {
  if (!debugConsole) return;
  try {
    const { exec } = require('child_process');
    exec(`start cmd /k "echo oNyX core console && cd /d ${process.cwd()}"`);
  } catch (_) {}
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send(channel, payload);
    } catch (_) {}
  }
}

function createWindow() {
  const iconPath = path.join(__dirname, '..', 'renderer', 'build', 'icon.ico');

  mainWindow = new BrowserWindow({
    width: 1179,
    height: 593,
    minWidth: 900,
    minHeight: 520,
    show: false,
    frame: false,
    backgroundColor: '#090b0a',
    titleBarStyle: 'hidden',
    ...(fs.existsSync(iconPath) ? { icon: iconPath } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      devTools: isDev || debugConsole,
      spellcheck: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    if (mainWindow) mainWindow.show();
  });

  if (isDev) {
    mainWindow.loadURL(DEV_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'dist', 'index.html'));
  }

  // Never navigate the app frame away from its own content.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());

  if (!isDev && !debugConsole) {
    mainWindow.webContents.on('before-input-event', (event, input) => {
      const combo =
        input.type === 'keyDown' &&
        (input.key === 'F12' ||
          ((input.control || input.meta) && input.shift && String(input.key).toUpperCase() === 'I'));
      if (combo) event.preventDefault();
    });
  }

  mainWindow.on('close', (event) => {
    if (!isQuitting && minimizeToTray) {
      event.preventDefault();
      mainWindow.hide();
      if (!trayNoticeShown && Notification.isSupported()) {
        const note = new Notification({
          title: 'oNyX is still running',
          body: 'The core is still attached. Open it from the tray.',
        });
        note.on('click', () => showWindow());
        note.show();
        trayNoticeShown = true;
      }
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function showWindow() {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  try {
    const iconPath = path.join(__dirname, '..', 'renderer', 'build', 'icon.ico');
    if (!fs.existsSync(iconPath)) return;
    tray = new Tray(iconPath);
    tray.setToolTip('oNyX');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Show oNyX', click: showWindow },
        { type: 'separator' },
        {
          label: 'Quit',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ])
    );
    tray.on('click', showWindow);
  } catch (_) {}
}

// ------------------------------------------------------------------ IPC: core

function registerEngineIpc() {
  ipcMain.handle('engine:info', async () => {
    try {
      return await engine.info();
    } catch (err) {
      return { version: null, initialized: false, error: err.message };
    }
  });

  ipcMain.handle('engine:clients', async () => {
    try {
      return await engine.getClients();
    } catch (_) {
      return [];
    }
  });

  ipcMain.handle('engine:attach', async () => {
    try {
      return await engine.attach();
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  ipcMain.handle('engine:killAll', async () => {
    try {
      return await engine.killAll();
    } catch (err) {
      return { ok: false, killed: false, error: err.message };
    }
  });

  ipcMain.handle('engine:kill', async (_event, pid) => {
    try {
      return await engine.kill(Number(pid));
    } catch (err) {
      return { ok: false, killed: false, error: err.message };
    }
  });

  ipcMain.handle('engine:execute', async (_event, payload) => {
    const { clientIds, source } = payload || {};
    try {
      return await engine.execute(clientIds, source);
    } catch (err) {
      const targets = Array.isArray(clientIds) ? clientIds : [];
      const message = err.message || String(err);
      return targets.map(() => ({ ok: false, error: message, durationMs: 0 }));
    }
  });

  ipcMain.handle('engine:setSetting', async (_event, payload) => {
    const { key, value } = payload || {};
    try {
      await engine.setSetting(key, value);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('engine:searchScripts', async (_event, query) => {
    // ScriptBlox is the only network dependency. It is isolated here so a
    // failure returns [] instead of breaking the Library page.
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const q = encodeURIComponent(String(query || '').trim());
      const url = q
        ? `https://scriptblox.com/api/script/search?q=${q}&page=1`
        : 'https://scriptblox.com/api/script/fetch?page=1';
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) return [];
      const data = await res.json();
      const rows = (data && data.result && data.result.scripts) || [];
      return rows.map((s) => ({
        id: String(s._id || s.slug || Math.random()),
        name: String(s.title || 'Untitled').slice(0, 120),
        game: String((s.game && s.game.name) || 'Universal').slice(0, 80),
        tag: s.verified ? 'Verified' : s.key ? 'Key system' : 'Not patched',
        views: Number(s.views) || 0,
        description: String(s.script || '').slice(0, 220) || 'No description provided.',
        author: String((s.owner && s.owner.username) || 'unknown'),
        updated: s.updatedAt ? Date.parse(s.updatedAt) || Date.now() : Date.now(),
        source: typeof s.script === 'string' ? s.script : '',
      }));
    } catch (_) {
      return [];
    }
  });

  ipcMain.handle('engine:getWorkspace', async () => {
    try {
      return await engine.getWorkspace();
    } catch (_) {
      return { sheets: [], active: null };
    }
  });

  ipcMain.handle('engine:saveWorkspace', async (_event, workspace) => {
    try {
      return await engine.saveWorkspace(workspace);
    } catch (_) {
      return false;
    }
  });
}

function registerWindowIpc() {
  ipcMain.on('window:minimize', () => mainWindow && mainWindow.minimize());
  ipcMain.on('window:maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('window:close', () => mainWindow && mainWindow.close());
  ipcMain.on('window:ready-to-show', () => {
    if (mainWindow && !mainWindow.isVisible()) mainWindow.show();
  });
  ipcMain.on('window:minimize-to-tray', (_event, value) => {
    minimizeToTray = !!value;
    writeBridgeSettings({ ...readBridgeSettings(), minimizeToTray });
  });
  ipcMain.on('window:taskbar-status', (_event, payload) => {
    if (!mainWindow || process.platform !== 'win32') return;
    if (mainWindow.isMinimized()) {
      const status = payload && payload.status;
      const color =
        status === 'attached'
          ? '#0ea868'
          : status === 'failed'
            ? '#ef4444'
            : status === 'waiting'
              ? '#3b82f6'
              : null;
      if (color) {
        mainWindow.setProgressBar(status === 'failed' ? 0.5 : 1, {
          mode: status === 'failed' ? 'error' : 'normal',
        });
      } else {
        mainWindow.setProgressBar(-1);
      }
    } else {
      mainWindow.setProgressBar(-1);
    }
  });
  ipcMain.handle('window:get-debug', () => debugConsole);
  ipcMain.on('window:set-debug', (_event, value) => {
    debugConsole = !!value;
    writeBridgeSettings({ ...readBridgeSettings(), debugConsole });
  });
  ipcMain.handle('window:open-workspace', async () => {
    const dir = engine.store.dirs.workspace;
    const result = await shell.openPath(dir);
    return { ok: result === '' };
  });
  ipcMain.handle('window:open-autoexec', async () => {
    const dir = path.join(engine.store.root, 'autoexec');
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (_) {}
    const result = await shell.openPath(dir);
    return { ok: result === '' };
  });
  ipcMain.on('window:restart', () => {
    isQuitting = true;
    app.relaunch();
    app.exit(0);
  });
}

// --------------------------------------------------------------- app startup

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', showWindow);

  app.whenReady().then(async () => {
    const saved = readBridgeSettings();
    minimizeToTray = saved.minimizeToTray !== false;
    debugConsole = !!saved.debugConsole;

    engine = new Engine({
      store: new Store(),
      logger: (level, text) => {
        if (level === 'error') console.error('[core]', text);
        send('engine:log', { clientId: 'core', level, text, at: Date.now() });
      },
    });

    const started = await engine.start();
    if (!started.ok) {
      console.error('[core] failed to start:', started);
    }

    // Push deltas to the renderer. This replaces the old 200ms poll entirely.
    engine.subscribeClients((clients) => send('engine:clients', clients));
    engine.subscribeLogs((entry) => send('engine:log', entry));

    registerEngineIpc();
    registerWindowIpc();
    createWindow();
    createTray();
    openDevConsole();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', async () => {
    isQuitting = true;
    try {
      tray && tray.destroy();
    } catch (_) {}
    try {
      engine && (await engine.stop());
    } catch (_) {}
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
