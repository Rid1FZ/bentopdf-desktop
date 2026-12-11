'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  app,
  BrowserWindow,
  Menu,
  nativeTheme,
  net,
  protocol,
  session,
  shell,
} = require('electron');

const APP_SCHEME = 'app';
const APP_HOST = 'bentopdf';
const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
const APP_URL = `${APP_ORIGIN}/`;
const env = process.env;
const isLinux = process.platform === 'linux';

// Built BentoPDF `dist/` lives in ./app (dev) or <resources>/app (packaged)
const ROOT = path.resolve(
  app.isPackaged ? path.join(process.resourcesPath, 'app') : path.join(__dirname, 'app')
);

// LibreOffice WASM needs SharedArrayBuffer -> secure context + cross-origin isolation
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

// --------------------------------------------------------------------------
// Chromium switches (must run before app is ready; each switch name may only
// be appended ONCE because a second appendSwitch overwrites the first).
//
// Env knobs:
//   BENTOPDF_SAFE_GPU=1     skip GPU rasterization / zero-copy flags
//   BENTOPDF_LOW_MEMORY=1   cap V8 old-space heap at 1024 MB (may limit huge PDFs)
// --------------------------------------------------------------------------
nativeTheme.themeSource = 'system';

const enableFeatures = [];
const disableFeatures = [
  'HardwareMediaKeyHandling', // PDF app never needs OS media keys
  'MediaSessionService',      // no MPRIS / OS media widget entries
];

if (isLinux) {
  enableFeatures.push('OverlayScrollbar');
  disableFeatures.push('Vulkan'); // silences the Wayland/Vulkan warning
}

if (!env.BENTOPDF_SAFE_GPU) {
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
  app.commandLine.appendSwitch('enable-gpu-rasterization');
  app.commandLine.appendSwitch('enable-zero-copy');
  enableFeatures.push('CanvasOopRasterization'); // faster PDF.js canvas rendering
}

// Local assets are already on disk; keep Chromium's HTTP cache tiny (16 MB).
app.commandLine.appendSwitch('disk-cache-size', String(16 * 1024 * 1024));
if (enableFeatures.length) {
  app.commandLine.appendSwitch('enable-features', enableFeatures.join(','));
}
if (disableFeatures.length) {
  app.commandLine.appendSwitch('disable-features', disableFeatures.join(','));
}

// Optimize V8 code cache for smaller memory footprint without breaking heavy WASM runs.
// Note: intentionally omit `disable-site-isolation-trials` so COOP/COEP SharedArrayBuffer stays active.
const jsFlags = ['--optimize-for-size'];
if (env.BENTOPDF_LOW_MEMORY) jsFlags.push('--max-old-space-size=1024');
app.commandLine.appendSwitch('js-flags', jsFlags.join(' '));

// --------------------------------------------------------------------------
// Static protocol constants & cache
// --------------------------------------------------------------------------
const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm', // required for WebAssembly.instantiateStreaming
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.gz': 'application/gzip',
};

const IMMUTABLE_EXTS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.wasm',
  '.svg',
  '.png',
  '.webp',
  '.woff2',
  '.ttf',
  '.gz',
]);

// Packaged `app/` is read-only; cache resolved file paths to skip repeated stat syscalls.
const resolvedPathCache = new Map();
const MAX_PATH_CACHE_ENTRIES = 1024;

let mainWindow = null;
let lastSavedStateJson = null;

// --------------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------------
function isAppOrigin(value) {
  if (!value || typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === `${APP_SCHEME}:` && parsed.hostname === APP_HOST;
  } catch {
    return false;
  }
}

function openExternal(url) {
  try {
    const { protocol: proto } = new URL(url);
    if (['https:', 'http:', 'mailto:'].includes(proto)) {
      shell.openExternal(url);
    }
  } catch {
    /* ignore malformed URLs */
  }
}

