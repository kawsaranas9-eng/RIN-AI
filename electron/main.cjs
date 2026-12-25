'use strict';

const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  desktopCapturer,
  dialog,
  ipcMain,
  nativeImage,
  session,
  shell,
} = require('electron');
const fs = require('fs');
const path = require('path');

const APP_ID = 'com.rin.ai.desktop';
const DEFAULT_SERVER_URL =
  process.env.RIN_SERVER_URL ||
  'https://ais-pre-vr6xcewiixsm5osq33gmtk-401499819982.asia-southeast1.run.app';

const ICON_ICO_PATH = path.join(__dirname, 'build', 'icon.ico');
const ICON_PNG_PATH = path.join(__dirname, 'build', 'icon.png');
const SPLASH_PATH = path.join(__dirname, 'splash.html');
const OFFLINE_PATH = path.join(__dirname, 'offline.html');
const PRELOAD_PATH = path.join(__dirname, 'preload.cjs');

// Set Windows AppUserModelId so Start Menu shortcuts, taskbar grouping, and notifications bind cleanly.
if (process.platform === 'win32') {
  app.setAppUserModelId(APP_ID);
}

// Enforce single running instance — clicking desktop icon focuses existing window.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let splashWindow = null;
let tray = null;
let isQuitting = false;
let autoUpdaterInstance = null;

function getConfigFile() {
  return path.join(app.getPath('userData'), 'desktop-config.json');
}

function readDesktopConfig() {
  try {
    const raw = fs.readFileSync(getConfigFile(), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeDesktopConfig(patch) {
  try {
    const next = { ...readDesktopConfig(), ...patch };
    fs.mkdirSync(path.dirname(getConfigFile()), { recursive: true });
    fs.writeFileSync(getConfigFile(), JSON.stringify(next, null, 2), 'utf8');
  } catch {
    // Non-fatal; continue with in-memory state
  }
}

function validateServerUrl(raw) {
  try {
    const parsed = new URL(String(raw || '').trim());
    const host = parsed.hostname.toLowerCase();
    const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocal)) {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

function getActiveServerUrl() {
  const cfg = readDesktopConfig();
  return validateServerUrl(cfg.serverUrl) || validateServerUrl(DEFAULT_SERVER_URL) || DEFAULT_SERVER_URL;
}

function isTrustedRinOrigin(rawUrl) {
  try {
    const candidate = new URL(rawUrl);
    if (candidate.protocol === 'file:') return true;
    const activeOrigin = new URL(getActiveServerUrl()).origin;
    return candidate.origin === activeOrigin;
  } catch {
    return false;
  }
}

function isFirebaseAuthPopupUrl(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return (
      host === 'accounts.google.com' ||
      host.endsWith('.firebaseapp.com') ||
      host.endsWith('.web.app') ||
      host === 'apis.google.com' ||
      host.endsWith('.googleusercontent.com')
    );
  } catch {
    return false;
  }
}

function getWindowIconPath() {
  if (process.platform === 'win32' && fs.existsSync(ICON_ICO_PATH)) return ICON_ICO_PATH;
  if (fs.existsSync(ICON_PNG_PATH)) return ICON_PNG_PATH;
  return undefined;
}

function sendUpdateStatus(status) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('rin:update-status', status);
  }
}

function initAutoUpdater() {
  if (!app.isPackaged) return;
  try {
    const { autoUpdater } = require('electron-updater');
    autoUpdaterInstance = autoUpdater;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on('checking-for-update', () => {
      sendUpdateStatus({ state: 'checking', message: 'Checking for desktop app updates…' });
    });
    autoUpdater.on('update-available', (info) => {
      sendUpdateStatus({
        state: 'available',
        version: info.version,
        message: `Desktop shell update v${info.version} available.`,
      });
    });
    autoUpdater.on('update-not-available', () => {
      sendUpdateStatus({ state: 'up-to-date', message: `RIN Desktop v${app.getVersion()} is up to date.` });
    });
    autoUpdater.on('download-progress', (prog) => {
      sendUpdateStatus({
        state: 'downloading',
        percent: Math.round(prog.percent || 0),
        message: `Downloading desktop update… ${Math.round(prog.percent || 0)}%`,
      });
    });
    autoUpdater.on('update-downloaded', async (info) => {
      sendUpdateStatus({ state: 'downloaded', version: info.version });
      const res = await dialog.showMessageBox(mainWindow || undefined, {
        type: 'info',
        title: 'RIN AI Update Ready',
        message: `RIN AI v${info.version} has finished downloading.`,
        detail: 'Restart RIN AI now to finish installing the update?',
        buttons: ['Restart & Install', 'Later'],
        defaultId: 0,
      });
      if (res.response === 0) {
        isQuitting = true;
        autoUpdater.quitAndInstall(false, true);
      }
    });
    autoUpdater.on('error', () => {
      // Quietly fall back to web OTA updates when generic desktop feed is not published yet.
      sendUpdateStatus({ state: 'idle', message: '' });
    });
  } catch {
    autoUpdaterInstance = null;
  }
}

function configurePermissionsAndScreenCapture() {
  const ses = session.defaultSession;
  const ALLOWED_PERMISSIONS = new Set([
    'media',
    'audioCapture',
    'videoCapture',
    'display-capture',
    'notifications',
    'clipboard-sanitized-write',
    'fullscreen',
  ]);

  ses.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    if (!ALLOWED_PERMISSIONS.has(permission)) return false;
    return isTrustedRinOrigin(requestingOrigin || '');
  });

  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const origin = details?.requestingUrl || webContents?.getURL() || '';
    callback(ALLOWED_PERMISSIONS.has(permission) && isTrustedRinOrigin(origin));
  });

  // Enable native Windows screen & window capture for navigator.mediaDevices.getDisplayMedia().
  if (typeof ses.setDisplayMediaRequestHandler === 'function') {
    ses.setDisplayMediaRequestHandler(async (_request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({
          types: ['screen', 'window'],
          thumbnailSize: { width: 320, height: 180 },
        });
        if (!sources.length) {
          callback({});
          return;
        }
        // Prefer primary entire screen if multiple sources exist; user controls sharing via RIN UI.
        const primary = sources.find((s) => s.id.startsWith('screen:')) || sources[0];
        callback({ video: primary, audio: 'loopback' });
      } catch {
        callback({});
      }
    });
  }
}

