import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Database, RefreshCw, Trash2, Wifi, WifiOff } from 'lucide-react';
import { api } from '@/api/client';
import { formatBusinessDateTime, formatMoney } from '@hinton/shared-utils';
import { useAuthStore } from '@/stores/auth-store';
import { useSyncStore } from '@/stores/sync-store';
import { offlineStore } from '@/services/offline-store';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Input, Skeleton } from '@/components/ui';

type SyncTab = 'outbox' | 'reconcile';

interface ServerSyncEvent {
  id: string;
  deviceKey: string;
  localReceiptNo: string;
  branchCode: string;
  occurredAt: string;
  status: 'pending' | 'applied' | 'conflict' | 'resolved' | 'discarded';
  conflictCode: string | null;
  conflictDetails: {
    message?: string;
    offlineTotal?: string;
    currentServerTotal?: string;
    drifts?: Array<{
      sku: string;
      productName: string;
      qty: string;
      offlinePrice: string;
      currentPrice: string;
    }>;
    details?: unknown;
  } | null;
  appliedInvoiceNo: string | null;
  resolutionNote: string | null;
  createdByName: string | null;
  resolvedByName: string | null;
  payload: {
    offlineTotal: string;
    items: Array<{ productId: string; qty: string; expectedUnitPrice: string }>;
  };
}

