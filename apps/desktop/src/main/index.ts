import { app, BrowserWindow, shell } from 'electron';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerIpcHandlers } from './ipc.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Security model (docs/architecture.md §10):
 * - contextIsolation + sandbox + no nodeIntegration in the renderer
 * - strict CSP (meta tag, packaged app) + prod-only header injection,
 *   no remote content, navigation restricted to the app origin
 * - the renderer talks to main exclusively through the typed preload bridge
 */
const DEV_SERVER_URL = process.env.ELECTRON_RENDERER_URL;

/** electron-vite emits preload as CJS (.cjs) — required for sandboxed renderers. */
function preloadPath(): string {
  const dir = join(__dirname, '../preload');
  const candidates = [join(dir, 'index.cjs'), join(dir, 'index.js')];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[1] ?? join(dir, 'index.cjs');
}

let mainWindow: BrowserWindow | null = null;

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1366, // spec: optimize for 1366×768 and larger
    minHeight: 768,
    show: false,
    backgroundColor: '#ffffff',
    title: 'Hinton Retail',
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });

  // Surface renderer failures loudly during development instead of a white screen.
  if (DEV_SERVER_URL) {
    mainWindow.webContents.on('console-message', (event) => {
      const level = typeof event.level === 'string' ? event.level : String(event.level);
      if (level === 'error' || level === 'warning') {
        const details = 'sourceId' in event ? ` (${(event as { sourceId: string }).sourceId})` : '';
        console.error(`[renderer:${level}] ${event.message}${details}`);
      }
    });
  }
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error(`[main] failed to load ${url}: ${code} ${desc}`);
  });
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error(`[main] renderer gone: ${details.reason}`);
  });

  // Never allow the renderer to escape to remote content.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowed = DEV_SERVER_URL ?? 'file://';
    if (!url.startsWith(allowed)) event.preventDefault();
  });

  // Content Security Policy header for HTTP-loaded content (dev server).
  // Packaged builds serve file:// where headers do not exist — the strict
  // CSP meta tag in index.html covers that case.
  if (DEV_SERVER_URL) {
    mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          // Dev: allow the dev server's inline HMR/react-refresh scripts;
          // the API origin stays scoped to the backend.
          'Content-Security-Policy': [
            "default-src 'self'; " +
              "connect-src 'self' http://localhost:4000 ws://localhost:5173; " +
              "img-src 'self' data:; " +
              "style-src 'self' 'unsafe-inline'; " +
              "script-src 'self' 'unsafe-inline'; " +
              "font-src 'self' data:; " +
              "object-src 'none'; " +
              "frame-src 'none'",
          ],
        },
      });
    });
  }

  mainWindow.on('ready-to-show', () => mainWindow?.show());

  if (DEV_SERVER_URL) {
    void mainWindow.loadURL(DEV_SERVER_URL);
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  void app.whenReady().then(() => {
    registerIpcHandlers();
    createWindow();

    // Phase 7 — signed auto-update (electron-updater).
    // Runs ONLY in packaged installs with a configured feed (HINTON_UPDATE_URL);
    // dev builds never touch the network for updates. Downloaded updates are
    // signed-verifiable artifacts from the publishing server (see
    // docs/packaging.md) — electron-updater verifies signatures before
    // installing when CSC credentials are configured at build time.
    if (app.isPackaged && process.env.HINTON_UPDATE_URL) {
      void import('electron-updater')
        .then(({ autoUpdater }) => {
          autoUpdater.setFeedURL({ provider: 'generic', url: process.env.HINTON_UPDATE_URL! });
          autoUpdater.autoDownload = true;
          autoUpdater.on('update-downloaded', (info) => {
            console.log(`[update] ${info.version} downloaded — installs on next restart`);
          });
          autoUpdater.on('error', (err) => console.error('[update]', err.message));
          // Stagger the first check so shop opening isn't competing for WAN.
          const checkForUpdates = (): void => void autoUpdater.checkForUpdates().catch(() => {});
          setTimeout(checkForUpdates, 30_000);
          setInterval(checkForUpdates, 6 * 60 * 60 * 1000); // every 6 hours
        })
        .catch((err) => console.error('[update] unavailable:', err));
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
