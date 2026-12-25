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
const http = require('http');
const https = require('https');
const path = require('path');
const { fileURLToPath } = require('url');

const APP_ID = 'com.rin.ai.desktop';
const RUNTIME_CONFIG_PATH = path.join(__dirname, 'runtime-config.json');

const ICON_ICO_PATH = path.join(__dirname, 'build', 'icon.ico');
const ICON_PNG_PATH = path.join(__dirname, 'build', 'icon.png');
const SPLASH_PATH = path.join(__dirname, 'splash.html');
const OFFLINE_PATH = path.join(__dirname, 'offline.html');
const PRELOAD_PATH = path.join(__dirname, 'preload.cjs');

const MAX_LOG_BYTES = 2 * 1024 * 1024; // 2 MB per file (keeps current + .1 backup)
const MAX_RECENT_LOGS = 60;
const MAX_LOG_MESSAGE_LEN = 1200;
const SPLASH_TIMEOUT_MS = 15000;
const ROOT_MOUNT_POLL_MS = 750;
const ROOT_MOUNT_MAX_ATTEMPTS = 8; // ~6s grace period for React hydration
const GPU_HEALTHY_RESET_MS = 15000;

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

let gpuFallbackActive = false;
let gpuFallbackReason = 'none';
let mainFrameHttpStatus = null;
let isShowingOffline = false;
let isAppRootMounted = false;
let lastFailure = null;
let blankCheckTimer = null;
let splashSafetyTimer = null;
let gpuHealthyTimer = null;
let persistBoundsTimer = null;
let lastOfflineTransitionAt = 0;
let lastNetErrorLog = { key: '', at: 0 };

const recentLogs = [];

function getConfigFile() {
  return path.join(app.getPath('userData'), 'desktop-config.json');
}

function getLogsDir() {
  return path.join(app.getPath('userData'), 'logs');
}

function getLogFile() {
  return path.join(getLogsDir(), 'rin-desktop.log');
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

function sanitizeUrlForLog(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    if (parsed.protocol === 'file:') {
      return `file:///${path.basename(parsed.pathname || 'local')}`;
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return String(rawUrl || '').split('?')[0].split('#')[0].slice(0, 240);
  }
}

function sanitizeLogText(input) {
  let text = '';
  if (typeof input === 'string') {
    text = input;
  } else {
    try {
      text = JSON.stringify(input);
    } catch {
      text = String(input);
    }
  }

  text = text
    // Redact PEM blocks
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi, '[REDACTED_PRIVATE_KEY]')
    // Redact Authorization headers / Bearer / Basic tokens
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]')
    // Redact Google API keys
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_API_KEY]')
    // Redact JWT tokens
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    // Redact URL query strings and fragments in embedded URLs
    .replace(/(https?:\/\/[^\s"'<>?#]+)\?[^\s"'<>#]*/gi, '$1?[REDACTED]')
    // Redact key/value secrets
    .replace(
      /\b(token|access_?token|id_?token|refresh_?token|api_?key|secret|password|passwd|authorization|cookie|set-cookie|private_?key|x-rin-publish-token)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)/gi,
      '$1$2[REDACTED]'
    )
    // Remove control characters except tabs
    .replace(/[\r\n\u0000-\u0008\u000B\u000C\u000E-\u001F]+/g, ' ')
    .trim();

  if (text.length > MAX_LOG_MESSAGE_LEN) {
    text = `${text.slice(0, MAX_LOG_MESSAGE_LEN)}…`;
  }
  return text;
}

function rotateLogIfNeeded(logFile) {
  try {
    if (!fs.existsSync(logFile)) return;
    const stats = fs.statSync(logFile);
    if (stats.size >= MAX_LOG_BYTES) {
      const backupFile = `${logFile}.1`;
      if (fs.existsSync(backupFile)) {
        fs.unlinkSync(backupFile);
      }
      fs.renameSync(logFile, backupFile);
    }
  } catch {
    // Non-fatal
  }
}

function writeLog(level, source, message, meta) {
  const safeLevel = ['info', 'warn', 'error'].includes(level) ? level : 'info';
  const safeSource = sanitizeLogText(source || 'main').slice(0, 48);
  const safeMessage = sanitizeLogText(message || '');
  const metaSuffix = meta !== undefined ? ` | ${sanitizeLogText(meta)}` : '';
  const entry = `${new Date().toISOString()} [${safeLevel.toUpperCase()}] [${safeSource}] ${safeMessage}${metaSuffix}`;

  recentLogs.push(entry);
  if (recentLogs.length > MAX_RECENT_LOGS) {
    recentLogs.splice(0, recentLogs.length - MAX_RECENT_LOGS);
  }

  try {
    const logsDir = getLogsDir();
    const logFile = getLogFile();
    fs.mkdirSync(logsDir, { recursive: true });
    rotateLogIfNeeded(logFile);
    fs.appendFileSync(logFile, `${entry}\n`, 'utf8');
  } catch {
    // Non-fatal if userData is temporarily unavailable
  }

  if (!app.isPackaged) {
    if (safeLevel === 'error') {
      console.error(entry);
    } else if (safeLevel === 'warn') {
      console.warn(entry);
    } else {
      console.log(entry);
    }
  }
}

// Configure GPU acceleration safely: keep hardware acceleration ON by default,
// and only fall back automatically after repeated GPU crashes or explicit user toggle.
(function configureGpuFallback() {
  const cfg = readDesktopConfig();
  const hasDisableGpuArg = process.argv.includes('--disable-gpu') || process.argv.includes('--safe-graphics');
  const crashCount = Number(cfg.gpuCrashCount || 0);

  if (cfg.gpuFallback === true) {
    gpuFallbackActive = true;
    gpuFallbackReason = 'manual-safe-mode';
    app.disableHardwareAcceleration();
  } else if (hasDisableGpuArg) {
    gpuFallbackActive = true;
    gpuFallbackReason = 'cli-flag';
    app.disableHardwareAcceleration();
  } else if (crashCount >= 2) {
    gpuFallbackActive = true;
    gpuFallbackReason = 'auto-crash-recovery';
    app.disableHardwareAcceleration();
  }
})();

process.on('uncaughtException', (err) => {
  writeLog('error', 'main:uncaught', err?.message || String(err));
});

process.on('unhandledRejection', (reason) => {
  writeLog('error', 'main:rejection', reason?.message || String(reason));
});

function validateServerUrlDetailed(raw) {
  const input = String(raw || '').trim();
  if (!input) {
    return { ok: false, url: null, error: 'Enter a valid https:// URL or http://localhost URL.' };
  }
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return { ok: false, url: null, error: 'Enter a valid https:// URL or http://localhost URL.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, url: null, error: 'Server URL must not include embedded credentials.' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, url: null, error: 'Enter the base server origin only (no query string or fragment).' };
  }
  const host = parsed.hostname.toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    return { ok: false, url: null, error: 'Server URL must use https:// (or http://localhost for local testing).' };
  }
  if (host.startsWith('ais-dev-') && host.endsWith('.run.app')) {
    return {
      ok: false,
      url: null,
      error: 'Private AI Studio dev URLs redirect to a cookie check. Publish RIN AI and use its public https:// URL.',
    };
  }
  return { ok: true, url: parsed.origin, error: null };
}

