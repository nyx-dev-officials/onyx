'use strict';

const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  Notification,
  ipcMain,
  nativeImage,
  shell,
} = require('electron');
const path = require('path');
const fs = require('fs');

const { Engine } = require('../core/engine');
const { Store } = require('../core/store');

const isDev = !app.isPackaged;
const DEV_URL = process.env.ONYX_DEV_URL || 'http://127.0.0.1:5273';

// Startup must leave a trail even when it dies before a window exists: a
// packaged app has no console, and "it just exits" is not a diagnosable state.
const STARTUP_LOG_MAX = 512 * 1024;

function startupLog(text) {
  const line = `${new Date().toISOString()} ${text}\n`;
  if (!app.isPackaged) process.stdout.write(line);
  try {
    const dir = path.join(process.env.LOCALAPPDATA || app.getPath('userData'), 'oNyX', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'main.log');
    try {
      if (fs.statSync(file).size > STARTUP_LOG_MAX) fs.renameSync(file, `${file}.1`);
    } catch (_) {}
    fs.appendFileSync(file, line, 'utf8');
  } catch (_) {}
}

process.on('uncaughtException', (err) => {
  startupLog(`uncaught exception: ${(err && err.stack) || err}`);
});
process.on('unhandledRejection', (reason) => {
  startupLog(`unhandled rejection: ${(reason && reason.stack) || reason}`);
});

// A renderer that keeps dying is usually a GPU/driver problem. Such a build
// recorded it, so the next launch runs without hardware acceleration instead of
// crashing the same way again.
try {
  if (readBridgeSettings().softwareRendering) {
    app.disableHardwareAcceleration();
    startupLog('hardware acceleration disabled (softwareRendering setting)');
  }
} catch (_) {}

let mainWindow = null;
let tray = null;
let engine = null;
let isQuitting = false;
let minimizeToTray = true;
let debugConsole = false;
let trayNoticeShown = false;

// 32px mint ring, embedded so the tray exists even without a packaged .ico.
// Without a tray, hiding the window on close would strand the process.
const TRAY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAALbSURBVFhH1Zc/aBRREMZT+gfhEIUoSFIEQQmYQiGiYASLpDpBQUVRISAnIgYFPQQ50d27EBDRxjRaCKJF4PZtBLEKVtdpJRYWy66FpeWVK9+73WXvm/d27y4qOPArbt/szLx582Zux8b+V3ECNdv6sT6Xh3X+qKwE78ed0Ku5of+hGflxAR039OqtoD3JNkaSRtCuuKF62IxU1+CskFa0/gKBs82BBWltRv4vNjwcqutG3nm2XSpOqK6OsmsbyCL7sErPuTTC3PCfxNfWluPbn1bFmgk38p+yLyG9tJt3/uj7Wlx1avFM9US8Y2cl3rp9Wx+7J/bqdejxuykoZPaZCQrGduZ3Oy/jycMHhVMTe/ZPxOee3RE2eqiuE7Rn2LcWpEi+4Os0V8Z3CUdlzF0/K2xpQtVm38nuZeoX3zwWhlOQ8gMnj+gd81oKjoRtApEFNA9WAqa0H1+sisK7//l1PHtpQeiiVnB8bBc9oi8AdDBWuvLqgTB4ZuWmMJYHN4MLFEXLem6kfmbO0e1YAfDuTYZMIO3pO1PHDukaYh2QHQMGCy82vr4Tu7/18bkwYgPBIoP8PE/WId3IP82LOOO8833TU8LApgnVUi8DoVfjRaQtHwCqnXU2S9aekQpevLha/wcBeHUdQDL1+hZxdfIBoLKLWuwoYOboAJIWLBS4wdjb62ig+JOLqAsxYAW0Us5C2U3A7Zm/d1k8l6huI9jYkg9AzAE446aC9mvLBPTTrJUGwfMATUEoRb52lg8gBU0KTgAaz/T8URFsUR/A1e8LAIKoWBHwUQwKgmJbCV/YtxZbFlD9GEDsoAjo226Ncfep2KYiQHdEi2VneVADthEMxBQ0STP03/KLHAimIs7/1NIFHRR+84g20OmrfJtAqSyIEehg6rKvQul9kAhDQ4O0D7RzkyRteoONDob6Vlhww4ge2fpY5P9GBt+PWZ//G4Ks4LbgiPLg+bCp/g1P4J0Lh8C9+QAAAABJRU5ErkJggg==';

