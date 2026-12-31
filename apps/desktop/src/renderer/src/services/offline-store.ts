/**
 * Renderer-side wrapper over Electron's main-process SQLite store (`window.hinton.offline`),
 * with a clean `localStorage` fallback when previewed in a plain browser without Electron.
 */
import type {
  OfflineCustomer,
  OfflineProduct,
  OfflineSaleQueueInput,
  OfflineSnapshotPayload,
  OutboxEntry,
  OutboxResultUpdate,
} from '../../../main/offline-db';
import type { HintonBridge } from '../../../preload/index';

export type {
  OfflineCustomer,
  OfflineProduct,
  OfflineSaleQueueInput,
  OfflineSnapshotPayload,
  OutboxEntry,
  OutboxResultUpdate,
};

export interface LoadedOfflineSnapshot {
  deviceKey: string;
  lastSnapshotAt: string | null;
  organization: OfflineSnapshotPayload['organization'];
  branch: OfflineSnapshotPayload['branch'] | null;
  warehouse: OfflineSnapshotPayload['warehouse'];
  products: OfflineProduct[];
  customers: OfflineCustomer[];
}

const SNAPSHOT_KEY = 'hinton_offline_snapshot_v1';
const OUTBOX_KEY = 'hinton_offline_outbox_v1';
const DEVICE_KEY = 'hinton_offline_device_v1';
const SEQ_KEY = 'hinton_offline_seq_v1';

function getBridge(): HintonBridge['offline'] | null {
  if (typeof window !== 'undefined' && 'hinton' in window) {
    const h = (window as unknown as { hinton?: HintonBridge }).hinton;
    if (h?.offline) return h.offline;
  }
  return null;
}

function browserDeviceKey(): string {
  let key = localStorage.getItem(DEVICE_KEY);
  if (!key) {
    key = `web-${crypto.randomUUID()}`;
    localStorage.setItem(DEVICE_KEY, key);
  }
  return key;
}

export const offlineStore = {
  isNativeSqlite(): boolean {
    return getBridge() !== null;
  },

  async getSnapshot(): Promise<LoadedOfflineSnapshot> {
    const b = getBridge();
    if (b) return b.getSnapshot();
    const raw = localStorage.getItem(SNAPSHOT_KEY);
    if (!raw) {
      return {
        deviceKey: browserDeviceKey(),
        lastSnapshotAt: null,
        organization: null,
        branch: null,
        warehouse: null,
        products: [],
        customers: [],
      };
    }
    const parsed = JSON.parse(raw) as OfflineSnapshotPayload;
    return {
      deviceKey: browserDeviceKey(),
      lastSnapshotAt: parsed.snapshotAt,
      organization: parsed.organization,
      branch: parsed.branch,
      warehouse: parsed.warehouse,
      products: parsed.products ?? [],
      customers: parsed.customers ?? [],
    };
  },

  async saveSnapshot(snapshot: OfflineSnapshotPayload): Promise<{
    deviceKey: string;
    snapshotAt: string;
    productCount: number;
    customerCount: number;
  }> {
    const b = getBridge();
    if (b) return b.saveSnapshot(snapshot);
    localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(snapshot));
    return {
      deviceKey: browserDeviceKey(),
      snapshotAt: snapshot.snapshotAt,
      productCount: snapshot.products.length,
      customerCount: snapshot.customers.length,
    };
  },

  async queueSale(sale: OfflineSaleQueueInput): Promise<OutboxEntry> {
    const b = getBridge();
    if (b) return b.queueSale(sale);
    const deviceKey = browserDeviceKey();
    const seq = Number(localStorage.getItem(SEQ_KEY) ?? '0') + 1;
    localStorage.setItem(SEQ_KEY, String(seq));
    const localReceiptNo = `OFF-${sale.branchCode.toUpperCase()}-${String(seq).padStart(6, '0')}`;
    const now = new Date().toISOString();
    const entry: OutboxEntry = {
      idempotencyKey: `${deviceKey}:${crypto.randomUUID()}`,
      localReceiptNo,
      branchId: sale.branchId,
      occurredAt: now,
      payload: sale,
      status: 'pending',
      attempts: 0,
      lastError: null,
      serverInvoiceNo: null,
      serverSyncEventId: null,
      conflictCode: null,
      conflictDetails: null,
      createdAt: now,
      syncedAt: null,
    };
    const existing = await this.listOutbox();
    localStorage.setItem(OUTBOX_KEY, JSON.stringify([entry, ...existing]));
    return entry;
  },

  async listOutbox(): Promise<OutboxEntry[]> {
    const b = getBridge();
    if (b) return b.listOutbox();
    const raw = localStorage.getItem(OUTBOX_KEY);
    return raw ? (JSON.parse(raw) as OutboxEntry[]) : [];
  },

  async markResult(idempotencyKey: string, update: OutboxResultUpdate): Promise<void> {
    const b = getBridge();
    if (b) {
      await b.markResult(idempotencyKey, update);
      return;
    }
    const entries = await this.listOutbox();
    const next = entries.map((e) =>
      e.idempotencyKey === idempotencyKey
        ? {
            ...e,
            status: update.status,
            attempts: e.attempts + 1,
            lastError: update.lastError ?? null,
            serverInvoiceNo: update.serverInvoiceNo ?? e.serverInvoiceNo,
            serverSyncEventId: update.serverSyncEventId ?? e.serverSyncEventId,
            conflictCode: update.conflictCode ?? null,
            conflictDetails: update.conflictDetails ?? null,
            syncedAt: update.status === 'synced' ? new Date().toISOString() : e.syncedAt,
          }
        : e,
    );
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(next));
  },

  async deleteOutbox(idempotencyKey: string): Promise<void> {
    const b = getBridge();
    if (b) {
      await b.deleteOutbox(idempotencyKey);
      return;
    }
    const entries = await this.listOutbox();
    localStorage.setItem(
      OUTBOX_KEY,
      JSON.stringify(entries.filter((e) => e.idempotencyKey !== idempotencyKey)),
    );
  },
};
