import { loadActiveProducts } from '@/api/product-catalog';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Phone, Plus, X } from 'lucide-react';
import { api } from '@/api/client';
import { formatBusinessDateTime, formatMoney } from '@hinton/shared-utils';
import { useAuthStore } from '@/stores/auth-store';
import { Badge, Button, Card, Input, Label, Skeleton } from '@/components/ui';

type CrmTab = 'leads' | 'followups' | 'inactive' | 'promotions';

interface LeadRow {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  source: string;
  status: 'new' | 'contacted' | 'qualified' | 'converted' | 'lost';
  interest: string | null;
  nextFollowupAt: string | null;
  notes: string | null;
  assignedToName: string | null;
  convertedCustomerName: string | null;
}

interface FollowupRow {
  id: string;
  customerName: string;
  customerCode: string;
  channel: string;
  summary: string;
  nextFollowupAt: string | null;
  doneByName: string | null;
  createdAt: string;
}

interface InactiveCustomerRow {
  id: string;
  code: string;
  name: string;
  phone: string | null;
  customerType: string;
  lastPurchaseAt: string | null;
  lifetimeValue: string;
}

interface PromotionRow {
  id: string;
  name: string;
  promoType: string;
  value: string;
  minQty: string;
  bundlePrice: string | null;
  startsOn: string;
  endsOn: string | null;
  customerScope: string;
  marginFloorPct: string;
  status: 'active' | 'paused' | 'ended';
  productNames: string[];
}

const LEAD_BADGE: Record<string, string> = {
  new: 'border-blue-300 text-blue-600',
  contacted: 'border-violet-300 text-violet-600',
  qualified: 'border-amber-300 text-amber-600',
  converted: 'border-emerald-300 text-emerald-600',
  lost: 'border-red-300 text-red-600',
};

