import { loadActiveProducts } from '@/api/product-catalog';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Check, ClipboardCheck, Plus, SlidersHorizontal, Truck, X } from 'lucide-react';
import { api } from '@/api/client';
import { useAuthStore } from '@/stores/auth-store';
import { formatBusinessDateTime, formatMoney } from '@hinton/shared-utils';
import { Badge, Button, Card, Input, Label, Skeleton } from '@/components/ui';

type InvTab = 'balances' | 'movements' | 'transfers' | 'counts';

interface WarehouseRow {
  id: string;
  code: string;
  name: string;
  branchName: string | null;
}

interface BalanceRow {
  id: string;
  warehouseId: string;
  productId: string;
  productSku: string;
  productName: string;
  warehouseName: string;
  branchName: string | null;
  qtyOnHand: string;
  qtyReserved: string;
  qtyAvailable: string;
  minStockLevel: string;
  reorderQty: string;
  stockValue?: string;
  avgCost?: string;
  unitAbbr: string;
}

interface MovementRow {
  id: string;
  sku: string;
  productName: string;
  warehouseCode: string;
  movementType: string;
  qtyDelta: string;
  balanceAfter: string;
  note: string | null;
  performedByName: string | null;
  performedAt: string;
}

interface TransferRow {
  id: string;
  transferNo: string;
  fromWarehouseName: string;
  toWarehouseName: string;
  status: 'draft' | 'in_transit' | 'received' | 'cancelled';
  itemCount: number;
  createdAt: string;
}

interface CountRow {
  id: string;
  countNo: string;
  warehouseName: string;
  status: 'in_progress' | 'completed' | 'cancelled';
  totalItems: number;
  countedItems: number;
  createdAt: string;
}

interface CountDetail extends CountRow {
  items: Array<{
    id: string;
    productId: string;
    sku: string;
    productName: string;
    systemQty: string;
    countedQty: string | null;
    varianceQty: string | null;
  }>;
}

/** Phase 2 complete — Balances + Adjustments, Movement Ledger, Inter-Branch Transfers & Physical Stock Counts. */
export function InventoryPage(): React.JSX.Element {
  const [tab, setTab] = useState<InvTab>('balances');
  const { hasPermission } = useAuthStore();
  const canSeeCosts = hasPermission('products.cost.view');
  const canAdjust = hasPermission('inventory.adjust');
  const canTransfer = hasPermission('inventory.transfer');
  const canCount = hasPermission('inventory.count');

  const whQ = useQuery({
    queryKey: ['inventory', 'warehouses'],
    queryFn: () => api<WarehouseRow[]>('/inventory/warehouses'),
  });
  const warehouses = whQ.data?.data ?? [];

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-5">
      <div>
        <h1 className="text-xl font-semibold">Inventory</h1>
        <p className="text-sm text-muted">
          Branch stock balances, immutable movement ledger, inter-branch transfers and physical counts
        </p>
      </div>

      <div className="flex flex-wrap gap-1 border-b border-border pb-2">
        {(
          [
            ['balances', 'Stock Balances'],
            ['movements', 'Movement Ledger'],
            ['transfers', 'Stock Transfers'],
            ['counts', 'Physical Counts'],
          ] as const
        ).map(([key, label]) => (
          <Button key={key} size="sm" variant={tab === key ? 'default' : 'ghost'} onClick={() => setTab(key)}>
            {label}
          </Button>
        ))}
      </div>

      {tab === 'balances' && <BalancesTab warehouses={warehouses} canSeeCosts={canSeeCosts} canAdjust={canAdjust} />}
      {tab === 'movements' && <MovementsTab warehouses={warehouses} />}
      {tab === 'transfers' && <TransfersTab warehouses={warehouses} canTransfer={canTransfer} />}
      {tab === 'counts' && <CountsTab warehouses={warehouses} canCount={canCount} />}
    </div>
  );
}