function trayIcon() {
  const ico = path.join(__dirname, '..', 'renderer', 'build', 'icon.ico');
  if (fs.existsSync(ico)) return ico;
  return nativeImage
    .createFromDataURL(`data:image/png;base64,${TRAY_PNG}`)
    .resize({ width: 16, height: 16 });
}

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

  // A window that never becomes visible is indistinguishable from a crash. If
  // the renderer never paints, show the frame anyway so the failure is on
  // screen (and in the log) instead of leaving a process with no UI.
  const revealTimer = setTimeout(() => {
    if (mainWindow && !mainWindow.isVisible()) {
      startupLog('ready-to-show did not fire in 4s; showing window anyway');
      mainWindow.show();
    }
  }, 4000);
  mainWindow.once('ready-to-show', () => clearTimeout(revealTimer));

  // Everything the renderer does wrong lands in the log. Without this a black
  // window is indistinguishable from a hung one.
  let rendererFaults = 0;
  let lastRendererFaultAt = 0;

  mainWindow.webContents.on('console-message', (_event, level, message) => {
    if (level >= 2) startupLog(`renderer console(${level}): ${String(message).slice(0, 500)}`);
  });

  mainWindow.webContents.on('did-finish-load', () => startupLog('renderer loaded'));
  mainWindow.webContents.on('unresponsive', () => startupLog('window became unresponsive'));
  mainWindow.webContents.on('responsive', () => startupLog('window responsive again'));

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    const now = Date.now();
    rendererFaults = now - lastRendererFaultAt < 60_000 ? rendererFaults + 1 : 1;
    lastRendererFaultAt = now;
    startupLog(`renderer gone: ${details.reason} (exit ${details.exitCode})`);
    if (isQuitting || !mainWindow) return;
    if (rendererFaults <= 2) {
      startupLog('reloading the interface after a renderer crash');
      mainWindow.webContents.reload();
      return;
    }
    startupLog('renderer crashed repeatedly; restarting without hardware acceleration');
    writeBridgeSettings({ ...readBridgeSettings(), softwareRendering: true });
    isQuitting = true;
    app.relaunch();
    app.exit(0);
  });

  mainWindow.webContents.on('did-fail-load', (_event, code, description, url) => {
    startupLog(`renderer failed to load (${code} ${description}) ${url}`);
    send('engine:log', {
      clientId: 'core',
      level: 'error',
      text: `UI failed to load (${code} ${description})`,
      at: Date.now(),
    });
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

  mainWindow.on('maximize', () => send('window:maximize-change', true));
  mainWindow.on('unmaximize', () => send('window:maximize-change', false));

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
    tray = new Tray(trayIcon());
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
    return true;
  } catch (_) {
    tray = null;
    return false;
  }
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
  ipcMain.on('window:renderer-error', (_event, payload) => {
    const message = payload && payload.message ? String(payload.message) : 'renderer error';
    const detail = payload && payload.detail ? String(payload.detail).slice(0, 800) : '';
    startupLog(`renderer error: ${message}${detail ? ` | ${detail}` : ''}`);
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

  app.whenReady().then(() => {
    startupLog('app ready');
    const saved = readBridgeSettings();
    minimizeToTray = saved.minimizeToTray !== false;
    debugConsole = !!saved.debugConsole;

    engine = new Engine({
      store: new Store(),
      logger: (level, text) => {
        startupLog(`[core] ${level}: ${text}`);
        send('engine:log', { clientId: 'core', level, text, at: Date.now() });
      },
    });

    // Push deltas to the renderer. This replaces the old 200ms poll entirely.
    // Subscribed before start() so core startup problems reach the console.
    engine.subscribeClients((clients) => send('engine:clients', clients));
    engine.subscribeLogs((entry) => send('engine:log', entry));

    registerEngineIpc();
    registerWindowIpc();

    // The window comes first. Starting the core used to be awaited here, so any
    // failure or hang in the pipe server or the native addon left the process
    // running with no UI at all. The core now starts behind a visible app and
    // reports its own failure instead of gating the window.
    createWindow();
    startupLog('window created');

    // If the tray cannot be created, closing the window must quit: there would
    // be no way back to a hidden app.
    if (!createTray()) minimizeToTray = false;
    openDevConsole();

    engine.start().then(
      (started) => {
        startupLog(`core started: ${JSON.stringify(started)}`);
        if (started && !started.ok) {
          send('engine:log', {
            clientId: 'core',
            level: 'error',
            text: `core did not start: ${started.reason || started.error || 'unknown error'}`,
            at: Date.now(),
          });
        }
      },
      (err) => {
        startupLog(`core failed to start: ${(err && err.stack) || err}`);
        send('engine:log', {
          clientId: 'core',
          level: 'error',
          text: `core failed to start: ${(err && err.message) || err}`,
          at: Date.now(),
        });
      },
    );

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