function createSplashWindow() {
  splashWindow = new BrowserWindow({
    width: 420,
    height: 300,
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    center: true,
    show: true,
    icon: getWindowIconPath(),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  void splashWindow.loadFile(SPLASH_PATH);
  splashWindow.on('closed', () => {
    splashWindow = null;
  });
}

function closeSplashAndShowMain() {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.close();
    splashWindow = null;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  }
}

function createMainWindow() {
  const cfg = readDesktopConfig();
  const bounds = cfg.windowBounds || {};

  mainWindow = new BrowserWindow({
    width: Number(bounds.width) >= 960 ? Number(bounds.width) : 1366,
    height: Number(bounds.height) >= 640 ? Number(bounds.height) : 840,
    x: Number.isFinite(bounds.x) ? Number(bounds.x) : undefined,
    y: Number.isFinite(bounds.y) ? Number(bounds.y) : undefined,
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: 'RIN AI',
    backgroundColor: '#050911',
    autoHideMenuBar: true,
    icon: getWindowIconPath(),
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      backgroundThrottling: false,
    },
  });

  if (cfg.isMaximized) {
    mainWindow.maximize();
  }

  // Keep native desktop menu completely out of the way (press Alt only if ever needed).
  Menu.setApplicationMenu(null);

  const persistBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    writeDesktopConfig({
      isMaximized: mainWindow.isMaximized(),
      windowBounds: mainWindow.isMaximized() ? readDesktopConfig().windowBounds : mainWindow.getBounds(),
    });
  };
  mainWindow.on('resize', persistBounds);
  mainWindow.on('move', persistBounds);

  // Clean shutdown: hide to tray on close unless user chose Quit / Restart.
  mainWindow.on('close', (event) => {
    persistBounds();
    if (!isQuitting && tray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Handle Google / Firebase Auth popups cleanly inside native child windows;
  // route ordinary external links safely to the OS default browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isFirebaseAuthPopupUrl(url) || isTrustedRinOrigin(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 680,
          autoHideMenuBar: true,
          backgroundColor: '#050911',
          icon: getWindowIconPath(),
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        void shell.openExternal(url);
      }
    } catch {
      // Ignore malformed URLs
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (isTrustedRinOrigin(targetUrl) || isFirebaseAuthPopupUrl(targetUrl)) return;
    event.preventDefault();
    try {
      const parsed = new URL(targetUrl);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        void shell.openExternal(targetUrl);
      }
    } catch {
      // Ignore malformed URLs
    }
  });

  mainWindow.webContents.on('did-finish-load', () => {
    closeSplashAndShowMain();
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, _desc, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 /* ERR_ABORTED */) return;
    if (validatedURL && validatedURL.startsWith('file://')) return;
    void mainWindow?.loadFile(OFFLINE_PATH);
    closeSplashAndShowMain();
  });

  // Safety timeout so splash never hangs forever if network stalls.
  setTimeout(() => closeSplashAndShowMain(), 12000);

  void mainWindow.loadURL(getActiveServerUrl());
}

