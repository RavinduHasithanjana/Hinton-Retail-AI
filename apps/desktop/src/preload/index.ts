import { contextBridge, ipcRenderer } from 'electron';
import type {
  OfflineSaleQueueInput,
  OfflineSnapshotPayload,
  OutboxEntry,
  OutboxResultUpdate,
} from '../main/offline-db.js';

/**
 * The ONLY bridge between the sandboxed renderer and Node/Electron APIs.
 * Every channel is an explicitly allow-listed invoke() — no arbitrary
 * channels, no events, no raw ipcRenderer exposure.
 */
const api = {
  auth: {
    saveRefreshToken: (token: string): Promise<{ saved: boolean }> =>
      ipcRenderer.invoke('auth:save-refresh', token),
    loadRefreshToken: (): Promise<string | null> =>
      ipcRenderer.invoke('auth:load-refresh'),
    clearRefreshToken: (): Promise<{ cleared: boolean }> =>
      ipcRenderer.invoke('auth:clear-refresh'),
  },
  app: {
    platformInfo: (): Promise<{ platform: string; versions: Record<string, string | undefined> }> =>
      ipcRenderer.invoke('app:platform-info'),
  },
  offline: {
    getSnapshot: (): Promise<{
      deviceKey: string;
      lastSnapshotAt: string | null;
      organization: OfflineSnapshotPayload['organization'];
      branch: OfflineSnapshotPayload['branch'] | null;
      warehouse: OfflineSnapshotPayload['warehouse'];
      products: OfflineSnapshotPayload['products'];
      customers: OfflineSnapshotPayload['customers'];
    }> => ipcRenderer.invoke('offline:get-snapshot'),
    saveSnapshot: (
      snapshot: OfflineSnapshotPayload,
    ): Promise<{
      deviceKey: string;
      snapshotAt: string;
      productCount: number;
      customerCount: number;
    }> => ipcRenderer.invoke('offline:save-snapshot', snapshot),
    queueSale: (sale: OfflineSaleQueueInput): Promise<OutboxEntry> =>
      ipcRenderer.invoke('offline:queue-sale', sale),
    listOutbox: (): Promise<OutboxEntry[]> =>
      ipcRenderer.invoke('offline:list-outbox'),
    markResult: (idempotencyKey: string, update: OutboxResultUpdate): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('offline:mark-result', idempotencyKey, update),
    deleteOutbox: (idempotencyKey: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('offline:delete-outbox', idempotencyKey),
  },
} as const;

export type HintonBridge = typeof api;

contextBridge.exposeInMainWorld('hinton', api);