async function resolveFile(urlPath) {
  if (app.isPackaged && resolvedPathCache.has(urlPath)) {
    return resolvedPathCache.get(urlPath);
  }

  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }

  const target = path.normalize(path.join(ROOT, decoded));
  if (target !== ROOT && !target.startsWith(ROOT + path.sep)) return null; // no traversal

  let found = null;
  for (const candidate of [target, `${target}.html`, path.join(target, 'index.html')]) {
    try {
      const stat = await fs.promises.stat(candidate);
      if (stat.isFile()) {
        found = candidate;
        break;
      }
    } catch {
      /* try next candidate */
    }
  }

  if (app.isPackaged) {
    if (resolvedPathCache.size >= MAX_PATH_CACHE_ENTRIES) {
      const oldestKey = resolvedPathCache.keys().next().value;
      if (oldestKey !== undefined) resolvedPathCache.delete(oldestKey);
    }
    resolvedPathCache.set(urlPath, found);
  }
  return found;
}

// --------------------------------------------------------------------------
// Window state (dirty-checked, non-blocking writes on close; sync on quit)
// --------------------------------------------------------------------------
const stateFile = () => path.join(app.getPath('userData'), 'window-state.json');

function loadWindowState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    lastSavedStateJson = JSON.stringify({
      width: parsed.width,
      height: parsed.height,
      maximized: parsed.maximized,
    });
    return parsed;
  } catch {
    return {};
  }
}

function saveWindowState(win, { sync = false } = {}) {
  if (!win || win.isDestroyed()) return;
  try {
    const maximized = win.isMaximized();
    const { width, height } = maximized ? win.getNormalBounds() : win.getBounds();
    const serialized = JSON.stringify({ width, height, maximized });
    if (serialized === lastSavedStateJson) return;
    lastSavedStateJson = serialized;
    if (sync) {
      fs.writeFileSync(stateFile(), serialized);
    } else {
      fs.promises.writeFile(stateFile(), serialized).catch(() => {
        /* non-fatal */
      });
    }
  } catch {
    /* non-fatal */
  }
}

// --------------------------------------------------------------------------
// Session permissions & spellchecker
// --------------------------------------------------------------------------
const ALLOWED_PERMISSIONS = new Set([
  'clipboard-read',
  'clipboard-sanitized-write',
  'fullscreen',
]);

function setupSession(ses) {
  // Prevent loading Hunspell dictionaries into RAM or downloading .bdic files to disk.
  ses.setSpellCheckerEnabled(false);

  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const trusted =
      isAppOrigin(details?.requestingUrl) || isAppOrigin(details?.securityOrigin);
    callback(ALLOWED_PERMISSIONS.has(permission) && trusted);
  });

  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
    const trusted =
      isAppOrigin(details?.requestingUrl) ||
      isAppOrigin(details?.securityOrigin) ||
      isAppOrigin(requestingOrigin);
    return ALLOWED_PERMISSIONS.has(permission) && trusted;
  });
}

// --------------------------------------------------------------------------
// Window
// --------------------------------------------------------------------------
function focusWindow(win) {
  if (!win || win.isDestroyed()) return false;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
  return true;
}

function defaultBackgroundColor() {
  return nativeTheme.shouldUseDarkColors ? '#111827' : '#ffffff';
}

function attachNavigationHandlers(win) {
  const wc = win.webContents;

  wc.setWindowOpenHandler(({ url }) => {
    const isInternal = isAppOrigin(url);
    const isBlobOrData = url.startsWith('blob:') || url.startsWith('data:');

    if (isInternal || isBlobOrData) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          autoHideMenuBar: true,
          backgroundColor: defaultBackgroundColor(),
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            spellcheck: false,
            v8CacheOptions: 'bypassHeatCheck',
          },
        },
      };
    }

    openExternal(url);
    return { action: 'deny' };
  });

  wc.on('did-create-window', (childWin) => {
    attachNavigationHandlers(childWin);
  });

  wc.on('will-navigate', (event, url) => {
    if (isAppOrigin(url) || url.startsWith('blob:') || url.startsWith('data:')) return;
    event.preventDefault();
    openExternal(url);
  });
}