/** Phase 5 — Offline POS Sync Status, SQLite Outbox & Admin Conflict Reconciliation Queue. */
export function SyncPage(): React.JSX.Element {
  const { hasPermission } = useAuthStore();
  const canManageSync = hasPermission('sync.manage');
  const queryClient = useQueryClient();

  const {
    isOnline,
    simulatedOffline,
    isSyncing,
    deviceKey,
    lastSnapshotAt,
    cachedProductCount,
    cachedCustomerCount,
    pendingCount,
    conflictCount,
    lastSyncError,
    outbox,
    setSimulatedOffline,
    pullSnapshot,
    flushOutbox,
    removeOutboxEntry,
  } = useSyncStore();

  const [tab, setTab] = useState<SyncTab>('outbox');
  const [statusFilter, setStatusFilter] = useState('conflict');
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [actionBanner, setActionBanner] = useState<string | null>(null);

  const serverEventsQ = useQuery({
    queryKey: ['sync', 'events', statusFilter],
    queryFn: () =>
      api<ServerSyncEvent[]>(
        `/sync/events?pageSize=100${statusFilter ? `&status=${statusFilter}` : ''}`,
      ),
    enabled: canManageSync && tab === 'reconcile' && isOnline && !simulatedOffline,
  });

  const resolveMut = useMutation({
    mutationFn: ({ id, action, resolutionNote }: { id: string; action: string; resolutionNote: string }) =>
      api(`/sync/events/${id}/resolve`, {
        method: 'POST',
        body: { action, note: resolutionNote },
      }),
    onSuccess: () => {
      setResolvingId(null);
      setNote('');
      setActionBanner('Conflict resolved and ledger updated.');
      void queryClient.invalidateQueries({ queryKey: ['sync'] });
      void queryClient.invalidateQueries({ queryKey: ['sales'] });
      void queryClient.invalidateQueries({ queryKey: ['inventory'] });
    },
  });

  const onSyncNow = async () => {
    setActionBanner(null);
    const res = await flushOutbox();
    setActionBanner(`Sync complete: ${res.applied} applied, ${res.conflicts} conflicts.`);
    void queryClient.invalidateQueries({ queryKey: ['sync'] });
  };

  const onPullSnapshot = async () => {
    setActionBanner(null);
    const ok = await pullSnapshot();
    setActionBanner(ok ? 'Local SQLite catalog & stock snapshot refreshed.' : 'Could not refresh snapshot.');
  };

  const serverEvents = serverEventsQ.data?.data ?? [];

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Offline POS &amp; Sync</h1>
          <p className="text-sm text-muted">
            Local SQLite catalog cache, persistent offline cash-sale outbox, and conflict reconciliation
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant={simulatedOffline ? 'destructive' : 'outline'}
            onClick={() => setSimulatedOffline(!simulatedOffline)}
          >
            {simulatedOffline ? <WifiOff className="h-4 w-4" /> : <Wifi className="h-4 w-4" />}
            {simulatedOffline ? 'Exit simulated offline' : 'Simulate offline'}
          </Button>
          <Button size="sm" variant="outline" disabled={!isOnline || simulatedOffline} onClick={() => void onPullSnapshot()}>
            <Database className="h-4 w-4" /> Refresh snapshot
          </Button>
          <Button size="sm" disabled={!isOnline || simulatedOffline || isSyncing} onClick={() => void onSyncNow()}>
            <RefreshCw className={`h-4 w-4 ${isSyncing ? 'animate-spin' : ''}`} />
            {isSyncing ? 'Syncing…' : `Sync now (${pendingCount})`}
          </Button>
        </div>
      </div>

      {/* Terminal status KPIs */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader><CardTitle className="text-xs text-muted">Connectivity</CardTitle></CardHeader>
          <CardContent>
            <div className={`text-lg font-semibold ${isOnline && !simulatedOffline ? 'text-emerald-600' : 'text-amber-600'}`}>
              {isOnline && !simulatedOffline ? 'Online' : simulatedOffline ? 'Simulated Offline' : 'Offline'}
            </div>
            <div className="font-mono text-[11px] text-muted truncate">Device: {deviceKey}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-xs text-muted">Local Cache ({offlineStore.isNativeSqlite() ? 'SQLite WAL' : 'Browser'})</CardTitle></CardHeader>
          <CardContent>
            <div className="text-lg font-semibold">{cachedProductCount} SKUs · {cachedCustomerCount} cust</div>
            <div className="text-[11px] text-muted">
              {lastSnapshotAt ? `Updated ${formatBusinessDateTime(lastSnapshotAt)}` : 'No snapshot downloaded yet'}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-xs text-muted">Pending Outbox</CardTitle></CardHeader>
          <CardContent>
            <div className="text-lg font-semibold">{pendingCount}</div>
            <div className="text-[11px] text-muted">Auto-flushes when server reconnects</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-xs text-muted">Local Conflicts</CardTitle></CardHeader>
          <CardContent>
            <div className={`text-lg font-semibold ${conflictCount > 0 ? 'text-red-600' : ''}`}>{conflictCount}</div>
            <div className="text-[11px] text-muted">Price drift / stock oversold queue</div>
          </CardContent>
        </Card>
      </div>

      {actionBanner && (
        <div className="rounded-md border border-emerald-400/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
          {actionBanner}
        </div>
      )}
      {lastSyncError && (
        <div className="rounded-md border border-red-400/40 bg-red-500/10 px-3 py-2 text-xs text-red-600">
          Last sync error: {lastSyncError}
        </div>
      )}

      <div className="flex gap-1 border-b border-border pb-2">
        <Button size="sm" variant={tab === 'outbox' ? 'default' : 'ghost'} onClick={() => setTab('outbox')}>
          Local Terminal Outbox ({outbox.length})
        </Button>
        {canManageSync && (
          <Button size="sm" variant={tab === 'reconcile' ? 'default' : 'ghost'} onClick={() => setTab('reconcile')}>
            Server Reconciliation Queue
          </Button>
        )}
      </div>

      {tab === 'outbox' && (
        <Card>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted">
                  <th className="px-4 py-2 font-medium">Local Receipt #</th>
                  <th className="px-4 py-2 font-medium">Occurred</th>
                  <th className="px-4 py-2 text-right font-medium">Total</th>
                  <th className="px-4 py-2 font-medium">Status</th>
                  <th className="px-4 py-2 font-medium">Server Invoice / Details</th>
                  <th className="px-4 py-2 text-right font-medium">Clean</th>
                </tr>
              </thead>
              <tbody>
                {outbox.map((o) => (
                  <tr key={o.idempotencyKey} className="border-b border-border/60">
                    <td className="px-4 py-2 font-mono text-xs font-medium">{o.localReceiptNo}</td>
                    <td className="px-4 py-2 text-xs text-muted">{formatBusinessDateTime(o.occurredAt)}</td>
                    <td className="px-4 py-2 text-right font-medium">{formatMoney(o.payload.offlineTotal)}</td>
                    <td className="px-4 py-2">
                      <Badge
                        className={
                          o.status === 'synced'
                            ? 'border-emerald-300 text-emerald-600'
                            : o.status === 'conflict'
                              ? 'border-red-300 text-red-600'
                              : 'border-amber-300 text-amber-600'
                        }
                      >
                        {o.status}
                      </Badge>
                    </td>
                    <td className="px-4 py-2 text-xs">
                      {o.serverInvoiceNo ? (
                        <span className="inline-flex items-center gap-1 font-mono text-emerald-600">
                          <CheckCircle2 className="h-3.5 w-3.5" /> {o.serverInvoiceNo}
                        </span>
                      ) : o.conflictCode ? (
                        <span className="inline-flex items-center gap-1 text-red-600">
                          <AlertTriangle className="h-3.5 w-3.5" /> {o.conflictCode}
                        </span>
                      ) : o.lastError ? (
                        <span className="text-amber-600">Retry #{o.attempts}: {o.lastError}</span>
                      ) : (
                        <span className="text-muted">Waiting for connection…</span>
                      )}
                    </td>
                    <td className="px-4 py-2 text-right">
                      {(o.status === 'synced' || o.status === 'discarded') && (
                        <Button size="sm" variant="ghost" onClick={() => void removeOutboxEntry(o.idempotencyKey)} aria-label="Remove synced entry">
                          <Trash2 className="h-3.5 w-3.5 text-muted" />
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
                {outbox.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-muted">
                      No offline bills in this terminal's SQLite outbox.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {tab === 'reconcile' && canManageSync && (
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="h-9 rounded-md border border-border bg-card px-3 text-sm"
              aria-label="Filter sync events"
            >
              <option value="conflict">Open conflicts</option>
              <option value="resolved">Resolved</option>
              <option value="applied">Auto-applied</option>
              <option value="discarded">Discarded</option>
              <option value="">All events</option>
            </select>
          </div>

          <Card>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted">
                    <th className="px-4 py-2 font-medium">Receipt / Device</th>
                    <th className="px-4 py-2 font-medium">Occurred</th>
                    <th className="px-4 py-2 text-right font-medium">Offline Total</th>
                    <th className="px-4 py-2 font-medium">Conflict / Outcome</th>
                    <th className="px-4 py-2 text-right font-medium">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {serverEventsQ.isLoading && (
                    <tr><td colSpan={5} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td></tr>
                  )}
                  {serverEvents.map((ev) => (
                    <>
                      <tr key={ev.id} className="border-b border-border/60">
                        <td className="px-4 py-2">
                          <div className="font-mono text-xs font-medium">{ev.localReceiptNo}</div>
                          <div className="text-[11px] text-muted">{ev.branchCode} · {ev.deviceKey}</div>
                        </td>
                        <td className="px-4 py-2 text-xs text-muted">{formatBusinessDateTime(ev.occurredAt)}</td>
                        <td className="px-4 py-2 text-right font-medium">{formatMoney(ev.payload.offlineTotal)}</td>
                        <td className="px-4 py-2 text-xs">
                          <Badge className={ev.status === 'conflict' ? 'border-red-300 text-red-600' : 'border-emerald-300 text-emerald-600'}>
                            {ev.conflictCode ?? ev.status}
                          </Badge>
                          {ev.appliedInvoiceNo && (
                            <span className="ml-2 font-mono text-emerald-600">{ev.appliedInvoiceNo}</span>
                          )}
                          {ev.conflictDetails?.message && (
                            <div className="mt-1 text-muted">{ev.conflictDetails.message}</div>
                          )}
                          {ev.conflictDetails?.drifts && ev.conflictDetails.drifts.length > 0 && (
                            <div className="mt-1 space-y-0.5 text-[11px]">
                              {ev.conflictDetails.drifts.map((dr) => (
                                <div key={dr.sku}>
                                  {dr.productName}: offline <strong>{dr.offlinePrice}</strong> → live <strong>{dr.currentPrice}</strong> (×{dr.qty})
                                </div>
                              ))}
                            </div>
                          )}
                          {ev.resolutionNote && (
                            <div className="mt-1 text-[11px] text-muted">Note: {ev.resolutionNote}</div>
                          )}
                        </td>
                        <td className="px-4 py-2 text-right">
                          {ev.status === 'conflict' && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => { setResolvingId(resolvingId === ev.id ? null : ev.id); setNote(''); }}
                            >
                              Resolve
                            </Button>
                          )}
                        </td>
                      </tr>
                      {resolvingId === ev.id && (
                        <tr key={`${ev.id}-resolve`} className="bg-background/50">
                          <td colSpan={5} className="px-4 py-3">
                            <div className="flex flex-wrap items-center gap-2">
                              <Input
                                value={note}
                                onChange={(e) => setNote(e.target.value)}
                                placeholder="Admin resolution note (min 3 chars)…"
                                className="min-w-64 flex-1"
                              />
                              <Button
                                size="sm"
                                disabled={note.trim().length < 3 || resolveMut.isPending}
                                onClick={() => resolveMut.mutate({ id: ev.id, action: 'apply_current_price', resolutionNote: note })}
                              >
                                Apply at live price
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={note.trim().length < 3 || resolveMut.isPending}
                                onClick={() => resolveMut.mutate({ id: ev.id, action: 'apply_allow_negative_stock', resolutionNote: note })}
                              >
                                Approve &amp; cover stock
                              </Button>
                              <Button
                                size="sm"
                                variant="destructive"
                                disabled={note.trim().length < 3 || resolveMut.isPending}
                                onClick={() => resolveMut.mutate({ id: ev.id, action: 'discard', resolutionNote: note })}
                              >
                                Discard
                              </Button>
                            </div>
                            {resolveMut.error && (
                              <p className="mt-1 text-xs text-red-500">{(resolveMut.error as Error).message}</p>
                            )}
                          </td>
                        </tr>
                      )}
                    </>
                  ))}
                  {!serverEventsQ.isLoading && serverEvents.length === 0 && (
                    <tr><td colSpan={5} className="px-4 py-8 text-center text-muted">No sync events in this filter.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}
