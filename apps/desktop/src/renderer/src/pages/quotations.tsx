import { loadActiveProducts } from '@/api/product-catalog';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftRight, Check, FileText, Plus, RotateCcw, Send, X } from 'lucide-react';
import { api } from '@/api/client';
import type { Branch } from '@hinton/shared-types';
import { formatMoney } from '@hinton/shared-utils';
import { useAuthStore } from '@/stores/auth-store';
import { Badge, Button, Card, Input, Label, Skeleton } from '@/components/ui';

interface QuoteRow {
  id: string;
  quoteNo: string;
  customerName: string | null;
  status: 'draft' | 'sent' | 'accepted' | 'rejected' | 'expired' | 'converted';
  priceKind: string;
  total: string;
  validUntil: string;
  revision: number;
  itemCount: number;
  createdAt: string;
  convertedInvoiceNo?: string;
}

interface QuoteDetail extends QuoteRow {
  notes: string | null;
  rejectedReason: string | null;
  items: Array<{
    id: string;
    productId: string;
    productName: string;
    sku: string;
    qty: string;
    unitPrice: string;
    discountPct: string;
    lineTotal: string;
    isAlternative: boolean;
  }>;
  revisions: Array<{ id: string; revision: number; action: string; createdAt: string }>;
}

interface ProductOption {
  id: string;
  sku: string;
  name: string;
}

const STATUS_BADGE: Record<string, string> = {
  draft: 'border-border text-muted',
  sent: 'border-blue-300 text-blue-600',
  accepted: 'border-emerald-300 text-emerald-600',
  rejected: 'border-red-300 text-red-600',
  expired: 'border-amber-300 text-amber-600',
  converted: 'border-violet-300 text-violet-600',
};

