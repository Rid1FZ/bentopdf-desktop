const { app, BrowserWindow, protocol, net, shell, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

// Built BentoPDF `dist/` lives in ./app (dev) or <resources>/app (packaged)
const ROOT = path.resolve(
  app.isPackaged ? path.join(process.resourcesPath, 'app') : path.join(__dirname, 'app')
);

// LibreOffice WASM needs SharedArrayBuffer -> secure context + cross-origin isolation
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
]);

// Must run before app is ready. Both features go in ONE switch each (a second call replaces the first).
nativeTheme.themeSource = 'system';
app.commandLine.appendSwitch('enable-features', 'OverlayScrollbar');
app.commandLine.appendSwitch('disable-features', 'Vulkan'); // silences the Wayland/Vulkan warning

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
  '.wasm': 'application/wasm', // required for instantiateStreaming
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.gz': 'application/gzip',
};

function resolveFile(urlPath) {
  const target = path.normalize(path.join(ROOT, decodeURIComponent(urlPath)));
  if (target !== ROOT && !target.startsWith(ROOT + path.sep)) return null; // no traversal
  for (const c of [target, target + '.html', path.join(target, 'index.html')]) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {}
  }
  return null;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('app://')) return { action: 'allow' };
    shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('app://')) {
      e.preventDefault();
      shell.openExternal(url);
    }
  });

  win.loadURL('app://bentopdf/');
}

if (!app.requestSingleInstanceLock()) app.quit();

app.whenReady().then(() => {
  protocol.handle('app', async (req) => {
    const file = resolveFile(new URL(req.url).pathname);
    if (!file) return new Response('Not found', { status: 404, headers: ISOLATION_HEADERS });

    const res = await net.fetch(pathToFileURL(file).toString());
    const headers = new Headers(res.headers);
    headers.set('Content-Type', MIME[path.extname(file)] || 'application/octet-stream');
    for (const [k, v] of Object.entries(ISOLATION_HEADERS)) headers.set(k, v);
    return new Response(res.body, { status: 200, headers });
  });

  createWindow();
  app.on('activate', () => BrowserWindow.getAllWindows().length === 0 && createWindow());
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
