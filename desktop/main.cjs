'use strict';

/**
 * NeoDW offline desktop shell.
 *
 * Serves the Vite bundle (built with `vite build --mode desktop`) from a
 * private, privileged `app://neodw/` origin instead of file://, because:
 *   - Cornerstone3D loads ES-module web workers and WASM codecs, which
 *     Chromium refuses over file://.
 *   - SharedArrayBuffer needs a cross-origin isolated page, i.e. the
 *     Cross-Origin-Opener-Policy / Cross-Origin-Embedder-Policy headers that
 *     only a protocol handler (or HTTP server) can attach.
 *
 * All http(s)/ws(s) traffic is blocked: DICOM data never leaves the machine
 * and the app needs no network to run.
 */

const { app, BrowserWindow, Menu, net, protocol, session, shell } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const SCHEME = 'app';
const HOST = 'neodw';
const ORIGIN = `${SCHEME}://${HOST}`;

// Packaged: bundle lives next to this file (electron-builder copies it in).
// Development (`npm start` inside desktop/): read the repo's dist-desktop/.
const DIST_DIR = app.isPackaged
  ? path.join(__dirname, 'app-dist')
  : path.resolve(__dirname, '..', 'dist-desktop');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

/**
 * Content-Security-Policy for the bundled app. Inline <script> blocks in
 * index.html are allowed by hash (computed from the shipped file at start-up,
 * so editing index.html never needs a matching change here). The Emscripten
 * codecs (JPEG 2000 / HTJ2K / JPEG-LS) compile their embind glue with
 * `new Function`, so the decode worker needs 'unsafe-eval' as well as
 * 'wasm-unsafe-eval'; only bundled first-party code can run, because every
 * other script source is blocked and the network is off. React style
 * attributes need inline styles.
 */
function buildContentSecurityPolicy(indexHtmlPath) {
  const scriptHashes = [];
  try {
    const html = fs.readFileSync(indexHtmlPath, 'utf8');
    for (const match of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
      const digest = crypto.createHash('sha256').update(match[1], 'utf8').digest('base64');
      scriptHashes.push(`'sha256-${digest}'`);
    }
  } catch {
    // Missing bundle is reported at start-up; fall back to no inline scripts.
  }
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' ${scriptHashes.join(' ')}`.trim(),
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    "connect-src 'self' data: blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-cache',
};

// Must run before the app is ready. `standard` gives normal URL semantics
// (absolute paths like /favicon.svg resolve), `secure` makes the origin a
// secure context, and `supportFetchAPI`/`corsEnabled` let workers fetch WASM.
protocol.registerSchemesAsPrivileged([
  {
    scheme: SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
      codeCache: true,
    },
  },
]);

/** Map an app:// request path to a file inside DIST_DIR, or null. */
function resolveAssetPath(urlPathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPathname);
  } catch {
    return null;
  }
  const candidate = path.normalize(path.join(DIST_DIR, decoded));
  const root = DIST_DIR.endsWith(path.sep) ? DIST_DIR : DIST_DIR + path.sep;
  if (candidate !== DIST_DIR && !candidate.startsWith(root)) return null; // path traversal
  try {
    if (fs.statSync(candidate).isFile()) return candidate;
  } catch {
    // fall through
  }
  // SPA fallback: extension-less routes get the app shell.
  if (path.extname(decoded) === '') return path.join(DIST_DIR, 'index.html');
  return null;
}

let contentSecurityPolicy = "default-src 'self'";

async function handleAppRequest(request) {
  const url = new URL(request.url);
  if (url.host !== HOST) return new Response('Not found', { status: 404 });

  const filePath = resolveAssetPath(url.pathname);
  if (!filePath) {
    return new Response('Not found', { status: 404, headers: ISOLATION_HEADERS });
  }

  const upstream = await net.fetch(pathToFileURL(filePath).toString());
  const headers = new Headers(ISOLATION_HEADERS);
  headers.set('Content-Security-Policy', contentSecurityPolicy);
  headers.set(
    'Content-Type',
    MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream'
  );
  return new Response(upstream.body, { status: upstream.status, headers });
}

function lockDownSession(ses) {
  // Offline by design: refuse every network request. app:// and devtools://
  // are not matched by these patterns, so the bundled app keeps working.
  ses.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*', 'ftp://*/*'] },
    (_details, callback) => callback({ cancel: true })
  );

  const allowed = new Set(['clipboard-sanitized-write', 'fullscreen', 'pointerLock']);
  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(allowed.has(permission));
  });
  ses.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#0b1424',
    title: 'NeoDW',
    show: false,
    autoHideMenuBar: process.platform !== 'darwin',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  win.once('ready-to-show', () => win.show());

  // External links (if any) go to the system browser; nothing opens inside.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`${ORIGIN}/`)) event.preventDefault();
  });

  void win.loadURL(`${ORIGIN}/index.html`);
  return win;
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(() => {
    if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
      console.error(
        `[neodw] Missing app bundle at ${DIST_DIR}. Run "npm run desktop:web" in the repo root first.`
      );
    }
    contentSecurityPolicy = buildContentSecurityPolicy(path.join(DIST_DIR, 'index.html'));
    lockDownSession(session.defaultSession);
    protocol.handle(SCHEME, handleAppRequest);
    buildMenu();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