/** Phase 4 — Quotations: hardware estimates with revisions & one-click conversion to invoice. */
export function QuotationsPage(): React.JSX.Element {
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const { hasPermission } = useAuthStore();
  const canWrite = hasPermission('quotations.write');
  const canApprove = hasPermission('quotations.approve');
  const canConvert = hasPermission('sales.write');
  const queryClient = useQueryClient();

  const branchesQ = useQuery({
    queryKey: ['branches'],
    queryFn: () => api<Branch[]>('/branches'),
    enabled: showCreate,
  });
  const productsQ = useQuery({
    queryKey: ['products', 'picker', 'all'],
    queryFn: loadActiveProducts<ProductOption>,
    enabled: showCreate || Boolean(selectedId),
  });
  const customersQ = useQuery({
    queryKey: ['customers', 'picker'],
    queryFn: () => api<Array<{ id: string; name: string; priceKind: string }>>('/customers?pageSize=500'),
    enabled: showCreate,
  });

  const listQ = useQuery({
    queryKey: ['quotations', status, query],
    queryFn: () => {
      const qs = new URLSearchParams({ pageSize: '100' });
      if (status) qs.set('status', status);
      if (query) qs.set('search', query);
      return api<QuoteRow[]>(`/quotations?${qs.toString()}`);
    },
  });
  const detailQ = useQuery({
    queryKey: ['quotation', selectedId],
    queryFn: () => api<QuoteDetail>(`/quotations/${selectedId}`),
    enabled: Boolean(selectedId),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['quotations'] });
    if (selectedId) void queryClient.invalidateQueries({ queryKey: ['quotation', selectedId] });
    void queryClient.invalidateQueries({ queryKey: ['sales'] });
    void queryClient.invalidateQueries({ queryKey: ['inventory'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
  };

  const createMut = useMutation({
    mutationFn: (body: Record<string, unknown>) => api<{ id: string }>('/quotations', { method: 'POST', body }),
    onSuccess: (res) => {
      setShowCreate(false);
      setSelectedId(res.data.id);
      invalidate();
    },
  });

  const actMut = useMutation({
    mutationFn: ({ id, path, body }: { id: string; path: string; body?: Record<string, unknown> }) =>
      api(`/quotations/${id}/${path}`, { method: 'POST', body: body ?? {} }),
    onSuccess: invalidate,
  });

  const quotes = listQ.data?.data ?? [];
  const d = detailQ.data?.data;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Quotations</h1>
          <p className="text-sm text-muted">
            Hardware estimates &amp; BOQs — send, revise, accept and convert to invoices
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && setQuery(search)}
            placeholder="Quote # or customer…"
            className="w-56"
          />
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            className="h-9 rounded-md border border-border bg-card px-3 text-sm"
            aria-label="Filter status"
          >
            <option value="">All statuses</option>
            <option value="draft">Draft</option>
            <option value="sent">Sent</option>
            <option value="accepted">Accepted</option>
            <option value="rejected">Rejected</option>
            <option value="expired">Expired</option>
            <option value="converted">Converted</option>
          </select>
          {canWrite && (
            <Button onClick={() => setShowCreate((v) => !v)}>
              {showCreate ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
              {showCreate ? 'Cancel' : 'New quotation'}
            </Button>
          )}
        </div>
      </div>

      {showCreate && (
        <Card className="p-4">
          <QuoteForm
            branches={branchesQ.data?.data ?? []}
            products={productsQ.data?.data ?? []}
            customers={customersQ.data?.data ?? []}
            submitting={createMut.isPending}
            error={createMut.error ? (createMut.error as Error).message : null}
            onSubmit={(body) => createMut.mutate(body)}
          />
        </Card>
      )}

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">Quote # / Rev</th>
                <th className="px-4 py-2 font-medium">Customer</th>
                <th className="px-4 py-2 font-medium">Valid until</th>
                <th className="px-4 py-2 text-right font-medium">Total</th>
                <th className="px-4 py-2 font-medium">Status</th>
                <th className="px-4 py-2" />
              </tr>
            </thead>
            <tbody>
              {listQ.isLoading && (
                <tr><td colSpan={6} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td></tr>
              )}
              {quotes.map((q) => (
                <tr
                  key={q.id}
                  className={`cursor-pointer border-b border-border/60 hover:bg-background/50 ${selectedId === q.id ? 'bg-primary/5' : ''}`}
                  onClick={() => setSelectedId(q.id)}
                >
                  <td className="px-4 py-2">
                    <div className="font-mono text-xs font-medium">{q.quoteNo}</div>
                    <div className="text-[11px] text-muted">Rev {q.revision} · {q.itemCount} items</div>
                  </td>
                  <td className="px-4 py-2 font-medium">{q.customerName ?? 'Walk-in'}</td>
                  <td className="px-4 py-2 text-muted text-xs">{q.validUntil?.slice(0, 10)}</td>
                  <td className="px-4 py-2 text-right font-medium">{formatMoney(q.total)}</td>
                  <td className="px-4 py-2">
                    <Badge className={STATUS_BADGE[q.status] ?? ''}>{q.status}</Badge>
                  </td>
                  <td className="px-4 py-2 text-right" onClick={(e) => e.stopPropagation()}>
                    {q.status === 'draft' && canWrite && (
                      <Button size="sm" variant="outline" onClick={() => actMut.mutate({ id: q.id, path: 'send' })}>
                        <Send className="h-3.5 w-3.5" /> Send
                      </Button>
                    )}
                    {q.status === 'sent' && canApprove && (
                      <Button size="sm" onClick={() => actMut.mutate({ id: q.id, path: 'accept' })}>
                        <Check className="h-3.5 w-3.5" /> Accept
                      </Button>
                    )}
                    {['accepted', 'sent'].includes(q.status) && canConvert && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => actMut.mutate({ id: q.id, path: 'convert' })}
                        title="Convert to POS invoice (posts stock + GL)"
                      >
                        <ArrowLeftRight className="h-3.5 w-3.5" /> Invoice
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
              {!listQ.isLoading && quotes.length === 0 && (
                <tr><td colSpan={6} className="px-4 py-8 text-center text-muted">No quotations yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>

      {selectedId && d && (
        <Card className="p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="font-semibold">{d.quoteNo} · Rev {d.revision}</h2>
              <p className="text-sm text-muted">
                {d.customerName ?? 'Walk-in'} · {d.priceKind} pricing · valid until {d.validUntil?.slice(0, 10)}
              </p>
              {d.rejectedReason && <p className="mt-1 text-xs text-red-500">Rejected: {d.rejectedReason}</p>}
            </div>
            {canWrite && ['draft', 'sent', 'rejected', 'expired'].includes(d.status) && (
              <QuoteReviseForm
                quote={d}
                products={productsQ.data?.data ?? []}
                submitting={actMut.isPending}
                onRevise={(body) => actMut.mutate({ id: d.id, path: 'revise', body })}
              />
            )}
          </div>
          <table className="mt-3 w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="py-1.5 font-medium">Item</th>
                <th className="py-1.5 text-right font-medium">Qty</th>
                <th className="py-1.5 text-right font-medium">Unit price</th>
                <th className="py-1.5 text-right font-medium">Disc %</th>
                <th className="py-1.5 text-right font-medium">Line total</th>
              </tr>
            </thead>
            <tbody>
              {d.items.map((i) => (
                <tr key={i.id} className={`border-b border-border/40 ${i.isAlternative ? 'text-muted italic' : ''}`}>
                  <td className="py-1.5">
                    {i.productName}
                    {i.isAlternative && <Badge className="ml-2">Alternative</Badge>}
                  </td>
                  <td className="py-1.5 text-right">{i.qty}</td>
                  <td className="py-1.5 text-right">{i.unitPrice}</td>
                  <td className="py-1.5 text-right">{i.discountPct}%</td>
                  <td className="py-1.5 text-right font-medium">{formatMoney(i.lineTotal)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="mt-2 flex justify-end gap-6 text-sm font-semibold">
            <span>Total: {formatMoney(d.total)}</span>
          </div>
          {d.revisions.length > 1 && (
            <div className="mt-3 text-xs text-muted">
              <FileText className="mr-1 inline h-3 w-3" />
              Revision history: {d.revisions.map((r) => `Rev ${r.revision} (${r.action})`).reverse().join(' → ')}
            </div>
          )}
        </Card>
      )}
    </div>
  );
}

function QuoteForm({ branches, products, customers, submitting, error, onSubmit }: {
  branches: Branch[];
  products: ProductOption[];
  customers: Array<{ id: string; name: string; priceKind: string }>;
  submitting: boolean;
  error: string | null;
  onSubmit: (body: Record<string, unknown>) => void;
}): React.JSX.Element {
  const [branchId, setBranchId] = useState(branches[0]?.id ?? '');
  const [customerId, setCustomerId] = useState('');
  const [priceKind, setPriceKind] = useState('retail');
  const [validDays, setValidDays] = useState('14');
  const [lines, setLines] = useState([{ productId: '', qty: '1', discountPct: '0', isAlternative: false }]);

  const setLine = (i: number, patch: Partial<(typeof lines)[number]>) =>
    setLines((prev) => prev.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        const validLines = lines.filter((l) => l.productId && Number(l.qty) > 0);
        if (validLines.length === 0) return;
        onSubmit({
          branchId: branchId || branches[0]?.id,
          customerId: customerId || null,
          priceKind,
          validDays: Number(validDays) || 14,
          items: validLines.map((l) => ({
            productId: l.productId,
            qty: l.qty,
            discountPct: Number(l.discountPct) || 0,
            isAlternative: Boolean(l.isAlternative),
          })),
        });
      }}
    >
      <h3 className="font-semibold">New quotation</h3>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div>
          <Label htmlFor="q-branch">Branch</Label>
          <select id="q-branch" value={branchId || branches[0]?.id || ''} onChange={(e) => setBranchId(e.target.value)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm">
            {branches.map((b) => <option key={b.id} value={b.id}>{b.code}</option>)}
          </select>
        </div>
        <div>
          <Label htmlFor="q-cust">Customer (optional)</Label>
          <select
            id="q-cust"
            value={customerId}
            onChange={(e) => {
              setCustomerId(e.target.value);
              const c = customers.find((x) => x.id === e.target.value);
              if (c) setPriceKind(c.priceKind);
            }}
            className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm"
          >
            <option value="">Walk-in quote</option>
            {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <div>
          <Label htmlFor="q-tier">Price tier</Label>
          <select id="q-tier" value={priceKind} onChange={(e) => setPriceKind(e.target.value)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm">
            <option value="retail">Retail</option>
            <option value="wholesale">Wholesale</option>
            <option value="contractor">Contractor</option>
          </select>
        </div>
        <div>
          <Label htmlFor="q-valid">Valid for (days)</Label>
          <Input id="q-valid" type="number" min={1} max={90} value={validDays} onChange={(e) => setValidDays(e.target.value)} />
        </div>
      </div>

      <div className="space-y-2">
        {lines.map((line, i) => (
          <div key={i} className="grid grid-cols-12 items-center gap-2">
            <select
              required
              value={line.productId}
              onChange={(e) => setLine(i, { productId: e.target.value })}
              className="col-span-6 h-9 rounded-md border border-border bg-card px-2 text-sm"
            >
              <option value="">Select product…</option>
              {products.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.sku})</option>)}
            </select>
            <Input
              className="col-span-2 text-center"
              placeholder="Qty"
              value={line.qty}
              onChange={(e) => setLine(i, { qty: e.target.value.replace(/[^\d.]/g, '') })}
            />
            <Input
              className="col-span-2 text-center"
              placeholder="Disc %"
              value={line.discountPct}
              onChange={(e) => setLine(i, { discountPct: e.target.value.replace(/[^\d.]/g, '') })}
            />
            <label className="col-span-1 flex items-center gap-1 text-[11px] text-muted" title="Mark as an alternative option">
              <input
                type="checkbox"
                checked={line.isAlternative}
                onChange={(e) => setLine(i, { isAlternative: e.target.checked })}
              />
              Alt
            </label>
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
        <Button type="button" variant="outline" size="sm" onClick={() => setLines((p) => [...p, { productId: '', qty: '1', discountPct: '0', isAlternative: false }])}>
          <Plus className="h-3.5 w-3.5" /> Add line
        </Button>
      </div>

      {error && <p className="text-xs text-red-500">{error}</p>}
      <div className="flex justify-end">
        <Button type="submit" disabled={submitting}>
          {submitting ? 'Saving…' : 'Create quotation'}
        </Button>
      </div>
    </form>
  );
}

function QuoteReviseForm({ quote, products, submitting, onRevise }: {
  quote: QuoteDetail;
  products: ProductOption[];
  submitting: boolean;
  onRevise: (body: Record<string, unknown>) => void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState(
    quote.items.map((i) => ({ productId: i.productId, qty: String(i.qty), discountPct: String(i.discountPct), isAlternative: i.isAlternative })),
  );

  if (!open) {
    return (
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <RotateCcw className="h-3.5 w-3.5" /> Revise
      </Button>
    );
  }

  return (
    <form
      className="flex w-full max-w-3xl flex-col gap-2 rounded-md border border-primary/40 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        // Only items are required on revise — the backend preserves the
        // original customer, price tier, delivery charge and expiry window.
        onRevise({
          items: lines
            .filter((l) => l.productId && Number(l.qty) > 0)
            .map((l) => ({
              productId: l.productId,
              qty: l.qty,
              discountPct: Number(l.discountPct) || 0,
              isAlternative: Boolean(l.isAlternative),
            })),
        });
        setOpen(false);
      }}
    >
      <div className="flex items-center justify-between text-sm font-semibold">
        <span>Revise {quote.quoteNo} → Rev {quote.revision + 1}</span>
        <Button variant="ghost" size="icon" onClick={() => setOpen(false)}><X className="h-4 w-4" /></Button>
      </div>
      <p className="text-[11px] text-muted">
        Customer, price tier, delivery charge &amp; validity are preserved — editing lines only.
      </p>
      {lines.map((line, i) => (
        <div key={i} className="grid grid-cols-12 items-center gap-2">
          <select
            value={line.productId}
            onChange={(e) => setLines((prev) => prev.map((l, j) => (j === i ? { ...l, productId: e.target.value } : l)))}
            className="col-span-6 h-9 rounded-md border border-border bg-card px-2 text-sm"
          >
            {products.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.sku})</option>)}
          </select>
          <Input
            className="col-span-2 text-center"
            value={line.qty}
            onChange={(e) => setLines((prev) => prev.map((l, j) => (j === i ? { ...l, qty: e.target.value.replace(/[^\d.]/g, '') } : l)))}
          />
          <Input
            className="col-span-2 text-center"
            value={line.discountPct}
            onChange={(e) => setLines((prev) => prev.map((l, j) => (j === i ? { ...l, discountPct: e.target.value.replace(/[^\d.]/g, '') } : l)))}
          />
          <label className="col-span-1 flex items-center gap-1 text-[11px] text-muted">
            <input
              type="checkbox"
              checked={line.isAlternative}
              onChange={(e) => setLines((prev) => prev.map((l, j) => (j === i ? { ...l, isAlternative: e.target.checked } : l)))}
            />
            Alt
          </label>
          <button
            type="button"
            className="col-span-1 rounded p-1 text-muted hover:text-red-500"
            onClick={() => setLines((prev) => prev.filter((_, j) => j !== i))}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      ))}
      <Button type="button" size="sm" variant="outline" onClick={() => setLines((p) => [...p, { productId: products[0]?.id ?? '', qty: '1', discountPct: '0', isAlternative: false }])}>
        <Plus className="h-3.5 w-3.5" /> Add line
      </Button>
      <div className="flex justify-end">
        <Button type="submit" size="sm" disabled={submitting}>
          {submitting ? 'Saving…' : 'Save revision'}
        </Button>
      </div>
    </form>
  );
}