function createTray() {
  const iconPath = getWindowIconPath();
  if (!iconPath) return;
  try {
    const img = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
    tray = new Tray(img);
    tray.setToolTip('RIN AI');
    const contextMenu = Menu.buildFromTemplate([
      {
        label: 'Open RIN AI',
        click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
          } else {
            createMainWindow();
          }
        },
      },
      {
        label: 'Reload',
        click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            void mainWindow.loadURL(getActiveServerUrl());
          }
        },
      },
      {
        label: 'Check for Updates',
        click: () => {
          if (autoUpdaterInstance) {
            void autoUpdaterInstance.checkForUpdates().catch(() => {});
          } else if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      { type: 'separator' },
      {
        label: 'Restart RIN AI',
        click: () => {
          isQuitting = true;
          app.relaunch();
          app.exit(0);
        },
      },
      {
        label: 'Quit RIN AI',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(contextMenu);
    tray.on('double-click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });
  } catch {
    tray = null;
  }
}

function registerIpcHandlers() {
  const assertTrustedSender = (event) => {
    const senderUrl = event?.senderFrame?.url || event?.sender?.getURL() || '';
    if (!isTrustedRinOrigin(senderUrl)) {
      throw new Error('Untrusted IPC sender origin.');
    }
  };

  ipcMain.handle('rin:get-info', (event) => {
    assertTrustedSender(event);
    return {
      isDesktop: true,
      appName: app.getName(),
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      serverUrl: getActiveServerUrl(),
      defaultServerUrl: DEFAULT_SERVER_URL,
      packaged: app.isPackaged,
    };
  });

  ipcMain.handle('rin:reload', (event) => {
    assertTrustedSender(event);
    if (mainWindow && !mainWindow.isDestroyed()) {
      void mainWindow.loadURL(getActiveServerUrl());
    }
    return { ok: true };
  });

  ipcMain.handle('rin:restart', (event) => {
    assertTrustedSender(event);
    isQuitting = true;
    app.relaunch();
    app.exit(0);
    return { ok: true };
  });

  ipcMain.handle('rin:check-updates', async (event) => {
    assertTrustedSender(event);
    if (autoUpdaterInstance) {
      await autoUpdaterInstance.checkForUpdates();
      return { ok: true, mode: 'native-updater' };
    }
    return { ok: true, mode: 'web-ota' };
  });

  ipcMain.handle('rin:set-server-url', (event, rawUrl) => {
    assertTrustedSender(event);
    const valid = validateServerUrl(rawUrl);
    if (!valid) {
      return { ok: false, error: 'Enter a valid https:// URL or http://localhost URL.' };
    }
    writeDesktopConfig({ serverUrl: valid });
    if (mainWindow && !mainWindow.isDestroyed()) {
      void mainWindow.loadURL(valid);
    }
    return { ok: true, serverUrl: valid };
  });

  ipcMain.handle('rin:reset-server-url', (event) => {
    assertTrustedSender(event);
    writeDesktopConfig({ serverUrl: DEFAULT_SERVER_URL });
    if (mainWindow && !mainWindow.isDestroyed()) {
      void mainWindow.loadURL(DEFAULT_SERVER_URL);
    }
    return { ok: true, serverUrl: DEFAULT_SERVER_URL };
  });

  ipcMain.handle('rin:quit', (event) => {
    assertTrustedSender(event);
    isQuitting = true;
    app.quit();
    return { ok: true };
  });
}

app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.on('before-quit', () => {
  isQuitting = true;
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.whenReady().then(() => {
  configurePermissionsAndScreenCapture();
  registerIpcHandlers();
  createSplashWindow();
  createMainWindow();
  createTray();
  initAutoUpdater();
});