function validateServerUrl(raw) {
  const res = validateServerUrlDetailed(raw);
  return res.ok ? res.url : null;
}

function readPackagedRuntimeConfig() {
  try {
    const raw = fs.readFileSync(RUNTIME_CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function getDefaultServerUrl() {
  const envUrl = validateServerUrl(process.env.RIN_SERVER_URL);
  if (envUrl) return envUrl;
  const packagedUrl = validateServerUrl(readPackagedRuntimeConfig().serverUrl);
  if (packagedUrl) return packagedUrl;
  return '';
}

function getActiveServerUrl() {
  // Precedence: 1) runtime RIN_SERVER_URL env override, 2) user-saved URL, 3) packaged runtime-config.json
  const envUrl = validateServerUrl(process.env.RIN_SERVER_URL);
  if (envUrl) return envUrl;
  const cfg = readDesktopConfig();
  const savedUrl = validateServerUrl(cfg.serverUrl);
  if (savedUrl) return savedUrl;
  return validateServerUrl(readPackagedRuntimeConfig().serverUrl) || '';
}

function getServerUrlSource() {
  if (validateServerUrl(process.env.RIN_SERVER_URL)) return 'env';
  if (validateServerUrl(readDesktopConfig().serverUrl)) return 'user-config';
  if (validateServerUrl(readPackagedRuntimeConfig().serverUrl)) return 'packaged-config';
  return 'unconfigured';
}

function makeUnconfiguredFailure() {
  return {
    kind: 'not-configured',
    code: null,
    statusCode: null,
    title: 'Production Server URL Not Configured',
    detail:
      'No publicly accessible HTTPS server URL is configured for this desktop build yet. Publish RIN AI to a live public HTTPS URL first, then enter it below.',
    hint:
      'Once published, paste the public https:// URL below and click Save & Connect. For future installers, set RIN_SERVER_URL before running the Windows build.',
    url: '',
  };
}

function isOfflineFileUrl(rawUrl) {
  try {
    const candidate = new URL(rawUrl);
    if (candidate.protocol !== 'file:') return false;
    const candidatePath = path.resolve(fileURLToPath(candidate));
    const expectedPath = path.resolve(OFFLINE_PATH);
    return process.platform === 'win32'
      ? candidatePath.toLowerCase() === expectedPath.toLowerCase()
      : candidatePath === expectedPath;
  } catch {
    return false;
  }
}

function isTrustedRinOrigin(rawUrl) {
  try {
    if (isOfflineFileUrl(rawUrl)) return true;
    const activeUrl = getActiveServerUrl();
    if (!activeUrl) return false;
    const candidate = new URL(rawUrl);
    const activeOrigin = new URL(activeUrl).origin;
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

function isCookieCheckRedirect(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    return parsed.pathname === '/__cookie_check.html' || parsed.pathname.endsWith('/__cookie_check.html');
  } catch {
    return false;
  }
}

function getWindowIconPath() {
  if (process.platform === 'win32' && fs.existsSync(ICON_ICO_PATH)) return ICON_ICO_PATH;
  if (fs.existsSync(ICON_PNG_PATH)) return ICON_PNG_PATH;
  return undefined;
}

function classifyHttpFailure(url, statusCode) {
  let hostname = '';
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    hostname = '';
  }

  if (statusCode === 404) {
    if (hostname.startsWith('ais-pre-') && hostname.endsWith('.run.app')) {
      return {
        kind: 'unpublished-preview',
        statusCode,
        title: 'Hosted RIN URL Returned HTTP 404',
        detail:
          'The default AI Studio preview address responded with an empty HTTP 404 page instead of RIN AI. Publish RIN AI to a live public HTTPS URL and enter it below to connect.',
        hint: 'Once your app is published, paste its public https:// URL into "Custom RIN server URL" below and click Save & Connect.',
        url: sanitizeUrlForLog(url),
      };
    }
    return {
      kind: 'http-404',
      statusCode,
      title: 'RIN AI Server Returned HTTP 404',
      detail: 'The configured server URL returned 404 Not Found. Confirm that RIN AI is deployed and reachable at this address.',
      hint: 'Verify the server URL below or switch to a live HTTPS deployment (or http://localhost:3000 for local testing).',
      url: sanitizeUrlForLog(url),
    };
  }

  if (statusCode === 401 || statusCode === 403) {
    return {
      kind: 'http-auth',
      statusCode,
      title: `Server Access Blocked (HTTP ${statusCode})`,
      detail: 'The server refused the request before loading RIN AI. The desktop app needs a publicly reachable web frontend; sign-in happens inside RIN via Firebase.',
      hint: 'Make sure the hosted RIN AI URL allows public access without an external proxy login screen.',
      url: sanitizeUrlForLog(url),
    };
  }

  if (statusCode >= 500) {
    return {
      kind: 'http-5xx',
      statusCode,
      title: `RIN AI Server Error (HTTP ${statusCode})`,
      detail: 'The RIN server encountered an internal error while responding. It may be restarting or temporarily unavailable.',
      hint: 'Wait a few seconds and retry. RIN will reconnect automatically as soon as the server responds normally.',
      url: sanitizeUrlForLog(url),
    };
  }

  return {
    kind: `http-${statusCode}`,
    statusCode,
    title: `Could Not Load RIN AI (HTTP ${statusCode})`,
    detail: `The server returned an unexpected HTTP ${statusCode} response.`,
    hint: 'Check the server status and try again, or open the diagnostic logs for details.',
    url: sanitizeUrlForLog(url),
  };
}

function classifyNetworkFailure(url, errorCode, description) {
  const desc = String(description || 'Network error');
  let title = 'Unable to Reach RIN AI';
  let detail = `Connection failed (${desc}). Check your internet connection and verify the server URL.`;

  if (desc.includes('ERR_INTERNET_DISCONNECTED')) {
    title = 'No Internet Connection';
    detail = 'Your PC appears to be offline. RIN AI will reconnect automatically once internet access returns.';
  } else if (desc.includes('ERR_NAME_NOT_RESOLVED')) {
    title = 'Server Address Not Found';
    detail = 'DNS could not resolve the RIN server hostname. Check your internet connection or verify the configured URL.';
  } else if (desc.includes('ERR_CONNECTION_REFUSED')) {
    title = 'Connection Refused';
    detail = 'The server refused the connection. If using localhost, confirm the RIN server is running on that port.';
  } else if (desc.includes('ERR_CONNECTION_TIMED_OUT') || desc.includes('ERR_TIMED_OUT')) {
    title = 'Connection Timed Out';
    detail = 'The RIN server took too long to respond. Retry in a moment or verify your network/firewall settings.';
  } else if (desc.includes('ERR_CERT_')) {
    title = 'Secure Connection (TLS) Error';
    detail = `Windows/Chromium rejected the server certificate (${desc}). Verify the URL uses a valid HTTPS certificate and your system clock is correct.`;
  }

  return {
    kind: 'network-error',
    code: errorCode,
    statusCode: null,
    title,
    detail,
    hint: 'Your conversations, memories, and settings remain safely stored on your account.',
    url: sanitizeUrlForLog(url),
  };
}

function makeCookieGateFailure(url) {
  return {
    kind: 'auth-gate',
    statusCode: 302,
    title: 'Private Development URL Detected',
    detail:
      'This URL redirects to AI Studio’s browser cookie check and cannot run inside the standalone Windows desktop app.',
    hint: 'Publish RIN AI to a live public HTTPS URL (or use http://localhost:3000 for local development) and save it below.',
    url: sanitizeUrlForLog(url),
  };
}

function clearNavigationTimers() {
  if (blankCheckTimer) {
    clearTimeout(blankCheckTimer);
    blankCheckTimer = null;
  }
  if (splashSafetyTimer) {
    clearTimeout(splashSafetyTimer);
    splashSafetyTimer = null;
  }
}

function clearGpuHealthyTimer() {
  if (gpuHealthyTimer) {
    clearTimeout(gpuHealthyTimer);
    gpuHealthyTimer = null;
  }
}

function scheduleGpuHealthyReset() {
  clearGpuHealthyTimer();
  const cfg = readDesktopConfig();
  if (!cfg.gpuCrashCount) return;
  gpuHealthyTimer = setTimeout(() => {
    const latest = readDesktopConfig();
    if (latest.gpuCrashCount && !latest.gpuFallback) {
      writeDesktopConfig({ gpuCrashCount: 0 });
      writeLog('info', 'gpu', 'Reset GPU crash counter after stable startup');
    }
  }, GPU_HEALTHY_RESET_MS);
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
      writeLog('info', 'updater', 'Checking for desktop shell updates');
      sendUpdateStatus({ state: 'checking', message: 'Checking for desktop app updates…' });
    });
    autoUpdater.on('update-available', (info) => {
      writeLog('info', 'updater', `Update available: v${info.version}`);
      sendUpdateStatus({
        state: 'available',
        version: info.version,
        message: `Desktop shell update v${info.version} available.`,
      });
    });
    autoUpdater.on('update-not-available', () => {
      writeLog('info', 'updater', 'Desktop shell is up to date');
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
      writeLog('info', 'updater', `Update downloaded: v${info.version}`);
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
    autoUpdater.on('error', (err) => {
      writeLog('warn', 'updater', 'Desktop updater unavailable; web OTA remains active', err?.message || '');
      sendUpdateStatus({ state: 'idle', message: '' });
    });
  } catch (err) {
    writeLog('warn', 'updater', 'Failed to initialize electron-updater', err?.message || '');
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

  // Log HTTP >= 400 on main frame & failed network requests (without query strings or secrets).
  ses.webRequest.onCompleted((details) => {
    if (details.resourceType === 'mainFrame') {
      if (!isOfflineFileUrl(details.url)) {
        mainFrameHttpStatus = details.statusCode;
        writeLog(
          details.statusCode >= 400 ? 'error' : 'info',
          'net:main',
          `HTTP ${details.statusCode} ${sanitizeUrlForLog(details.url)}`
        );
      }
    } else if (details.statusCode >= 400) {
      writeLog('warn', 'net:http', `HTTP ${details.statusCode} (${details.resourceType}) ${sanitizeUrlForLog(details.url)}`);
    }
  });

  ses.webRequest.onErrorOccurred((details) => {
    if (details.error === 'net::ERR_ABORTED' || details.error === 'net::ERR_CACHE_MISS') return;
    if (isOfflineFileUrl(details.url)) return;
    const key = `${details.error}|${details.resourceType}|${sanitizeUrlForLog(details.url)}`;
    const now = Date.now();
    if (lastNetErrorLog.key === key && now - lastNetErrorLog.at < 5000) return;
    lastNetErrorLog = { key, at: now };
    writeLog(
      details.resourceType === 'mainFrame' ? 'error' : 'warn',
      'net:error',
      `${details.error} (${details.resourceType}) ${sanitizeUrlForLog(details.url)}`
    );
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
      } catch (err) {
        writeLog('error', 'capture', 'Screen capture handler failed', err?.message || '');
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

function showOfflineRecovery(failure) {
  clearNavigationTimers();
  clearGpuHealthyTimer();

  const now = Date.now();
  if (isShowingOffline && now - lastOfflineTransitionAt < 900 && lastFailure?.kind === failure?.kind) {
    return;
  }
  lastOfflineTransitionAt = now;

  lastFailure = {
    kind: failure?.kind || 'unknown',
    code: failure?.code ?? null,
    statusCode: failure?.statusCode ?? null,
    title: failure?.title || 'Can’t Reach RIN AI Right Now',
    detail: failure?.detail || 'Check your connection or server configuration and try again.',
    hint: failure?.hint || 'Your conversations, memories, and settings remain safely stored on your account.',
    url: sanitizeUrlForLog(failure?.url || getActiveServerUrl()),
    timestamp: new Date().toISOString(),
  };

  isShowingOffline = true;
  isAppRootMounted = false;
  writeLog('error', 'recovery', `${lastFailure.title} (${lastFailure.kind})`, {
    statusCode: lastFailure.statusCode,
    code: lastFailure.code,
    url: lastFailure.url,
  });

  if (!mainWindow || mainWindow.isDestroyed()) return;

  const currentUrl = mainWindow.webContents.getURL() || '';
  if (isOfflineFileUrl(currentUrl)) {
    mainWindow.webContents.send('rin:failure-updated', lastFailure);
    closeSplashAndShowMain();
    return;
  }

  void mainWindow.loadFile(OFFLINE_PATH).catch((err) => {
    writeLog('error', 'recovery', 'Failed to load offline recovery page', err?.message || '');
    closeSplashAndShowMain();
  });
}

function loadRinServer(targetUrl) {
  const validUrl = validateServerUrl(targetUrl || getActiveServerUrl());
  if (!validUrl) {
    showOfflineRecovery(makeUnconfiguredFailure());
    return;
  }
  clearNavigationTimers();
  clearGpuHealthyTimer();
  mainFrameHttpStatus = null;
  isShowingOffline = false;
  isAppRootMounted = false;
  writeLog('info', 'nav', `Loading RIN server ${sanitizeUrlForLog(validUrl)}`);

  if (!mainWindow || mainWindow.isDestroyed()) return;

  splashSafetyTimer = setTimeout(() => {
    if (!isAppRootMounted && !isShowingOffline) {
      showOfflineRecovery({
        kind: 'timeout',
        statusCode: mainFrameHttpStatus,
        title: 'RIN AI Took Too Long to Start',
        detail: 'The server did not finish loading the RIN interface within 15 seconds.',
        hint: 'Check your internet connection, retry, or inspect the diagnostic logs for details.',
        url: validUrl,
      });
    }
  }, SPLASH_TIMEOUT_MS);

  void mainWindow.loadURL(validUrl).catch((err) => {
    // ERR_ABORTED occurs naturally when another navigation interrupts.
    if (err && String(err.code || err.message || '').includes('ERR_ABORTED')) return;
    showOfflineRecovery(classifyNetworkFailure(validUrl, err?.errno ?? -1, err?.code || err?.message || 'LOAD_FAILED'));
  });
}

function verifyMountedDomAndReveal(attempt, pageUrl) {
  if (!mainWindow || mainWindow.isDestroyed() || isShowingOffline) return;

  mainWindow.webContents
    .executeJavaScript(
      `(() => {
        const bodyTextLen = document.body ? (document.body.innerHTML || '').trim().length : 0;
        const root = document.getElementById('root');
        return {
          bodyLen: bodyTextLen,
          hasRoot: Boolean(root),
          rootChildren: root ? root.children.length : 0,
          readyState: document.readyState,
        };
      })()`,
      true
    )
    .then((probe) => {
      if (isShowingOffline) return;

      if (!probe || probe.bodyLen === 0) {
        showOfflineRecovery({
          kind: 'empty-response',
          statusCode: mainFrameHttpStatus,
          title: 'Server Returned an Empty Page',
          detail:
            'The configured RIN URL finished loading with zero HTML content. This commonly happens when an unconfigured or unpublished host returns an empty 404 page.',
          hint: 'Confirm your public RIN AI HTTPS URL is live and enter it below.',
          url: pageUrl,
        });
        return;
      }

      if (probe.hasRoot && probe.rootChildren > 0) {
        clearNavigationTimers();
        isAppRootMounted = true;
        isShowingOffline = false;
        lastFailure = null;
        writeLog('info', 'render', `RIN interface mounted cleanly (rootChildren=${probe.rootChildren})`, sanitizeUrlForLog(pageUrl));
        closeSplashAndShowMain();
        scheduleGpuHealthyReset();
        return;
      }

      if (attempt >= ROOT_MOUNT_MAX_ATTEMPTS) {
        showOfflineRecovery({
          kind: 'render-blank',
          statusCode: mainFrameHttpStatus,
          title: 'RIN AI Interface Failed to Render',
          detail:
            'The page HTML loaded, but the RIN interface did not finish starting. A JavaScript error, blocked script, or graphics driver issue may have prevented rendering.',
          hint: 'Try opening the diagnostic logs below or restarting in Safe Graphics Mode.',
          url: pageUrl,
        });
        return;
      }

      blankCheckTimer = setTimeout(() => verifyMountedDomAndReveal(attempt + 1, pageUrl), ROOT_MOUNT_POLL_MS);
    })
    .catch((err) => {
      writeLog('warn', 'render', 'DOM health check failed', err?.message || '');
      if (attempt >= ROOT_MOUNT_MAX_ATTEMPTS) {
        showOfflineRecovery({
          kind: 'render-blank',
          statusCode: mainFrameHttpStatus,
          title: 'RIN AI Interface Did Not Respond',
          detail: 'Could not verify that the RIN AI interface finished rendering.',
          hint: 'Retry the connection, inspect diagnostic logs, or enable Safe Graphics Mode.',
          url: pageUrl,
        });
        return;
      }
      blankCheckTimer = setTimeout(() => verifyMountedDomAndReveal(attempt + 1, pageUrl), ROOT_MOUNT_POLL_MS);
    });
}

function probeServerUrl(rawUrl, redirectsLeft = 5) {
  return new Promise((resolve) => {
    const valid = validateServerUrl(rawUrl);
    if (!valid && redirectsLeft === 5) {
      resolve({ ok: false, kind: 'invalid-url', error: 'Enter a valid https:// URL or http://localhost URL.' });
      return;
    }

    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      resolve({ ok: false, kind: 'invalid-url', error: 'Malformed server URL.' });
      return;
    }

    if (isCookieCheckRedirect(parsed.href)) {
      resolve({
        ok: false,
        redirectToCookieCheck: true,
        statusCode: 302,
        finalUrl: sanitizeUrlForLog(parsed.href),
        ...makeCookieGateFailure(parsed.href),
      });
      return;
    }

    const client = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = client.request(
      parsed.href,
      {
        method: 'GET',
        timeout: 8000,
        headers: {
          'User-Agent': `RIN-AI-Desktop/${app.getVersion()}`,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        },
      },
      (res) => {
        const statusCode = Number(res.statusCode || 0);
        const location = res.headers?.location;

        if (statusCode >= 300 && statusCode < 400 && location) {
          res.resume();
          let nextUrl = '';
          try {
            nextUrl = new URL(location, parsed.href).href;
          } catch {
            finish({
              ok: false,
              statusCode,
              finalUrl: sanitizeUrlForLog(parsed.href),
              title: 'Invalid Server Redirect',
              detail: 'The server returned a redirect that could not be parsed.',
            });
            return;
          }

          if (isCookieCheckRedirect(nextUrl)) {
            finish({
              ok: false,
              redirectToCookieCheck: true,
              statusCode,
              finalUrl: sanitizeUrlForLog(nextUrl),
              ...makeCookieGateFailure(nextUrl),
            });
            return;
          }

          if (redirectsLeft <= 0) {
            finish({
              ok: false,
              statusCode,
              finalUrl: sanitizeUrlForLog(nextUrl),
              title: 'Too Many Redirects',
              detail: 'The server redirected too many times before serving RIN AI.',
            });
            return;
          }

          probeServerUrl(nextUrl, redirectsLeft - 1).then(finish);
          return;
        }

        let bodyBytes = 0;
        let sample = '';
        res.on('data', (chunk) => {
          bodyBytes += chunk.length;
          if (sample.length < 2048) {
            sample += chunk.toString('utf8', 0, Math.min(chunk.length, 2048 - sample.length));
          }
          if (bodyBytes >= 65536) {
            res.destroy();
          }
        });

        const finalizeBody = () => {
          if (statusCode >= 400) {
            finish({
              ok: false,
              statusCode,
              bodyBytes,
              finalUrl: sanitizeUrlForLog(parsed.href),
              ...classifyHttpFailure(parsed.href, statusCode),
            });
            return;
          }

          if (bodyBytes === 0) {
            finish({
              ok: false,
              kind: 'empty-response',
              statusCode,
              bodyBytes,
              finalUrl: sanitizeUrlForLog(parsed.href),
              title: 'Server Returned an Empty Page',
              detail: 'The server responded with 0 bytes of content.',
            });
            return;
          }

          const looksLikeHtml = /<!doctype html|<html|<div[^>]*id=["']root["']/i.test(sample);
          finish({
            ok: true,
            statusCode,
            bodyBytes,
            looksLikeHtml,
            finalUrl: sanitizeUrlForLog(parsed.href),
          });
        };

        res.on('end', finalizeBody);
        res.on('close', finalizeBody);
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('ETIMEDOUT'));
    });

    req.on('error', (err) => {
      const code = String(err?.code || err?.message || 'NETWORK_ERROR');
      const failure = classifyNetworkFailure(parsed.href, err?.errno ?? -1, code);
      finish({
        ok: false,
        bodyBytes: 0,
        finalUrl: sanitizeUrlForLog(parsed.href),
        ...failure,
      });
    });

    req.end();
  });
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
    if (persistBoundsTimer) clearTimeout(persistBoundsTimer);
    persistBoundsTimer = setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      writeDesktopConfig({
        isMaximized: mainWindow.isMaximized(),
        windowBounds: mainWindow.isMaximized() ? readDesktopConfig().windowBounds : mainWindow.getBounds(),
      });
    }, 300);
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
    clearNavigationTimers();
    clearGpuHealthyTimer();
    mainWindow = null;
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    writeLog('error', 'renderer:gone', `Reason=${details?.reason || 'unknown'} exitCode=${details?.exitCode ?? 'n/a'}`);
    if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) {
      showOfflineRecovery({
        kind: 'renderer-crash',
        statusCode: null,
        title: 'RIN AI Display Process Stopped',
        detail: `The renderer process stopped unexpectedly (${details?.reason || 'unknown'}).`,
        hint: 'Click Retry Connection, or toggle Safe Graphics Mode if this keeps happening.',
        url: getActiveServerUrl(),
      });
    }
  });

  mainWindow.webContents.on('unresponsive', () => {
    writeLog('warn', 'renderer', 'Main window became unresponsive');
  });

  mainWindow.webContents.on('responsive', () => {
    writeLog('info', 'renderer', 'Main window became responsive again');
  });

  mainWindow.webContents.on('console-message', (event, legacyLevel, legacyMessage, legacyLine, legacySourceId) => {
    const isModernObj = event && typeof event === 'object' && 'message' in event && typeof event.level === 'string';
    const rawLevel = isModernObj ? event.level : legacyLevel;
    const msg = isModernObj ? event.message : legacyMessage;
    const line = isModernObj ? event.lineNumber : legacyLine;
    const sourceId = isModernObj ? event.sourceId : legacySourceId;

    const isError = rawLevel === 'error' || Number(rawLevel) >= 3;
    const isWarn = rawLevel === 'warning' || Number(rawLevel) === 2;
    if (!isError && !isWarn) return;

    const safeSource = sourceId ? `${sanitizeUrlForLog(sourceId)}:${line || 0}` : 'renderer';
    writeLog(isError ? 'error' : 'warn', 'console', msg, safeSource);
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
    if (isCookieCheckRedirect(targetUrl)) {
      event.preventDefault();
      showOfflineRecovery(makeCookieGateFailure(targetUrl));
      return;
    }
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

  mainWindow.webContents.on('did-redirect-navigation', (_event, targetUrl, _isInPlace, isMainFrame) => {
    if (!isMainFrame) return;
    if (isCookieCheckRedirect(targetUrl)) {
      showOfflineRecovery(makeCookieGateFailure(targetUrl));
    }
  });

  mainWindow.webContents.on('did-navigate', (_event, targetUrl, httpResponseCode) => {
    if (isOfflineFileUrl(targetUrl)) {
      isShowingOffline = true;
      return;
    }
    if (isCookieCheckRedirect(targetUrl)) {
      showOfflineRecovery(makeCookieGateFailure(targetUrl));
      return;
    }
    const status = Number(httpResponseCode || 0);
    if (status >= 400) {
      mainFrameHttpStatus = status;
      showOfflineRecovery(classifyHttpFailure(targetUrl, status));
    }
  });

  mainWindow.webContents.on('did-finish-load', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const currentUrl = mainWindow.webContents.getURL() || '';

    if (isOfflineFileUrl(currentUrl)) {
      isShowingOffline = true;
      clearNavigationTimers();
      closeSplashAndShowMain();
      return;
    }

    if (isCookieCheckRedirect(currentUrl)) {
      showOfflineRecovery(makeCookieGateFailure(currentUrl));
      return;
    }

    if (mainFrameHttpStatus && mainFrameHttpStatus >= 400) {
      showOfflineRecovery(classifyHttpFailure(currentUrl, mainFrameHttpStatus));
      return;
    }

    verifyMountedDomAndReveal(0, currentUrl);
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDesc, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 /* ERR_ABORTED */) return;
    if (validatedURL && isOfflineFileUrl(validatedURL)) return;
    showOfflineRecovery(classifyNetworkFailure(validatedURL || getActiveServerUrl(), errorCode, errorDesc));
  });

  loadRinServer(getActiveServerUrl());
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
            loadRinServer(getActiveServerUrl());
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
        label: 'Open Diagnostic Logs',
        click: () => {
          try {
            fs.mkdirSync(getLogsDir(), { recursive: true });
            void shell.openPath(getLogsDir());
          } catch {
            // Non-fatal
          }
        },
      },
      {
        label: 'Safe Graphics Mode',
        type: 'checkbox',
        checked: Boolean(readDesktopConfig().gpuFallback),
        click: (menuItem) => {
          const next = Boolean(menuItem.checked);
          writeDesktopConfig({ gpuFallback: next, gpuCrashCount: 0 });
          writeLog('info', 'gpu', `Safe Graphics Mode set to ${next} via tray; relaunching`);
          isQuitting = true;
          app.relaunch();
          app.exit(0);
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
  } catch (err) {
    writeLog('warn', 'tray', 'Could not create system tray icon', err?.message || '');
    tray = null;
  }
}

