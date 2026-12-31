import { loadActiveProducts } from '@/api/product-catalog';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock, CheckCircle2, Plus, Truck, X, XCircle } from 'lucide-react';
import { api } from '@/api/client';
import type { Branch } from '@hinton/shared-types';
import { formatBusinessDateTime, formatMoney } from '@hinton/shared-utils';
import { useAuthStore } from '@/stores/auth-store';
import { Badge, Button, Card, Input, Label, Skeleton } from '@/components/ui';

interface DeliveryRow {
  id: string;
  deliveryNo: string;
  customerName: string;
  address: string;
  zone: string | null;
  status: 'pending' | 'scheduled' | 'loading' | 'dispatched' | 'delivered' | 'failed' | 'cancelled';
  scheduledDate: string | null;
  deliveryCharge: string;
  attempts: number;
  vehicleRegNo: string | null;
  driverName: string | null;
  salesInvoiceNo: string | null;
  itemCount: number;
  deliveredAt: string | null;
  failureReason: string | null;
  proof: { receiverName?: string; nicNo?: string | null; note?: string | null } | null;
}

interface DeliveryDetail extends DeliveryRow {
  items: Array<{
    id: string;
    productId: string;
    productName: string;
    sku: string;
    qty: string;
    deliveredQty: string;
  }>;
}

interface VehicleRow { id: string; regNo: string; model: string | null; capacity: string | null; isActive: boolean }
interface DriverRow { id: string; name: string; phone: string; licenseNo: string | null; isActive: boolean }

const STATUS_BADGE: Record<string, string> = {
  pending: 'border-border text-muted',
  scheduled: 'border-blue-300 text-blue-600',
  loading: 'border-violet-300 text-violet-600',
  dispatched: 'border-amber-300 text-amber-600',
  delivered: 'border-emerald-300 text-emerald-600',
  failed: 'border-red-300 text-red-600',
  cancelled: 'border-border text-muted',
};