function createWindow() {
  const state = loadWindowState();

  const win = new BrowserWindow({
    width: state.width || 1280,
    height: state.height || 860,
    autoHideMenuBar: true,
    show: false, // reveal on first paint to avoid flashing an empty frame
    backgroundColor: defaultBackgroundColor(),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      v8CacheOptions: 'bypassHeatCheck', // cache compiled JS on first run for faster warm starts
    },
  });

  mainWindow = win;
  if (state.maximized) win.maximize();

  let revealed = false;
  let showFallbackTimer = null;

  const clearFallback = () => {
    if (showFallbackTimer) {
      clearTimeout(showFallbackTimer);
      showFallbackTimer = null;
    }
  };

  const reveal = () => {
    if (revealed) return;
    revealed = true;
    clearFallback();
    if (!win.isDestroyed()) win.show();
  };

  win.once('ready-to-show', reveal);
  showFallbackTimer = setTimeout(reveal, 8000);
  win.once('closed', () => {
    clearFallback();
    if (mainWindow === win) mainWindow = null;
  });

  attachNavigationHandlers(win);

  const wc = win.webContents;

  // Recover from renderer crashes / OOM (e.g. if a massive PDF exhausts WASM memory)
  let lastRecovery = 0;
  wc.on('render-process-gone', (_event, details) => {
    if (!['crashed', 'oom', 'abnormal-exit'].includes(details.reason)) return;
    const now = Date.now();
    if (now - lastRecovery < 10_000) return;
    lastRecovery = now;
    setTimeout(() => {
      if (!wc.isDestroyed()) wc.reload();
    }, 1000);
  });

  // Minimal native right-click menu for inputs and selected text
  wc.on('context-menu', (_event, params) => {
    const flags = params.editFlags;
    let template = [];
    if (params.isEditable) {
      template = [
        { role: 'cut', enabled: flags.canCut },
        { role: 'copy', enabled: flags.canCopy },
        { role: 'paste', enabled: flags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', enabled: flags.canSelectAll },
      ];
    } else if (params.selectionText) {
      template = [{ role: 'copy' }];
    }
    if (template.length) Menu.buildFromTemplate(template).popup({ window: win });
  });

  win.on('close', () => {
    saveWindowState(win, { sync: false });
  });

  win.loadURL(APP_URL);
}

// --------------------------------------------------------------------------
// Lifecycle
// --------------------------------------------------------------------------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!focusWindow(mainWindow) && BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });

  app.on('before-quit', () => {
    saveWindowState(mainWindow, { sync: true });
  });

  app.whenReady().then(() => {
    setupSession(session.defaultSession);

    protocol.handle(APP_SCHEME, async (req) => {
      let pathname;
      try {
        pathname = new URL(req.url).pathname;
      } catch {
        return new Response('Bad request', { status: 400, headers: ISOLATION_HEADERS });
      }

      const file = await resolveFile(pathname);
      if (!file) {
        return new Response('Not found', { status: 404, headers: ISOLATION_HEADERS });
      }

      const res = await net.fetch(pathToFileURL(file).toString());
      const headers = new Headers(res.headers);
      const ext = path.extname(file).toLowerCase();
      headers.set('Content-Type', MIME[ext] || 'application/octet-stream');
      if (app.isPackaged && IMMUTABLE_EXTS.has(ext)) {
        headers.set('Cache-Control', 'public, max-age=31536000, immutable');
      }
      for (const [k, v] of Object.entries(ISOLATION_HEADERS)) {
        headers.set(k, v);
      }
      return new Response(res.body, { status: 200, headers });
    });

    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
      else focusWindow(mainWindow);
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