function getDiagnosticsSnapshot() {
  const cfg = readDesktopConfig();
  return {
    appName: app.getName(),
    version: app.getVersion(),
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    nodeVersion: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged,
    serverUrl: getActiveServerUrl(),
    defaultServerUrl: getDefaultServerUrl(),
    serverUrlSource: getServerUrlSource(),
    gpuFallbackActive,
    gpuFallbackReason,
    gpuFallbackConfigured: Boolean(cfg.gpuFallback),
    gpuCrashCount: Number(cfg.gpuCrashCount || 0),
    logsDir: getLogsDir(),
    logFile: getLogFile(),
    lastFailure,
    recentLogs: recentLogs.slice(-30),
  };
}

function registerIpcHandlers() {
  const assertTrustedSender = (event) => {
    const senderUrl = event?.senderFrame?.url || event?.sender?.getURL() || '';
    if (!isTrustedRinOrigin(senderUrl)) {
      writeLog('warn', 'ipc', 'Blocked untrusted IPC sender', sanitizeUrlForLog(senderUrl));
      throw new Error('Untrusted IPC sender origin.');
    }
  };

  ipcMain.handle('rin:get-info', (event) => {
    assertTrustedSender(event);
    const cfg = readDesktopConfig();
    return {
      isDesktop: true,
      appName: app.getName(),
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      serverUrl: getActiveServerUrl(),
      defaultServerUrl: getDefaultServerUrl(),
      serverUrlSource: getServerUrlSource(),
      packaged: app.isPackaged,
      gpuFallbackActive,
      gpuFallbackConfigured: Boolean(cfg.gpuFallback),
      gpuCrashCount: Number(cfg.gpuCrashCount || 0),
      logsDir: getLogsDir(),
      logFile: getLogFile(),
    };
  });

  ipcMain.handle('rin:get-diagnostics', (event) => {
    assertTrustedSender(event);
    return getDiagnosticsSnapshot();
  });

  ipcMain.handle('rin:open-logs-folder', async (event) => {
    assertTrustedSender(event);
    const dir = getLogsDir();
    try {
      fs.mkdirSync(dir, { recursive: true });
      const errMsg = await shell.openPath(dir);
      return { ok: !errMsg, path: dir, error: errMsg || undefined };
    } catch (err) {
      return { ok: false, path: dir, error: err?.message || 'Could not open logs folder.' };
    }
  });

  ipcMain.handle('rin:check-server', async (event, rawUrl) => {
    assertTrustedSender(event);
    if (rawUrl) {
      const checked = validateServerUrlDetailed(rawUrl);
      if (!checked.ok) {
        return { ok: false, kind: 'invalid-url', error: checked.error };
      }
      return probeServerUrl(checked.url);
    }
    const active = getActiveServerUrl();
    if (!active) {
      return { ok: false, ...makeUnconfiguredFailure() };
    }
    return probeServerUrl(active);
  });

  ipcMain.handle('rin:toggle-gpu-fallback', (event, explicit) => {
    assertTrustedSender(event);
    const cfg = readDesktopConfig();
    const next = typeof explicit === 'boolean' ? explicit : !Boolean(cfg.gpuFallback);
    writeDesktopConfig({ gpuFallback: next, gpuCrashCount: 0 });
    writeLog('info', 'gpu', `Safe Graphics Mode set to ${next}; relaunching`);
    isQuitting = true;
    app.relaunch();
    app.exit(0);
    return { ok: true, gpuFallback: next };
  });

  ipcMain.handle('rin:log-event', (event, payload) => {
    assertTrustedSender(event);
    if (!payload || typeof payload !== 'object') return { ok: false };
    writeLog(
      payload.level === 'error' ? 'error' : payload.level === 'warn' ? 'warn' : 'info',
      `renderer:${String(payload.source || 'app').slice(0, 24)}`,
      payload.message || ''
    );
    return { ok: true };
  });

  ipcMain.handle('rin:reload', (event) => {
    assertTrustedSender(event);
    if (mainWindow && !mainWindow.isDestroyed()) {
      loadRinServer(getActiveServerUrl());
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
    const checked = validateServerUrlDetailed(rawUrl);
    if (!checked.ok) {
      return { ok: false, error: checked.error };
    }
    writeDesktopConfig({ serverUrl: checked.url });
    writeLog('info', 'config', `Updated server URL to ${checked.url}`);
    if (mainWindow && !mainWindow.isDestroyed()) {
      loadRinServer(checked.url);
    }
    return { ok: true, serverUrl: checked.url };
  });

  ipcMain.handle('rin:reset-server-url', (event) => {
    assertTrustedSender(event);
    const defaultUrl = getDefaultServerUrl();
    writeDesktopConfig({ serverUrl: defaultUrl });
    writeLog('info', 'config', defaultUrl ? `Reset server URL to default ${defaultUrl}` : 'Cleared custom server URL (no default configured)');
    if (mainWindow && !mainWindow.isDestroyed()) {
      loadRinServer(defaultUrl);
    }
    return { ok: true, serverUrl: defaultUrl };
  });

  ipcMain.handle('rin:quit', (event) => {
    assertTrustedSender(event);
    isQuitting = true;
    app.quit();
    return { ok: true };
  });
}

app.on('child-process-gone', (_event, details) => {
  writeLog('error', 'process:gone', `type=${details?.type} reason=${details?.reason} exitCode=${details?.exitCode ?? 'n/a'}`);
  if (details?.type === 'GPU' && details?.reason !== 'clean-exit') {
    const cfg = readDesktopConfig();
    const nextCrashCount = Number(cfg.gpuCrashCount || 0) + 1;
    writeDesktopConfig({ gpuCrashCount: nextCrashCount });
    if (nextCrashCount >= 2 && !gpuFallbackActive) {
      writeLog('warn', 'gpu', 'Repeated GPU crashes detected; Safe Graphics Mode will activate automatically on next launch');
    }
  }
});

app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  writeLog('info', 'main', 'Application exiting');
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.whenReady().then(() => {
  writeLog('info', 'startup', 'RIN AI Desktop starting', {
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged,
    gpuFallbackActive,
    gpuFallbackReason,
    serverUrl: getActiveServerUrl() || '(not configured)',
    serverUrlSource: getServerUrlSource(),
  });
  configurePermissionsAndScreenCapture();
  registerIpcHandlers();
  createSplashWindow();
  createMainWindow();
  createTray();
  initAutoUpdater();
});
