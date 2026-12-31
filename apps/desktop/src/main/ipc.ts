import { app, ipcMain, safeStorage } from 'electron';
import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  OfflineDatabase,
  type OfflineSaleQueueInput,
  type OfflineSnapshotPayload,
  type OutboxResultUpdate,
} from './offline-db.js';

/**
 * Secure main-process IPC bridge:
 *  - Refresh token encrypted via OS credential store (Electron safeStorage)
 *  - Offline POS SQLite store (WAL mode in userData) for catalog snapshot & outbox
 *
 * The renderer never touches the filesystem or SQLite directly — only these
 * strictly allow-listed channels are exposed via preload.
 */

const CHANNELS = {
  saveRefresh: 'auth:save-refresh',
  loadRefresh: 'auth:load-refresh',
  clearRefresh: 'auth:clear-refresh',
  platformInfo: 'app:platform-info',
  offlineGetSnapshot: 'offline:get-snapshot',
  offlineSaveSnapshot: 'offline:save-snapshot',
  offlineQueueSale: 'offline:queue-sale',
  offlineListOutbox: 'offline:list-outbox',
  offlineMarkResult: 'offline:mark-result',
  offlineDeleteOutbox: 'offline:delete-outbox',
} as const;

let offlineDb: OfflineDatabase | null = null;

function getOfflineDb(): OfflineDatabase {
  if (!offlineDb) {
    const dbPath = join(app.getPath('userData'), 'hinton-offline.sqlite');
    offlineDb = new OfflineDatabase(dbPath);
  }
  return offlineDb;
}

function tokenFilePath(): string {
  return join(app.getPath('userData'), 'auth-token.bin');
}

/** Throws for malformed input; keeps IPC surface strict. */
function assertTokenShape(token: unknown): asserts token is string {
  if (
    typeof token !== 'string' ||
    token.length < 20 ||
    token.length > 200 ||
    !/^[A-Za-z0-9_-]+$/.test(token)
  ) {
    throw new Error('Malformed token');
  }
}

export function registerIpcHandlers(): void {
  ipcMain.handle(CHANNELS.saveRefresh, (_event, token: unknown) => {
    assertTokenShape(token);
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('OS secure storage unavailable; session will not persist');
    }
    writeFileSync(tokenFilePath(), safeStorage.encryptString(token));
    return { saved: true };
  });

  ipcMain.handle(CHANNELS.loadRefresh, () => {
    const path = tokenFilePath();
    if (!safeStorage.isEncryptionAvailable() || !existsSync(path)) return null;
    const blob = readFileSync(path);
    try {
      return safeStorage.decryptString(blob);
    } catch {
      return null;
    }
  });

  ipcMain.handle(CHANNELS.clearRefresh, () => {
    const path = tokenFilePath();
    if (existsSync(path)) unlinkSync(path);
    return { cleared: true };
  });

  ipcMain.handle(CHANNELS.platformInfo, () => ({
    platform: process.platform,
    versions: {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
    },
  }));

  // ---- Offline-First POS SQLite channels ----
  ipcMain.handle(CHANNELS.offlineGetSnapshot, () => getOfflineDb().getSnapshot());

  ipcMain.handle(CHANNELS.offlineSaveSnapshot, (_event, snapshot: OfflineSnapshotPayload) =>
    getOfflineDb().saveSnapshot(snapshot),
  );

  ipcMain.handle(CHANNELS.offlineQueueSale, (_event, sale: OfflineSaleQueueInput) =>
    getOfflineDb().queueOfflineSale(sale),
  );

  ipcMain.handle(CHANNELS.offlineListOutbox, () => getOfflineDb().listOutbox());

  ipcMain.handle(
    CHANNELS.offlineMarkResult,
    (_event, idempotencyKey: string, update: OutboxResultUpdate) => {
      getOfflineDb().markOutboxResult(idempotencyKey, update);
      return { ok: true };
    },
  );

  ipcMain.handle(CHANNELS.offlineDeleteOutbox, (_event, idempotencyKey: string) => {
    getOfflineDb().deleteOutboxItem(idempotencyKey);
    return { ok: true };
  });
}