/** Phase 4 — Deliveries: dispatch board with vehicles, drivers, POD & partial delivery. */
export function DeliveriesPage(): React.JSX.Element {
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [panel, setPanel] = useState<'none' | 'schedule' | 'pod' | 'fail'>('none');
  const { hasPermission } = useAuthStore();
  const canManage = hasPermission('deliveries.manage');
  const queryClient = useQueryClient();

  const branchesQ = useQuery({
    queryKey: ['branches'],
    queryFn: () => api<Branch[]>('/branches'),
    enabled: showCreate,
  });
  const productsQ = useQuery({
    queryKey: ['products', 'picker', 'all'],
    queryFn: loadActiveProducts<{ id: string; sku: string; name: string }>,
    enabled: showCreate,
  });
  const customersQ = useQuery({
    queryKey: ['customers', 'picker'],
    queryFn: () => api<Array<{ id: string; name: string; phone: string | null; address: string | null }>>('/customers?pageSize=500'),
    enabled: showCreate,
  });
  const vehiclesQ = useQuery({
    queryKey: ['delivery', 'vehicles'],
    queryFn: () => api<VehicleRow[]>('/deliveries/vehicles'),
  });
  const driversQ = useQuery({
    queryKey: ['delivery', 'drivers'],
    queryFn: () => api<DriverRow[]>('/deliveries/drivers'),
  });

  const listQ = useQuery({
    queryKey: ['deliveries', status, query],
    queryFn: () => {
      const qs = new URLSearchParams({ pageSize: '100' });
      if (status) qs.set('status', status);
      if (query) qs.set('search', query);
      return api<DeliveryRow[]>(`/deliveries?${qs.toString()}`);
    },
  });
  const detailQ = useQuery({
    queryKey: ['delivery', selectedId],
    queryFn: () => api<DeliveryDetail>(`/deliveries/${selectedId}`),
    enabled: Boolean(selectedId),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
    if (selectedId) void queryClient.invalidateQueries({ queryKey: ['delivery', selectedId] });
    void queryClient.invalidateQueries({ queryKey: ['inventory'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
  };

  const createMut = useMutation({
    mutationFn: (body: Record<string, unknown>) => api<{ id: string }>('/deliveries', { method: 'POST', body }),
    onSuccess: (res) => {
      setShowCreate(false);
      setSelectedId(res.data.id);
      invalidate();
    },
  });
  const vehicleMut = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/deliveries/vehicles', { method: 'POST', body }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['delivery', 'vehicles'] }),
  });
  const driverMut = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/deliveries/drivers', { method: 'POST', body }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['delivery', 'drivers'] }),
  });
  const actMut = useMutation({
    mutationFn: ({ id, path, body }: { id: string; path: string; body?: Record<string, unknown> }) =>
      api(`/deliveries/${id}/${path}`, { method: 'POST', body: body ?? {} }),
    onSuccess: () => {
      setPanel('none');
      invalidate();
    },
  });

  const deliveries = listQ.data?.data ?? [];
  const d = detailQ.data?.data;
  const vehicles = vehiclesQ.data?.data ?? [];
  const drivers = driversQ.data?.data ?? [];

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Deliveries</h1>
          <p className="text-sm text-muted">
            Lorry dispatch board — schedule, dispatch, partial deliveries &amp; proof of delivery
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && setQuery(search)}
            placeholder="Delivery #, customer or address…"
            className="w-56"
          />
          <select value={status} onChange={(e) => setStatus(e.target.value)} className="h-9 rounded-md border border-border bg-card px-3 text-sm" aria-label="Filter status">
            <option value="">All statuses</option>
            <option value="pending">Pending</option>
            <option value="scheduled">Scheduled</option>
            <option value="dispatched">Dispatched (on lorry)</option>
            <option value="delivered">Delivered</option>
            <option value="failed">Failed</option>
            <option value="cancelled">Cancelled</option>
          </select>
          {canManage && (
            <Button onClick={() => setShowCreate((v) => !v)}>
              {showCreate ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
              {showCreate ? 'Cancel' : 'New delivery'}
            </Button>
          )}
        </div>
      </div>

      {showCreate && (
        <Card className="p-4">
          <DeliveryForm
            branches={branchesQ.data?.data ?? []}
            products={productsQ.data?.data ?? []}
            customers={customersQ.data?.data ?? []}
            submitting={createMut.isPending}
            error={createMut.error ? (createMut.error as Error).message : null}
            onSubmit={(body) => createMut.mutate(body)}
          />
        </Card>
      )}

      {/* Fleet quick-manage */}
      {canManage && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Card className="p-3">
            <div className="mb-2 flex items-center justify-between text-sm font-semibold">
              <span className="flex items-center gap-1.5"><Truck className="h-4 w-4" /> Vehicles ({vehicles.length})</span>
              <NewInlineForm
                placeholder="Reg no e.g. LM-4521"
                submitting={vehicleMut.isPending}
                onSubmit={(v) => vehicleMut.mutate({ regNo: v })}
              />
            </div>
            <div className="flex flex-wrap gap-1">
              {vehicles.map((v) => (
                <Badge key={v.id}>{v.regNo}{v.model ? ` · ${v.model}` : ''}</Badge>
              ))}
              {vehicles.length === 0 && <span className="text-xs text-muted">No vehicles registered yet.</span>}
            </div>
          </Card>
          <Card className="p-3">
            <div className="mb-2 flex items-center justify-between text-sm font-semibold">
              <span>Drivers ({drivers.length})</span>
              <NewInlineForm
                placeholder="Name: Phone e.g. Sunil: 0771234567"
                submitting={driverMut.isPending}
                parse
                onSubmit={(v) => {
                  const [name = '', phone = ''] = v.includes(':') ? v.split(':') : [v];
                  driverMut.mutate({ name: name.trim(), phone: phone.trim() });
                }}
              />
            </div>
            <div className="flex flex-wrap gap-1">
              {drivers.map((dr) => (
                <Badge key={dr.id}>{dr.name} · {dr.phone}</Badge>
              ))}
              {drivers.length === 0 && <span className="text-xs text-muted">No drivers registered yet.</span>}
            </div>
          </Card>
        </div>
      )}

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">Delivery #</th>
                <th className="px-4 py-2 font-medium">Customer / Address</th>
                <th className="px-4 py-2 font-medium">Lorry / Driver</th>
                <th className="px-4 py-2 font-medium">Scheduled</th>
                <th className="px-4 py-2 text-right font-medium">Charge</th>
                <th className="px-4 py-2 font-medium">Status</th>
                {canManage && <th className="px-4 py-2 text-right font-medium">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {listQ.isLoading && (
                <tr><td colSpan={7} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td></tr>
              )}
              {deliveries.map((dl) => (
                <tr
                  key={dl.id}
                  className={`cursor-pointer border-b border-border/60 hover:bg-background/50 ${selectedId === dl.id ? 'bg-primary/5' : ''}`}
                  onClick={() => { setSelectedId(dl.id); setPanel('none'); }}
                >
                  <td className="px-4 py-2 font-mono text-xs font-medium">{dl.deliveryNo}</td>
                  <td className="px-4 py-2">
                    <div className="font-medium">{dl.customerName}</div>
                    <div className="text-xs text-muted truncate max-w-48">{dl.address}</div>
                  </td>
                  <td className="px-4 py-2 text-xs text-muted">
                    {dl.vehicleRegNo ? `${dl.vehicleRegNo} · ${dl.driverName ?? ''}` : '—'}
                  </td>
                  <td className="px-4 py-2 text-xs text-muted">{dl.scheduledDate?.slice(0, 10) ?? '—'}</td>
                  <td className="px-4 py-2 text-right">{formatMoney(dl.deliveryCharge)}</td>
                  <td className="px-4 py-2">
                    <Badge className={STATUS_BADGE[dl.status] ?? ''}>{dl.status}</Badge>
                  </td>
                  {canManage && (
                    <td className="px-4 py-2 text-right" onClick={(e) => e.stopPropagation()}>
                      <div className="flex justify-end gap-1">
                        {['pending', 'failed'].includes(dl.status) && (
                          <Button size="sm" variant="outline" onClick={() => { setSelectedId(dl.id); setPanel('schedule'); }}>
                            <CalendarClock className="h-3.5 w-3.5" /> {dl.status === 'failed' ? 'Rebook' : 'Schedule'}
                          </Button>
                        )}
                        {['scheduled', 'loading'].includes(dl.status) && (
                          <Button size="sm" onClick={() => actMut.mutate({ id: dl.id, path: 'dispatch' })} title="Load & dispatch lorry (reserves stock)">
                            <Truck className="h-3.5 w-3.5" /> Dispatch
                          </Button>
                        )}
                        {dl.status === 'dispatched' && (
                          <>
                            <Button size="sm" onClick={() => { setSelectedId(dl.id); setPanel('pod'); }}>
                              <CheckCircle2 className="h-3.5 w-3.5" /> POD
                            </Button>
                            <Button size="sm" variant="destructive" onClick={() => { setSelectedId(dl.id); setPanel('fail'); }}>
                              <XCircle className="h-3.5 w-3.5" /> Failed
                            </Button>
                          </>
                        )}
                      </div>
                    </td>
                  )}
                </tr>
              ))}
              {!listQ.isLoading && deliveries.length === 0 && (
                <tr><td colSpan={7} className="px-4 py-8 text-center text-muted">No deliveries yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>

      {selectedId && d && panel === 'schedule' && (
        <Card className="border-primary/40 p-4">
          <form
            className="grid grid-cols-1 gap-3 sm:grid-cols-4"
            onSubmit={(e) => {
              e.preventDefault();
              const vehicleId = (document.getElementById('dl-vehicle') as HTMLSelectElement)?.value;
              const driverId = (document.getElementById('dl-driver') as HTMLSelectElement)?.value;
              const scheduledDate = (document.getElementById('dl-date') as HTMLInputElement)?.value;
              actMut.mutate({
                id: d.id,
                path: 'schedule',
                body: {
                  vehicleId: vehicleId || vehicles[0]?.id,
                  driverId: driverId || drivers[0]?.id,
                  scheduledDate: scheduledDate || undefined,
                },
              });
            }}
          >
            <div className="col-span-full flex items-center justify-between font-semibold">
              <span>
                {d.status === 'failed' ? `Rebook failed run ${d.deliveryNo}` : `Schedule ${d.deliveryNo}`} — {d.customerName}
              </span>
              <Button variant="ghost" size="icon" onClick={() => setPanel('none')}><X className="h-4 w-4" /></Button>
            </div>
            <div>
              <Label htmlFor="dl-vehicle">Vehicle</Label>
              <select id="dl-vehicle" className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm">
                {vehicles.map((v) => <option key={v.id} value={v.id}>{v.regNo}</option>)}
              </select>
            </div>
            <div>
              <Label htmlFor="dl-driver">Driver</Label>
              <select id="dl-driver" className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm">
                {drivers.map((dr) => <option key={dr.id} value={dr.id}>{dr.name}</option>)}
              </select>
            </div>
            <div>
              <Label htmlFor="dl-date">Delivery date</Label>
              <Input id="dl-date" type="date" defaultValue={d.scheduledDate?.slice(0, 10) ?? ''} />
            </div>
            <div className="flex items-end justify-end">
              <Button type="submit" disabled={vehicles.length === 0 || drivers.length === 0 || actMut.isPending}>
                Schedule delivery
              </Button>
            </div>
          </form>
        </Card>
      )}

      {selectedId && d && panel === 'pod' && (
        <Card className="border-primary/40 p-4">
          <form
            className="grid grid-cols-1 gap-3 sm:grid-cols-4"
            onSubmit={(e) => {
              e.preventDefault();
              const receiverName = (document.getElementById('pod-receiver') as HTMLInputElement)?.value ?? '';
              const nicNo = (document.getElementById('pod-nic') as HTMLInputElement)?.value ?? '';
              // Explicit per-product quantities; omitted lines deliver all remaining.
              const deliveredQty = d.items
                .map((item) => {
                  const input = document.getElementById(`pod-qty-${item.id}`) as HTMLInputElement | null;
                  return input?.value ? { productId: item.productId, qty: input.value } : null;
                })
                .filter((x): x is { productId: string; qty: string } => x !== null);
              actMut.mutate({
                id: d.id,
                path: 'pod',
                body: {
                  receiverName,
                  nicNo: nicNo || undefined,
                  deliveredQty: deliveredQty.length > 0 ? deliveredQty : undefined,
                },
              });
            }}
          >
            <div className="col-span-full flex items-center justify-between font-semibold">
              <span>Proof of delivery — {d.deliveryNo} ({d.attempts} attempt{d.attempts > 1 ? 's' : ''})</span>
              <Button variant="ghost" size="icon" onClick={() => setPanel('none')}><X className="h-4 w-4" /></Button>
            </div>
            <div>
              <Label htmlFor="pod-receiver">Receiver name</Label>
              <Input id="pod-receiver" required minLength={2} placeholder="e.g. Mr. Perera (site)" />
            </div>
            <div>
              <Label htmlFor="pod-nic">NIC / ID (optional)</Label>
              <Input id="pod-nic" placeholder="e.g. 853412345V" />
            </div>
            <div className="sm:col-span-2">
              <Label>Delivered quantities (leave blank to deliver all remaining)</Label>
              <div className="mt-1 grid grid-cols-2 gap-2">
                {d.items.map((item) => {
                  const outstanding = Number(item.qty) - Number(item.deliveredQty);
                  const itemWithId = item as unknown as { productId: string };
                  return (
                    <div key={item.id} className="flex items-center gap-2">
                      <span className="truncate text-xs">{item.productName}</span>
                      <Input
                        id={`pod-qty-${item.id}`}
                        data-product-id={itemWithId.productId}
                        type="number"
                        min={0}
                        max={outstanding}
                        step="any"
                        placeholder={`${outstanding} left`}
                        className="h-8 w-24 text-right"
                      />
                    </div>
                  );
                })}
              </div>
            </div>
            {actMut.error && <p className="col-span-full text-xs text-red-500">{(actMut.error as Error).message}</p>}
            <div className="col-span-full flex justify-end">
              <Button type="submit" disabled={actMut.isPending}>Confirm delivery</Button>
            </div>
          </form>
        </Card>
      )}

      {selectedId && d && panel === 'fail' && (
        <Card className="border-red-500/40 p-4">
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              const reason = (document.getElementById('fail-reason') as HTMLInputElement)?.value;
              actMut.mutate({ id: d.id, path: 'fail', body: { reason } });
            }}
          >
            <div className="flex items-center justify-between font-semibold text-red-600">
              <span>Mark {d.deliveryNo} as failed (stock returns to shop)</span>
              <Button variant="ghost" size="icon" onClick={() => setPanel('none')}><X className="h-4 w-4" /></Button>
            </div>
            <Input id="fail-reason" required minLength={3} placeholder="e.g. Customer absent at site / road closed" />
            <div className="flex justify-end">
              <Button type="submit" variant="destructive" disabled={actMut.isPending}>Confirm failure</Button>
            </div>
          </form>
        </Card>
      )}

      {selectedId && d && panel === 'none' && (
        <Card className="p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="font-semibold">{d.deliveryNo} — {d.customerName}</h2>
              <p className="text-sm text-muted">{d.address}{d.zone ? ` · ${d.zone}` : ''}</p>
              {d.proof?.receiverName && (
                <p className="mt-1 text-xs text-emerald-600">
                  POD: {d.proof.receiverName}{d.proof.nicNo ? ` (NIC ${d.proof.nicNo})` : ''}
                  {d.deliveredAt ? ` · ${formatBusinessDateTime(d.deliveredAt)}` : ''}
                </p>
              )}
              {d.failureReason && <p className="mt-1 text-xs text-red-500">Failed: {d.failureReason}</p>}
            </div>
            <Badge className={STATUS_BADGE[d.status] ?? ''}>{d.status}</Badge>
          </div>
          <table className="mt-3 w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="py-1.5 font-medium">Item</th>
                <th className="py-1.5 text-right font-medium">Ordered</th>
                <th className="py-1.5 text-right font-medium">Delivered</th>
                <th className="py-1.5 text-right font-medium">Outstanding</th>
              </tr>
            </thead>
            <tbody>
              {d.items.map((i) => (
                <tr key={i.id} className="border-b border-border/40">
                  <td className="py-1.5">{i.productName} <span className="font-mono text-xs text-muted">({i.sku})</span></td>
                  <td className="py-1.5 text-right">{i.qty}</td>
                  <td className="py-1.5 text-right text-emerald-600">{i.deliveredQty}</td>
                  <td className="py-1.5 text-right font-medium">{Number(i.qty) - Number(i.deliveredQty)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  );
}

function NewInlineForm({ placeholder, submitting, onSubmit, parse = false }: {
  placeholder: string;
  submitting: boolean;
  onSubmit: (value: string) => void;
  parse?: boolean;
}): React.JSX.Element {
  const [value, setValue] = useState('');
  return (
    <form
      className="flex items-center gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (!value.trim()) return;
        onSubmit(value.trim());
        setValue('');
      }}
    >
      <Input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={placeholder}
        className="h-7 w-48 text-xs"
      />
      <Button type="submit" size="sm" variant="outline" disabled={submitting || !value.trim()}>
        <Plus className="h-3 w-3" />
      </Button>
      <span hidden>{parse ? 'parse' : ''}</span>
    </form>
  );
}

function DeliveryForm({ branches, products, customers, submitting, error, onSubmit }: {
  branches: Branch[];
  products: Array<{ id: string; sku: string; name: string }>;
  customers: Array<{ id: string; name: string; phone: string | null; address: string | null }>;
  submitting: boolean;
  error: string | null;
  onSubmit: (body: Record<string, unknown>) => void;
}): React.JSX.Element {
  const [branchId, setBranchId] = useState(branches[0]?.id ?? '');
  const [customerId, setCustomerId] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [address, setAddress] = useState('');
  const [zone, setZone] = useState('');
  const [phone, setPhone] = useState('');
  const [charge, setCharge] = useState('0.00');
  const [scheduledDate, setScheduledDate] = useState('');
  const [lines, setLines] = useState([{ productId: '', qty: '10' }]);

  const onCustomerPick = (id: string) => {
    setCustomerId(id);
    const c = customers.find((x) => x.id === id);
    if (c) {
      setCustomerName(c.name);
      setAddress(c.address ?? '');
      setPhone(c.phone ?? '');
    }
  };

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        const validLines = lines.filter((l) => l.productId && Number(l.qty) > 0);
        if (validLines.length === 0 || address.trim().length < 5) return;
        onSubmit({
          branchId: branchId || branches[0]?.id,
          customerId: customerId || null,
          customerName,
          address,
          zone: zone || undefined,
          phone: phone || undefined,
          deliveryCharge: charge || '0.00',
          scheduledDate: scheduledDate || undefined,
          items: validLines.map((l) => ({ productId: l.productId, qty: l.qty })),
        });
      }}
    >
      <h3 className="font-semibold">New delivery</h3>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div>
          <Label htmlFor="dl-br">Branch</Label>
          <select id="dl-br" value={branchId || branches[0]?.id || ''} onChange={(e) => setBranchId(e.target.value)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm">
            {branches.map((b) => <option key={b.id} value={b.id}>{b.code}</option>)}
          </select>
        </div>
        <div>
          <Label htmlFor="dl-cust">Customer (fills details)</Label>
          <select id="dl-cust" value={customerId} onChange={(e) => onCustomerPick(e.target.value)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm">
            <option value="">Walk-in / manual</option>
            {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <div>
          <Label htmlFor="dl-cname">Customer name</Label>
          <Input id="dl-cname" required minLength={2} value={customerName} onChange={(e) => setCustomerName(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="dl-phone">Phone</Label>
          <Input id="dl-phone" value={phone} onChange={(e) => setPhone(e.target.value)} />
        </div>
        <div className="sm:col-span-2">
          <Label htmlFor="dl-addr">Delivery address</Label>
          <Input id="dl-addr" required minLength={5} value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Site / house no, road, town" />
        </div>
        <div>
          <Label htmlFor="dl-zone">Zone / route</Label>
          <Input id="dl-zone" value={zone} onChange={(e) => setZone(e.target.value)} placeholder="e.g. Panadura North" />
        </div>
        <div>
          <Label htmlFor="dl-charge">Delivery charge (LKR)</Label>
          <Input id="dl-charge" value={charge} onChange={(e) => setCharge(e.target.value.replace(/[^\d.]/g, ''))} />
        </div>
        <div>
          <Label htmlFor="dl-date">Target date</Label>
          <Input id="dl-date" type="date" value={scheduledDate} onChange={(e) => setScheduledDate(e.target.value)} />
        </div>
      </div>

      <div className="space-y-2">
        {lines.map((line, i) => (
          <div key={i} className="grid grid-cols-12 items-center gap-2">
            <select
              value={line.productId}
              onChange={(e) => setLines((prev) => prev.map((l, j) => (j === i ? { ...l, productId: e.target.value } : l)))}
              className="col-span-9 h-9 rounded-md border border-border bg-card px-2 text-sm"
            >
              <option value="">Select product…</option>
              {products.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.sku})</option>)}
            </select>
            <Input
              className="col-span-2 text-center"
              value={line.qty}
              onChange={(e) => setLines((prev) => prev.map((l, j) => (j === i ? { ...l, qty: e.target.value.replace(/[^\d.]/g, '') } : l)))}
              placeholder="Qty"
            />
            <button
              type="button"
              aria-label="Remove line"
              className="col-span-1 rounded p-1 text-muted hover:text-red-500"
              onClick={() => setLines((prev) => prev.filter((_, j) => j !== i))}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        ))}
        <Button type="button" variant="outline" size="sm" onClick={() => setLines((p) => [...p, { productId: '', qty: '10' }])}>
          <Plus className="h-3.5 w-3.5" /> Add item
        </Button>
      </div>

      {error && <p className="text-xs text-red-500">{error}</p>}
      <div className="flex justify-end">
        <Button type="submit" disabled={submitting}>{submitting ? 'Saving…' : 'Create delivery'}</Button>
      </div>
    </form>
  );
}