/** Phase 4 — CRM: leads pipeline, follow-ups, inactive customers & promotions. */
export function CrmPage({ initialTab = 'leads' }: { initialTab?: CrmTab }): React.JSX.Element {
  const [tab, setTab] = useState<CrmTab>(initialTab);
  const { hasPermission } = useAuthStore();
  const canManage = hasPermission('crm.manage');
  const canManagePromos = hasPermission('promotions.manage');
  const queryClient = useQueryClient();

  const leadsQ = useQuery({
    queryKey: ['crm', 'leads'],
    queryFn: () => api<LeadRow[]>('/crm/leads?pageSize=100'),
    enabled: tab === 'leads',
  });
  const followupsQ = useQuery({
    queryKey: ['crm', 'followups'],
    queryFn: () => api<FollowupRow[]>('/crm/followups?pageSize=100'),
    enabled: tab === 'followups',
  });
  const inactiveQ = useQuery({
    queryKey: ['crm', 'inactive'],
    queryFn: () => api<InactiveCustomerRow[]>('/crm/inactive-customers?days=60'),
    enabled: tab === 'inactive',
  });
  const promosQ = useQuery({
    queryKey: ['promotions'],
    queryFn: () => api<PromotionRow[]>('/promotions?pageSize=100'),
    enabled: tab === 'promotions',
  });

  const createLeadMut = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/crm/leads', { method: 'POST', body }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['crm', 'leads'] }),
  });
  const updateLeadMut = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api(`/crm/leads/${id}`, { method: 'PATCH', body }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['crm', 'leads'] }),
  });
  const createPromoMut = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/promotions', { method: 'POST', body }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['promotions'] }),
  });
  const updatePromoMut = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api(`/promotions/${id}`, { method: 'PATCH', body }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['promotions'] }),
  });

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-5">
      <div>
        <h1 className="text-xl font-semibold">CRM &amp; Promotions</h1>
        <p className="text-sm text-muted">
          Contractor leads, follow-ups, inactive-customer win-backs and bundle promotions
        </p>
      </div>

      <div className="flex flex-wrap gap-1 border-b border-border pb-2">
        {(
          [
            ['leads', 'Leads Pipeline', 'crm.read'],
            ['followups', 'Follow-ups', 'crm.read'],
            ['inactive', 'Inactive Customers', 'crm.read'],
            ['promotions', 'Promotions', 'promotions.read'],
          ] as const
        )
          .filter(([, , perm]) => hasPermission(perm))
          .map(([key, label]) => (
            <Button key={key} size="sm" variant={tab === key ? 'default' : 'ghost'} onClick={() => setTab(key)}>
              {label}
            </Button>
          ))}
      </div>

      {tab === 'leads' && (
        <LeadsTab
          rows={leadsQ.data?.data ?? []}
          loading={leadsQ.isLoading}
          canManage={canManage}
          submitting={createLeadMut.isPending}
          error={createLeadMut.error ? (createLeadMut.error as Error).message : null}
          onCreate={(body) => createLeadMut.mutate(body)}
          onUpdate={(id, body) => updateLeadMut.mutate({ id, body })}
        />
      )}

      {tab === 'followups' && (
        <Card>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted">
                  <th className="px-4 py-2 font-medium">When</th>
                  <th className="px-4 py-2 font-medium">Customer</th>
                  <th className="px-4 py-2 font-medium">Channel</th>
                  <th className="px-4 py-2 font-medium">Summary</th>
                  <th className="px-4 py-2 font-medium">Next follow-up</th>
                  <th className="px-4 py-2 font-medium">By</th>
                </tr>
              </thead>
              <tbody>
                {followupsQ.isLoading && (
                  <tr><td colSpan={6} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td></tr>
                )}
                {(followupsQ.data?.data ?? []).map((f) => (
                  <tr key={f.id} className="border-b border-border/60">
                    <td className="px-4 py-2 text-xs text-muted">{formatBusinessDateTime(f.createdAt)}</td>
                    <td className="px-4 py-2 font-medium">{f.customerName}</td>
                    <td className="px-4 py-2"><Badge>{f.channel}</Badge></td>
                    <td className="px-4 py-2">{f.summary}</td>
                    <td className="px-4 py-2 text-xs">{f.nextFollowupAt?.slice(0, 10) ?? '—'}</td>
                    <td className="px-4 py-2 text-xs text-muted">{f.doneByName ?? '—'}</td>
                  </tr>
                ))}
                {!followupsQ.isLoading && (followupsQ.data?.data ?? []).length === 0 && (
                  <tr><td colSpan={6} className="px-4 py-8 text-center text-muted">No follow-ups logged yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {tab === 'inactive' && (
        <Card>
          <div className="border-b border-border px-4 py-2 text-sm font-medium">
            Customers with no purchases in 60+ days — call them for a win-back offer
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted">
                  <th className="px-4 py-2 font-medium">Customer</th>
                  <th className="px-4 py-2 font-medium">Phone</th>
                  <th className="px-4 py-2 font-medium">Last purchase</th>
                  <th className="px-4 py-2 text-right font-medium">Lifetime value</th>
                </tr>
              </thead>
              <tbody>
                {inactiveQ.isLoading && (
                  <tr><td colSpan={4} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td></tr>
                )}
                {(inactiveQ.data?.data ?? []).map((c) => (
                  <tr key={c.id} className="border-b border-border/60">
                    <td className="px-4 py-2">
                      <div className="font-medium">{c.name}</div>
                      <div className="font-mono text-xs text-muted">{c.code} · {c.customerType}</div>
                    </td>
                    <td className="px-4 py-2">
                      <span className="inline-flex items-center gap-1">
                        <Phone className="h-3.5 w-3.5 text-muted" /> {c.phone ?? '—'}
                      </span>
                    </td>
                    <td className="px-4 py-2 text-xs text-muted">
                      {c.lastPurchaseAt ? formatBusinessDateTime(c.lastPurchaseAt) : 'Never purchased'}
                    </td>
                    <td className="px-4 py-2 text-right font-medium">{formatMoney(c.lifetimeValue)}</td>
                  </tr>
                ))}
                {!inactiveQ.isLoading && (inactiveQ.data?.data ?? []).length === 0 && (
                  <tr><td colSpan={4} className="px-4 py-8 text-center text-muted">No inactive customers in the last 60 days. 🎉</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {tab === 'promotions' && (
        <PromotionsTab
          rows={promosQ.data?.data ?? []}
          loading={promosQ.isLoading}
          canManage={canManagePromos}
          submitting={createPromoMut.isPending}
          error={createPromoMut.error ? (createPromoMut.error as Error).message : null}
          onCreate={(body) => createPromoMut.mutate(body)}
          onUpdate={(id, body) => updatePromoMut.mutate({ id, body })}
        />
      )}
    </div>
  );
}

function LeadsTab({ rows, loading, canManage, submitting, error, onCreate, onUpdate }: {
  rows: LeadRow[];
  loading: boolean;
  canManage: boolean;
  submitting: boolean;
  error: string | null;
  onCreate: (body: Record<string, unknown>) => void;
  onUpdate: (id: string, body: Record<string, unknown>) => void;
}): React.JSX.Element {
  const [showNew, setShowNew] = useState(false);
  const [form, setForm] = useState({ name: '', phone: '', source: 'walk_in', interest: '', nextFollowupAt: '', notes: '' });
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  return (
    <div className="flex flex-col gap-3">
      {canManage && (
        <div className="flex justify-end">
          <Button size="sm" onClick={() => setShowNew((v) => !v)}>
            {showNew ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
            {showNew ? 'Cancel' : 'New lead'}
          </Button>
        </div>
      )}
      {showNew && (
        <Card className="p-4">
          <form
            className="grid grid-cols-1 gap-3 sm:grid-cols-3"
            onSubmit={(e) => {
              e.preventDefault();
              onCreate({
                name: form.name,
                phone: form.phone,
                source: form.source,
                interest: form.interest || undefined,
                nextFollowupAt: form.nextFollowupAt || undefined,
                notes: form.notes || undefined,
              });
              setShowNew(false);
              setForm({ name: '', phone: '', source: 'walk_in', interest: '', nextFollowupAt: '', notes: '' });
            }}
          >
            <div>
              <Label htmlFor="ld-name">Name</Label>
              <Input id="ld-name" required minLength={3} value={form.name} onChange={(e) => set('name', e.target.value)} />
            </div>
            <div>
              <Label htmlFor="ld-phone">Phone</Label>
              <Input id="ld-phone" required value={form.phone} onChange={(e) => set('phone', e.target.value)} />
            </div>
            <div>
              <Label htmlFor="ld-src">Source</Label>
              <select id="ld-src" value={form.source} onChange={(e) => set('source', e.target.value)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm">
                <option value="walk_in">Walk-in</option>
                <option value="referral">Referral</option>
                <option value="facebook">Facebook</option>
                <option value="whatsapp">WhatsApp</option>
                <option value="site_visit">Site visit</option>
                <option value="other">Other</option>
              </select>
            </div>
            <div>
              <Label htmlFor="ld-int">Interest / project</Label>
              <Input id="ld-int" value={form.interest} onChange={(e) => set('interest', e.target.value)} placeholder="e.g. House build in Horana" />
            </div>
            <div>
              <Label htmlFor="ld-next">Next follow-up</Label>
              <Input id="ld-next" type="date" value={form.nextFollowupAt} onChange={(e) => set('nextFollowupAt', e.target.value)} />
            </div>
            {error && <p className="col-span-full text-xs text-red-500">{error}</p>}
            <div className="col-span-full flex justify-end">
              <Button type="submit" disabled={submitting}>{submitting ? 'Saving…' : 'Add lead'}</Button>
            </div>
          </form>
        </Card>
      )}
      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">Lead</th>
                <th className="px-4 py-2 font-medium">Interest</th>
                <th className="px-4 py-2 font-medium">Next follow-up</th>
                <th className="px-4 py-2 font-medium">Status</th>
                {canManage && <th className="px-4 py-2 text-right font-medium">Advance</th>}
              </tr>
            </thead>
            <tbody>
              {loading && <tr><td colSpan={5} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td></tr>}
              {rows.map((l) => (
                <tr key={l.id} className="border-b border-border/60">
                  <td className="px-4 py-2">
                    <div className="font-medium">{l.name}</div>
                    <div className="text-xs text-muted">{l.phone} · {l.source.replace('_', ' ')}</div>
                    {l.notes && <div className="text-xs text-muted truncate max-w-48">{l.notes}</div>}
                  </td>
                  <td className="px-4 py-2 text-muted">{l.interest ?? '—'}</td>
                  <td className="px-4 py-2 text-xs">{l.nextFollowupAt?.slice(0, 10) ?? '—'}</td>
                  <td className="px-4 py-2">
                    <Badge className={LEAD_BADGE[l.status] ?? ''}>{l.status}</Badge>
                    {l.convertedCustomerName && (
                      <div className="text-[11px] text-emerald-600">→ {l.convertedCustomerName}</div>
                    )}
                  </td>
                  {canManage && (
                    <td className="px-4 py-2 text-right">
                      <div className="flex justify-end gap-1">
                        {l.status === 'new' && (
                          <Button size="sm" variant="outline" onClick={() => onUpdate(l.id, { status: 'contacted' })}>Contacted</Button>
                        )}
                        {l.status === 'contacted' && (
                          <Button size="sm" variant="outline" onClick={() => onUpdate(l.id, { status: 'qualified' })}>Qualified</Button>
                        )}
                        {['new', 'contacted', 'qualified'].includes(l.status) && (
                          <>
                            <Button size="sm" onClick={() => onUpdate(l.id, { status: 'converted' })}>Converted</Button>
                            <Button size="sm" variant="destructive" onClick={() => onUpdate(l.id, { status: 'lost' })}>Lost</Button>
                          </>
                        )}
                      </div>
                    </td>
                  )}
                </tr>
              ))}
              {!loading && rows.length === 0 && (
                <tr><td colSpan={5} className="px-4 py-8 text-center text-muted">No leads yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

function PromotionsTab({ rows, loading, canManage, submitting, error, onCreate, onUpdate }: {
  rows: PromotionRow[];
  loading: boolean;
  canManage: boolean;
  submitting: boolean;
  error: string | null;
  onCreate: (body: Record<string, unknown>) => void;
  onUpdate: (id: string, body: Record<string, unknown>) => void;
}): React.JSX.Element {
  const [showNew, setShowNew] = useState(false);
  const productsQ = useQuery({
    queryKey: ['products', 'picker', 'all'],
    queryFn: loadActiveProducts<{ id: string; sku: string; name: string }>,
    enabled: showNew,
  });
  const [form, setForm] = useState({
    name: '', promoType: 'percent', value: '5', bundlePrice: '', minQty: '1',
    customerScope: 'all', marginFloorPct: '5', endsOn: '', productIds: [] as string[],
  });
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  return (
    <div className="flex flex-col gap-3">
      {canManage && (
        <div className="flex justify-end">
          <Button size="sm" onClick={() => setShowNew((v) => !v)}>
            {showNew ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
            {showNew ? 'Cancel' : 'New promotion'}
          </Button>
        </div>
      )}
      {showNew && (
        <Card className="p-4">
          <form
            className="grid grid-cols-1 gap-3 sm:grid-cols-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (form.productIds.length === 0) return;
              onCreate({
                name: form.name,
                promoType: form.promoType,
                value: form.value || '0.00',
                bundlePrice: form.promoType === 'bundle' || form.promoType === 'package' ? form.bundlePrice : null,
                minQty: form.minQty || '1',
                customerScope: form.customerScope,
                marginFloorPct: Number(form.marginFloorPct) || 0,
                endsOn: form.endsOn || null,
                productIds: form.productIds,
              });
              setShowNew(false);
            }}
          >
            <div>
              <Label htmlFor="pm-name">Promotion name</Label>
              <Input id="pm-name" required minLength={3} value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="e.g. Painting Starter Kit" />
            </div>
            <div>
              <Label htmlFor="pm-type">Type</Label>
              <select id="pm-type" value={form.promoType} onChange={(e) => set('promoType', e.target.value)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm">
                <option value="percent">Percent off</option>
                <option value="fixed">Fixed amount off</option>
                <option value="bulk">Bulk (min qty)</option>
                <option value="bundle">Bundle price</option>
                <option value="package">Package price</option>
              </select>
            </div>
            <div>
              <Label htmlFor="pm-val">Value (% or LKR off)</Label>
              <Input id="pm-val" value={form.value} onChange={(e) => set('value', e.target.value.replace(/[^\d.]/g, ''))} />
            </div>
            {(form.promoType === 'bundle' || form.promoType === 'package') && (
              <div>
                <Label htmlFor="pm-bundle">Bundle / package price (LKR)</Label>
                <Input id="pm-bundle" required value={form.bundlePrice} onChange={(e) => set('bundlePrice', e.target.value.replace(/[^\d.]/g, ''))} />
              </div>
            )}
            <div>
              <Label htmlFor="pm-min">Min qty (bulk)</Label>
              <Input id="pm-min" value={form.minQty} onChange={(e) => set('minQty', e.target.value.replace(/[^\d.]/g, ''))} />
            </div>
            <div>
              <Label htmlFor="pm-scope">Customer scope</Label>
              <select id="pm-scope" value={form.customerScope} onChange={(e) => set('customerScope', e.target.value)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm">
                <option value="all">All customers</option>
                <option value="retail">Retail only</option>
                <option value="wholesale">Wholesale only</option>
                <option value="contractor">Contractors only</option>
              </select>
            </div>
            <div>
              <Label htmlFor="pm-floor">Margin floor (%)</Label>
              <Input id="pm-floor" value={form.marginFloorPct} onChange={(e) => set('marginFloorPct', e.target.value.replace(/[^\d.]/g, ''))} />
            </div>
            <div>
              <Label htmlFor="pm-end">Ends on (optional)</Label>
              <Input id="pm-end" type="date" value={form.endsOn} onChange={(e) => set('endsOn', e.target.value)} />
            </div>
            <div className="sm:col-span-3">
              <Label>Products in this promotion</Label>
              <div className="mt-1 grid max-h-40 grid-cols-2 gap-1 overflow-y-auto rounded-md border border-border p-2 sm:grid-cols-3">
                {(productsQ.data?.data ?? []).map((p) => (
                  <label key={p.id} className="flex items-center gap-1.5 text-xs">
                    <input
                      type="checkbox"
                      checked={form.productIds.includes(p.id)}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          productIds: e.target.checked
                            ? [...f.productIds, p.id]
                            : f.productIds.filter((x) => x !== p.id),
                        }))
                      }
                    />
                    <span className="truncate">{p.name}</span>
                  </label>
                ))}
              </div>
            </div>
            {error && <p className="col-span-full text-xs text-red-500">{error}</p>}
            <div className="col-span-full flex justify-end">
              <Button type="submit" disabled={submitting}>{submitting ? 'Saving…' : 'Create promotion'}</Button>
            </div>
          </form>
        </Card>
      )}
      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">Promotion</th>
                <th className="px-4 py-2 font-medium">Deal</th>
                <th className="px-4 py-2 font-medium">Products</th>
                <th className="px-4 py-2 font-medium">Window</th>
                <th className="px-4 py-2 font-medium">Status</th>
                {canManage && <th className="px-4 py-2 text-right font-medium">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {loading && <tr><td colSpan={6} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td></tr>}
              {rows.map((p) => (
                <tr key={p.id} className="border-b border-border/60">
                  <td className="px-4 py-2 font-medium">{p.name}</td>
                  <td className="px-4 py-2 text-xs">
                    {p.promoType === 'percent' && `${p.value}% off`}
                    {p.promoType === 'fixed' && `Rs ${p.value} off`}
                    {p.promoType === 'bulk' && `Rs ${p.value} off (min ${p.minQty})`}
                    {(p.promoType === 'bundle' || p.promoType === 'package') && `Rs ${p.bundlePrice} bundle`}
                    <div className="text-muted">floor {p.marginFloorPct}% · {p.customerScope}</div>
                  </td>
                  <td className="px-4 py-2 text-xs text-muted max-w-56">
                    {p.productNames.slice(0, 3).join(', ')}
                    {p.productNames.length > 3 ? ` +${p.productNames.length - 3} more` : ''}
                  </td>
                  <td className="px-4 py-2 text-xs">
                    {p.startsOn?.slice(0, 10)} → {p.endsOn?.slice(0, 10) ?? '—'}
                  </td>
                  <td className="px-4 py-2">
                    <Badge className={p.status === 'active' ? 'border-emerald-300 text-emerald-600' : p.status === 'paused' ? 'border-amber-300 text-amber-600' : ''}>
                      {p.status}
                    </Badge>
                  </td>
                  {canManage && (
                    <td className="px-4 py-2 text-right">
                      {p.status !== 'ended' && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => onUpdate(p.id, { status: p.status === 'active' ? 'paused' : 'active' })}
                        >
                          {p.status === 'active' ? 'Pause' : 'Activate'}
                        </Button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
              {!loading && rows.length === 0 && (
                <tr><td colSpan={6} className="px-4 py-8 text-center text-muted">No promotions yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
