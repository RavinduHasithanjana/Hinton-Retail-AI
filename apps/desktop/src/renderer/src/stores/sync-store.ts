import { create } from 'zustand';
import { api, API_URL } from '@/api/client';
import {
  offlineStore,
  type OfflineSaleQueueInput,
  type OfflineSnapshotPayload,
  type OutboxEntry,
} from '@/services/offline-store';

interface SyncPushResponse {
  batchId: string;
  summary: { applied: number; conflicts: number; replayed: number };
  results: Array<{
    idempotencyKey: string;
    localReceiptNo: string;
    status: 'applied' | 'conflict' | 'resolved' | 'discarded';
    syncEventId?: string;
    invoiceNo?: string;
    conflictCode?: string;
    conflictDetails?: unknown;
  }>;
}

interface SyncState {
  isOnline: boolean;
  simulatedOffline: boolean;
  isSyncing: boolean;
  deviceKey: string;
  lastSnapshotAt: string | null;
  cachedProductCount: number;
  cachedCustomerCount: number;
  pendingCount: number;
  conflictCount: number;
  lastSyncError: string | null;
  outbox: OutboxEntry[];

  bootstrap: () => Promise<void>;
  probeHealth: () => Promise<boolean>;
  setSimulatedOffline: (offline: boolean) => void;
  refreshLocalOutbox: () => Promise<void>;
  pullSnapshot: (branchId?: string) => Promise<boolean>;
  queueOfflineSale: (sale: OfflineSaleQueueInput) => Promise<OutboxEntry>;
  flushOutbox: () => Promise<{ applied: number; conflicts: number }>;
  removeOutboxEntry: (idempotencyKey: string) => Promise<void>;
}

const HEALTH_URL = `${API_URL.replace(/\/api\/v1\/?$/, '')}/health`;

export const useSyncStore = create<SyncState>((set, get) => ({
  isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
  simulatedOffline: false,
  isSyncing: false,
  deviceKey: 'pos-local',
  lastSnapshotAt: null,
  cachedProductCount: 0,
  cachedCustomerCount: 0,
  pendingCount: 0,
  conflictCount: 0,
  lastSyncError: null,
  outbox: [],

  bootstrap: async () => {
    const [snap, outbox] = await Promise.all([
      offlineStore.getSnapshot(),
      offlineStore.listOutbox(),
    ]);
    set({
      deviceKey: snap.deviceKey,
      lastSnapshotAt: snap.lastSnapshotAt,
      cachedProductCount: snap.products.length,
      cachedCustomerCount: snap.customers.length,
      outbox,
      pendingCount: outbox.filter((o) => o.status === 'pending').length,
      conflictCount: outbox.filter((o) => o.status === 'conflict').length,
    });
  },

  probeHealth: async () => {
    if (get().simulatedOffline) {
      set({ isOnline: false });
      return false;
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      set({ isOnline: false });
      return false;
    }
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(HEALTH_URL, { signal: controller.signal });
      clearTimeout(timeout);
      const ok = res.ok;
      const wasOffline = !get().isOnline;
      set({ isOnline: ok });
      if (ok && wasOffline && get().pendingCount > 0) {
        void get().flushOutbox();
      }
      return ok;
    } catch {
      set({ isOnline: false });
      return false;
    }
  },

  setSimulatedOffline: (offline) => {
    set({ simulatedOffline: offline, isOnline: offline ? false : true });
    if (!offline) {
      void get().probeHealth().then((ok) => {
        if (ok && get().pendingCount > 0) void get().flushOutbox();
      });
    }
  },

  refreshLocalOutbox: async () => {
    const outbox = await offlineStore.listOutbox();
    set({
      outbox,
      pendingCount: outbox.filter((o) => o.status === 'pending').length,
      conflictCount: outbox.filter((o) => o.status === 'conflict').length,
    });
  },

  pullSnapshot: async (branchId) => {
    if (get().simulatedOffline) return false;
    try {
      const qs = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';
      const res = await api<OfflineSnapshotPayload>(`/sync/snapshot${qs}`);
      const saved = await offlineStore.saveSnapshot(res.data);
      set({
        isOnline: true,
        deviceKey: saved.deviceKey,
        lastSnapshotAt: saved.snapshotAt,
        cachedProductCount: saved.productCount,
        cachedCustomerCount: saved.customerCount,
        lastSyncError: null,
      });
      return true;
    } catch (err) {
      const e = err as { status?: number; message?: string };
      if (e.status === 0) set({ isOnline: false });
      set({ lastSyncError: e.message ?? 'Snapshot refresh failed' });
      return false;
    }
  },

  queueOfflineSale: async (sale) => {
    const entry = await offlineStore.queueSale(sale);
    await get().refreshLocalOutbox();
    return entry;
  },

  flushOutbox: async () => {
    const state = get();
    if (state.isSyncing || state.simulatedOffline) return { applied: 0, conflicts: 0 };
    const pending = (await offlineStore.listOutbox()).filter((o) => o.status === 'pending');
    if (pending.length === 0) {
      await get().refreshLocalOutbox();
      return { applied: 0, conflicts: 0 };
    }

    set({ isSyncing: true, lastSyncError: null });
    try {
      const batchId = crypto.randomUUID();
      const res = await api<SyncPushResponse>('/sync/push', {
        method: 'POST',
        body: {
          deviceKey: state.deviceKey,
          batchId,
          events: pending.map((p) => ({
            idempotencyKey: p.idempotencyKey,
            localReceiptNo: p.localReceiptNo,
            branchId: p.branchId,
            occurredAt: p.occurredAt,
            customerId: p.payload.customerId,
            items: p.payload.items.map((i) => ({
              productId: i.productId,
              qty: i.qty,
              discountPct: i.discountPct,
              expectedUnitPrice: i.expectedUnitPrice,
            })),
            invoiceDiscount: p.payload.invoiceDiscount,
            deliveryCharge: p.payload.deliveryCharge,
            payments: p.payload.payments,
            offlineTotal: p.payload.offlineTotal,
          })),
        },
      });

      for (const r of res.data.results) {
        if (r.status === 'applied' || r.status === 'resolved') {
          await offlineStore.markResult(r.idempotencyKey, {
            status: 'synced',
            serverInvoiceNo: r.invoiceNo ?? null,
            serverSyncEventId: r.syncEventId ?? null,
          });
        } else if (r.status === 'conflict') {
          await offlineStore.markResult(r.idempotencyKey, {
            status: 'conflict',
            serverSyncEventId: r.syncEventId ?? null,
            conflictCode: r.conflictCode ?? 'CONFLICT',
            conflictDetails: r.conflictDetails ?? null,
          });
        } else if (r.status === 'discarded') {
          await offlineStore.markResult(r.idempotencyKey, { status: 'discarded' });
        }
      }

      set({ isOnline: true, isSyncing: false, lastSyncError: null });
      await get().refreshLocalOutbox();
      return {
        applied: res.data.summary.applied,
        conflicts: res.data.summary.conflicts,
      };
    } catch (err) {
      const e = err as { status?: number; message?: string };
      if (e.status === 0) set({ isOnline: false });
      for (const p of pending) {
        await offlineStore.markResult(p.idempotencyKey, {
          status: 'pending',
          lastError: e.message ?? 'Network error during sync',
        });
      }
      set({ isSyncing: false, lastSyncError: e.message ?? 'Sync failed' });
      await get().refreshLocalOutbox();
      return { applied: 0, conflicts: 0 };
    }
  },

  removeOutboxEntry: async (idempotencyKey) => {
    await offlineStore.deleteOutbox(idempotencyKey);
    await get().refreshLocalOutbox();
  },
}));