/* ==================== Balances + Manual Adjustment ==================== */
function BalancesTab({ warehouses, canSeeCosts, canAdjust }: {
  warehouses: WarehouseRow[];
  canSeeCosts: boolean;
  canAdjust: boolean;
}): React.JSX.Element {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [warehouseId, setWarehouseId] = useState('');
  const [lowOnly, setLowOnly] = useState(false);
  const [adjusting, setAdjusting] = useState<BalanceRow | null>(null);
  const [newQty, setNewQty] = useState('');
  const [reason, setReason] = useState('');
  const queryClient = useQueryClient();

  const { data, isLoading } = useQuery({
    queryKey: ['inventory', 'balances', query, warehouseId, lowOnly],
    queryFn: () => {
      const qs = new URLSearchParams({ pageSize: '200' });
      if (query) qs.set('search', query);
      if (warehouseId) qs.set('warehouseId', warehouseId);
      if (lowOnly) qs.set('lowStock', 'true');
      return api<BalanceRow[]>(`/inventory/balances?${qs.toString()}`);
    },
  });

  const adjustMut = useMutation({
    mutationFn: (body: { productId: string; warehouseId: string; newQty: string; reason: string }) =>
      api('/inventory/adjustments', { method: 'POST', body }),
    onSuccess: () => {
      setAdjusting(null);
      setReason('');
      void queryClient.invalidateQueries({ queryKey: ['inventory'] });
      void queryClient.invalidateQueries({ queryKey: ['pos-catalog'] });
    },
  });

  const balances = data?.data ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && setQuery(search)}
          placeholder="Search product or SKU…"
          className="w-60"
        />
        <select
          value={warehouseId}
          onChange={(e) => setWarehouseId(e.target.value)}
          className="h-9 rounded-md border border-border bg-card px-3 text-sm"
          aria-label="Filter warehouse"
        >
          <option value="">All warehouses</option>
          {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}
        </select>
        <Button variant={lowOnly ? 'default' : 'outline'} size="sm" onClick={() => setLowOnly((v) => !v)}>
          {lowOnly ? 'Showing low stock' : 'Low stock only'}
        </Button>
      </div>

      {adjusting && (
        <Card className="border-primary/40 p-4">
          <form
            className="grid grid-cols-1 gap-3 sm:grid-cols-4"
            onSubmit={(e) => {
              e.preventDefault();
              adjustMut.mutate({
                productId: adjusting.productId,
                warehouseId: adjusting.warehouseId,
                newQty,
                reason,
              });
            }}
          >
            <div className="col-span-full flex items-center justify-between">
              <div className="text-sm font-semibold">
                Adjust stock: {adjusting.productName} ({adjusting.warehouseName}) · Current: {adjusting.qtyOnHand} {adjusting.unitAbbr}
              </div>
              <Button variant="ghost" size="icon" onClick={() => setAdjusting(null)}><X className="h-4 w-4" /></Button>
            </div>
            <div>
              <Label htmlFor="adj-qty">New on-hand quantity</Label>
              <Input id="adj-qty" required value={newQty} onChange={(e) => setNewQty(e.target.value.replace(/[^\d.]/g, ''))} />
            </div>
            <div className="sm:col-span-2">
              <Label htmlFor="adj-reason">Reason (logged to audit &amp; GL)</Label>
              <Input id="adj-reason" required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Damaged cement bags written off" />
            </div>
            <div className="flex items-end justify-end">
              <Button type="submit" disabled={adjustMut.isPending}>{adjustMut.isPending ? 'Saving…' : 'Apply adjustment'}</Button>
            </div>
            {adjustMut.error && <p className="col-span-full text-xs text-red-500">{(adjustMut.error as Error).message}</p>}
          </form>
        </Card>
      )}

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">Product</th>
                <th className="px-4 py-2 font-medium">Warehouse</th>
                <th className="px-4 py-2 text-right font-medium">On hand</th>
                <th className="px-4 py-2 text-right font-medium">Available</th>
                <th className="px-4 py-2 text-right font-medium">Min level</th>
                {canSeeCosts && <th className="px-4 py-2 text-right font-medium">Stock value</th>}
                {canAdjust && <th className="px-4 py-2 text-right font-medium">Adjust</th>}
              </tr>
            </thead>
            <tbody>
              {isLoading && <tr><td colSpan={7} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td></tr>}
              {balances.map((b) => {
                const low = Number(b.qtyAvailable) <= Number(b.minStockLevel);
                return (
                  <tr key={b.id} className="border-b border-border/60 hover:bg-background/50">
                    <td className="px-4 py-2">
                      <div className="font-medium">{b.productName}</div>
                      <div className="text-xs text-muted">{b.productSku}</div>
                    </td>
                    <td className="px-4 py-2 text-muted">{b.warehouseName}</td>
                    <td className="px-4 py-2 text-right">{b.qtyOnHand}</td>
                    <td className="px-4 py-2 text-right font-medium">
                      <Badge className={low ? 'border-amber-400 text-amber-600' : ''}>
                        {b.qtyAvailable} {b.unitAbbr}
                      </Badge>
                    </td>
                    <td className="px-4 py-2 text-right text-muted">{b.minStockLevel}</td>
                    {canSeeCosts && (
                      <td className="px-4 py-2 text-right">{b.stockValue ? formatMoney(b.stockValue) : '—'}</td>
                    )}
                    {canAdjust && (
                      <td className="px-4 py-2 text-right">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => { setAdjusting(b); setNewQty(b.qtyOnHand); setReason(''); }}
                        >
                          <SlidersHorizontal className="h-3.5 w-3.5" /> Adjust
                        </Button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

/* ==================== Immutable Movement Ledger ==================== */
function MovementsTab({ warehouses }: { warehouses: WarehouseRow[] }): React.JSX.Element {
  const [warehouseId, setWarehouseId] = useState('');
  const q = useQuery({
    queryKey: ['inventory', 'movements', warehouseId],
    queryFn: () => {
      const qs = new URLSearchParams({ pageSize: '100' });
      if (warehouseId) qs.set('warehouseId', warehouseId);
      return api<MovementRow[]>(`/inventory/movements?${qs.toString()}`);
    },
  });
  const rows = q.data?.data ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex gap-2">
        <select value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)} className="h-9 rounded-md border border-border bg-card px-3 text-sm">
          <option value="">All warehouses</option>
          {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}
        </select>
      </div>
      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">When</th>
                <th className="px-4 py-2 font-medium">Product</th>
                <th className="px-4 py-2 font-medium">WH</th>
                <th className="px-4 py-2 font-medium">Type</th>
                <th className="px-4 py-2 text-right font-medium">Delta</th>
                <th className="px-4 py-2 text-right font-medium">After</th>
                <th className="px-4 py-2 font-medium">Note / By</th>
              </tr>
            </thead>
            <tbody>
              {q.isLoading && <tr><td colSpan={7} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td></tr>}
              {rows.map((m) => (
                <tr key={m.id} className="border-b border-border/60">
                  <td className="px-4 py-2 text-xs text-muted whitespace-nowrap">{formatBusinessDateTime(m.performedAt)}</td>
                  <td className="px-4 py-2">
                    <div className="font-medium">{m.productName}</div>
                    <div className="font-mono text-xs text-muted">{m.sku}</div>
                  </td>
                  <td className="px-4 py-2 font-mono text-xs">{m.warehouseCode}</td>
                  <td className="px-4 py-2"><Badge>{m.movementType.replace('_', ' ')}</Badge></td>
                  <td className={`px-4 py-2 text-right font-medium ${Number(m.qtyDelta) >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                    {Number(m.qtyDelta) > 0 ? '+' : ''}{m.qtyDelta}
                  </td>
                  <td className="px-4 py-2 text-right">{m.balanceAfter}</td>
                  <td className="px-4 py-2 text-xs text-muted">
                    {m.note ?? '—'}{m.performedByName ? ` · ${m.performedByName}` : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

/* ==================== Inter-Branch Stock Transfers ==================== */
function TransfersTab({ warehouses, canTransfer }: { warehouses: WarehouseRow[]; canTransfer: boolean }): React.JSX.Element {
  const [showNew, setShowNew] = useState(false);
  const [fromId, setFromId] = useState('');
  const [toId, setToId] = useState('');
  const [productId, setProductId] = useState('');
  const [qty, setQty] = useState('10');
  const [notes, setNotes] = useState('');
  const queryClient = useQueryClient();

  const q = useQuery({
    queryKey: ['inventory', 'transfers'],
    queryFn: () => api<TransferRow[]>('/inventory/transfers?pageSize=50'),
  });
  const productsQ = useQuery({
    queryKey: ['products', 'picker', 'all'],
    queryFn: loadActiveProducts<{ id: string; sku: string; name: string }>,
    enabled: showNew,
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['inventory'] });
    void queryClient.invalidateQueries({ queryKey: ['pos-catalog'] });
  };

  const createMut = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/inventory/transfers', { method: 'POST', body }),
    onSuccess: () => { setShowNew(false); setNotes(''); invalidate(); },
  });

  const actMut = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'dispatch' | 'receive' | 'cancel' }) =>
      api(`/inventory/transfers/${id}/${action}`, { method: 'POST' }),
    onSuccess: invalidate,
  });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex justify-end">
        {canTransfer && (
          <Button size="sm" onClick={() => setShowNew((v) => !v)}>
            {showNew ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
            {showNew ? 'Cancel' : 'New transfer'}
          </Button>
        )}
      </div>

      {showNew && (
        <Card className="p-4">
          <form
            className="grid grid-cols-1 gap-3 sm:grid-cols-4"
            onSubmit={(e) => {
              e.preventDefault();
              createMut.mutate({
                fromWarehouseId: fromId || warehouses[0]?.id,
                toWarehouseId: toId || warehouses[1]?.id,
                items: [{ productId, qty }],
                notes: notes || undefined,
              });
            }}
          >
            <div>
              <Label htmlFor="trf-from">From warehouse</Label>
              <select id="trf-from" value={fromId || warehouses[0]?.id || ''} onChange={(e) => setFromId(e.target.value)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm">
                {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}
              </select>
            </div>
            <div>
              <Label htmlFor="trf-to">To warehouse</Label>
              <select id="trf-to" value={toId || warehouses[1]?.id || ''} onChange={(e) => setToId(e.target.value)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm">
                {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}
              </select>
            </div>
            <div>
              <Label htmlFor="trf-prod">Product</Label>
              <select id="trf-prod" required value={productId} onChange={(e) => setProductId(e.target.value)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm">
                <option value="">Select…</option>
                {(productsQ.data?.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
              </select>
            </div>
            <div>
              <Label htmlFor="trf-qty">Quantity</Label>
              <Input id="trf-qty" required value={qty} onChange={(e) => setQty(e.target.value.replace(/[^\d.]/g, ''))} />
            </div>
            <div className="sm:col-span-3">
              <Label htmlFor="trf-note">Notes</Label>
              <Input id="trf-note" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. Lorry restock for Horana branch" />
            </div>
            <div className="flex items-end justify-end">
              <Button type="submit" disabled={createMut.isPending}>Create transfer</Button>
            </div>
            {createMut.error && <p className="col-span-full text-xs text-red-500">{(createMut.error as Error).message}</p>}
          </form>
        </Card>
      )}

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">Transfer #</th>
                <th className="px-4 py-2 font-medium">Route</th>
                <th className="px-4 py-2 font-medium">Items</th>
                <th className="px-4 py-2 font-medium">Status</th>
                {canTransfer && <th className="px-4 py-2 text-right font-medium">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {(q.data?.data ?? []).map((t) => (
                <tr key={t.id} className="border-b border-border/60">
                  <td className="px-4 py-2 font-mono text-xs font-medium">{t.transferNo}</td>
                  <td className="px-4 py-2">
                    <span className="inline-flex items-center gap-1.5">
                      {t.fromWarehouseName} <ArrowRight className="h-3.5 w-3.5 text-muted" /> {t.toWarehouseName}
                    </span>
                  </td>
                  <td className="px-4 py-2 text-muted">{t.itemCount} items</td>
                  <td className="px-4 py-2"><Badge>{t.status.replace('_', ' ')}</Badge></td>
                  {canTransfer && (
                    <td className="px-4 py-2 text-right">
                      <div className="flex justify-end gap-1">
                        {t.status === 'draft' && (
                          <>
                            <Button size="sm" onClick={() => actMut.mutate({ id: t.id, action: 'dispatch' })} disabled={actMut.isPending}>
                              <Truck className="h-3.5 w-3.5" /> Dispatch
                            </Button>
                            <Button size="sm" variant="outline" onClick={() => actMut.mutate({ id: t.id, action: 'cancel' })}>
                              Cancel
                            </Button>
                          </>
                        )}
                        {t.status === 'in_transit' && (
                          <Button size="sm" onClick={() => actMut.mutate({ id: t.id, action: 'receive' })} disabled={actMut.isPending}>
                            <Check className="h-3.5 w-3.5" /> Receive
                          </Button>
                        )}
                      </div>
                    </td>
                  )}
                </tr>
              ))}
              {!q.isLoading && (q.data?.data ?? []).length === 0 && (
                <tr><td colSpan={5} className="px-4 py-8 text-center text-muted">No stock transfers yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

/* ==================== Physical Stock Counts ==================== */
function CountsTab({ warehouses, canCount }: { warehouses: WarehouseRow[]; canCount: boolean }): React.JSX.Element {
  const [warehouseId, setWarehouseId] = useState('');
  const [activeId, setActiveId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const queryClient = useQueryClient();

  const q = useQuery({
    queryKey: ['inventory', 'counts'],
    queryFn: () => api<CountRow[]>('/inventory/counts?pageSize=30'),
  });
  const detailQ = useQuery({
    queryKey: ['inventory', 'count', activeId],
    queryFn: () => api<CountDetail>(`/inventory/counts/${activeId}`),
    enabled: Boolean(activeId),
  });

  const startMut = useMutation({
    mutationFn: (whId: string) => api<CountDetail>('/inventory/counts', { method: 'POST', body: { warehouseId: whId } }),
    onSuccess: (res) => {
      setActiveId(res.data.id);
      setDrafts({});
      void queryClient.invalidateQueries({ queryKey: ['inventory', 'counts'] });
    },
  });

  const saveCountsMut = useMutation({
    mutationFn: ({ id, items }: { id: string; items: Array<{ productId: string; countedQty: string }> }) =>
      api(`/inventory/counts/${id}/items`, { method: 'PATCH', body: { items } }),
    onSuccess: () => {
      setDrafts({});
      void queryClient.invalidateQueries({ queryKey: ['inventory', 'count', activeId] });
      void queryClient.invalidateQueries({ queryKey: ['inventory', 'counts'] });
    },
  });

  const completeMut = useMutation({
    mutationFn: (id: string) => api(`/inventory/counts/${id}/complete`, { method: 'POST' }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['inventory'] });
      void queryClient.invalidateQueries({ queryKey: ['pos-catalog'] });
    },
  });

  const detail = detailQ.data?.data;

  return (
    <div className="flex flex-col gap-4">
      {canCount && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <select value={warehouseId || warehouses[0]?.id || ''} onChange={(e) => setWarehouseId(e.target.value)} className="h-9 rounded-md border border-border bg-card px-3 text-sm">
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}
          </select>
          <Button size="sm" onClick={() => startMut.mutate(warehouseId || warehouses[0]?.id || '')} disabled={startMut.isPending || warehouses.length === 0}>
            <ClipboardCheck className="h-4 w-4" /> Start physical count
          </Button>
        </div>
      )}

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">Count #</th>
                <th className="px-4 py-2 font-medium">Warehouse</th>
                <th className="px-4 py-2 font-medium">Progress</th>
                <th className="px-4 py-2 font-medium">Status</th>
                <th className="px-4 py-2 text-right font-medium">Open</th>
              </tr>
            </thead>
            <tbody>
              {(q.data?.data ?? []).map((c) => (
                <tr key={c.id} className="border-b border-border/60">
                  <td className="px-4 py-2 font-mono text-xs font-medium">{c.countNo}</td>
                  <td className="px-4 py-2">{c.warehouseName}</td>
                  <td className="px-4 py-2 text-muted">{c.countedItems} / {c.totalItems} items counted</td>
                  <td className="px-4 py-2"><Badge>{c.status.replace('_', ' ')}</Badge></td>
                  <td className="px-4 py-2 text-right">
                    <Button size="sm" variant="outline" onClick={() => { setActiveId(c.id); setDrafts({}); }}>
                      {activeId === c.id ? 'Selected' : 'View'}
                    </Button>
                  </td>
                </tr>
              ))}
              {!q.isLoading && (q.data?.data ?? []).length === 0 && (
                <tr><td colSpan={5} className="px-4 py-8 text-center text-muted">No physical stock counts started yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>

      {detail && (
        <Card className="p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-semibold">{detail.countNo} — {detail.warehouseName}</h3>
              <p className="text-xs text-muted">Enter physical counted quantities; completing posts variance movements and GL entries.</p>
            </div>
            {detail.status === 'in_progress' && canCount && (
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={Object.keys(drafts).length === 0 || saveCountsMut.isPending}
                  onClick={() =>
                    saveCountsMut.mutate({
                      id: detail.id,
                      items: Object.entries(drafts).map(([productId, countedQty]) => ({ productId, countedQty })),
                    })
                  }
                >
                  Save entered counts ({Object.keys(drafts).length})
                </Button>
                <Button size="sm" onClick={() => completeMut.mutate(detail.id)} disabled={completeMut.isPending}>
                  Complete &amp; Reconcile
                </Button>
              </div>
            )}
          </div>
          <div className="max-h-96 overflow-y-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted">
                  <th className="py-1.5 font-medium">SKU / Product</th>
                  <th className="py-1.5 text-right font-medium">System qty</th>
                  <th className="py-1.5 text-right font-medium">Counted qty</th>
                  <th className="py-1.5 text-right font-medium">Variance</th>
                </tr>
              </thead>
              <tbody>
                {detail.items.map((item) => {
                  const val = drafts[item.productId] ?? item.countedQty ?? '';
                  const variance = val !== '' ? Number(val) - Number(item.systemQty) : null;
                  return (
                    <tr key={item.id} className="border-b border-border/40">
                      <td className="py-1.5">
                        <span className="font-mono text-xs text-muted">{item.sku}</span> {item.productName}
                      </td>
                      <td className="py-1.5 text-right text-muted">{item.systemQty}</td>
                      <td className="py-1.5 text-right">
                        {detail.status === 'in_progress' && canCount ? (
                          <Input
                            value={val}
                            onChange={(e) => setDrafts((d) => ({ ...d, [item.productId]: e.target.value.replace(/[^\d.]/g, '') }))}
                            className="ml-auto h-7 w-24 text-right"
                            placeholder="—"
                          />
                        ) : (
                          <span>{item.countedQty ?? '—'}</span>
                        )}
                      </td>
                      <td className={`py-1.5 text-right font-medium ${variance && variance < 0 ? 'text-red-600' : variance && variance > 0 ? 'text-emerald-600' : 'text-muted'}`}>
                        {variance === null ? '—' : `${variance > 0 ? '+' : ''}${variance}`}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
