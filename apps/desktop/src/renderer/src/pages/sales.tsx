import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Printer, RotateCcw, X } from 'lucide-react';
import { api } from '@/api/client';
import { useAuthStore } from '@/stores/auth-store';
import { formatBusinessDateTime, formatMoney } from '@hinton/shared-utils';
import { Badge, Button, Card, Input, Skeleton } from '@/components/ui';
import { printInvoice } from '@/utils/print-receipt';

interface InvoiceRow {
  id: string;
  invoiceNo: string;
  customerName: string | null;
  cashierName: string | null;
  status: string;
  priceKind: string;
  subtotal: string;
  itemDiscountTotal: string;
  invoiceDiscount: string;
  taxTotal: string;
  total: string;
  paidAmount: string;
  dueAmount: string;
  isCredit?: boolean;
  dueDate?: string;
  createdAt: string;
}

interface InvoiceDetail extends InvoiceRow {
  items: Array<{
    id: string;
    productId: string;
    sku: string;
    unit: string;
    productName: string;
    qty: string;
    returnedQty: string;
    unitPrice: string;
    discountPct: string;
    lineTotal: string;
  }>;
  payments: Array<{ id: string; method: string; amount: string; direction: string }>;
  returns: Array<{ id: string; returnNo: string; refundAmount: string }>;
  voidReason: string | null;
}

/** Sales history with multi-item returns, void dialog, and 80mm / A4 reprinting. */
export function SalesPage({ customer, onBack }: {
  customer?: { id: string; code: string; name: string };
  onBack?: () => void;
}): React.JSX.Element {
  const [billType, setBillType] = useState('all');
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [modal, setModal] = useState<'none' | 'void' | 'return'>('none');
  const [voidReason, setVoidReason] = useState('');
  const [returnReason, setReturnReason] = useState('');
  const [returnMethod, setReturnMethod] = useState<'cash' | 'card' | 'bank_transfer' | 'credit_note'>('cash');
  const [restock, setRestock] = useState(true);
  const [returnQtys, setReturnQtys] = useState<Record<string, string>>({});

  const { me, hasPermission } = useAuthStore();
  const canVoid = hasPermission('sales.void');
  const canReturn = hasPermission('sales.return');
  const queryClient = useQueryClient();

  const params = new URLSearchParams({ search: query, page: String(page), pageSize: '25', billType });
  if (customer) params.set('customerId', customer.id);
  const { data, isLoading, error } = useQuery({
    queryKey: ['sales', params.toString()],
    queryFn: () => api<InvoiceRow[]>(`/sales?${params}`),
  });

  const { data: detail, error: detailError } = useQuery({
    queryKey: ['sale', selectedId],
    queryFn: () => api<InvoiceDetail>(`/sales/${selectedId}`),
    enabled: Boolean(selectedId),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['sales'] });
    if (selectedId) void queryClient.invalidateQueries({ queryKey: ['sale', selectedId] });
    void queryClient.invalidateQueries({ queryKey: ['customers'] });
    void queryClient.invalidateQueries({ queryKey: ['inventory'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
  };

  const voidMut = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      api(`/sales/${id}/void`, { method: 'POST', body: { reason } }),
    onSuccess: () => {
      setModal('none');
      setVoidReason('');
      invalidate();
    },
  });

  const returnMut = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api(`/sales/${id}/returns`, { method: 'POST', body }),
    onSuccess: () => {
      setModal('none');
      setReturnReason('');
      setReturnQtys({});
      invalidate();
    },
  });

  const invoices = data?.data ?? [];
  const d = detail?.data;

  const pagination = data?.meta?.pagination;
  const submitSearch = () => { setPage(1); setQuery(search.trim()); };

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      {selectedId ? (
        <div>
          <Button variant="outline" size="sm" onClick={() => { setSelectedId(null); setModal('none'); }}>
            ← Back to bills
          </Button>
          {detailError && <p role="alert" className="mt-3 text-red-600">{detailError.message}</p>}
          {!d && !detailError && <Skeleton className="mt-4 h-32 w-full" />}
        </div>
      ) : (
        <>
          {onBack && <div><Button variant="outline" size="sm" onClick={onBack}>← Back to customers</Button></div>}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="text-xl font-semibold">{customer ? customer.name : 'Sales'}</h1>
              <p className="text-sm text-muted">
                {customer && `${customer.code} · `}{pagination ? `${pagination.total} ${pagination.total === 1 ? 'invoice' : 'invoices'}` : 'Bill history'}
              </p>
            </div>
            <div className="flex gap-2">
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && submitSearch()}
                placeholder={customer ? 'Invoice number…' : 'Invoice number or customer…'}
                className="w-64"
                aria-label="Search sales"
              />
              <Button variant="outline" onClick={submitSearch}>Search</Button>
            </div>
          </div>
          <div className="flex gap-2" role="group" aria-label="Bill filter">
            {Object.entries({ all: 'All bills', credit: 'Credit bills', unpaid: 'Unpaid bills' }).map(([key, label]) => (
              <Button key={key} size="sm" variant={billType === key ? 'default' : 'outline'}
                aria-pressed={billType === key} onClick={() => { setBillType(key); setPage(1); }}>
                {label}
              </Button>
            ))}
          </div>
          {error && <p role="alert" className="text-red-600">{error.message}</p>}
          <Card>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted">
                    <th className="px-4 py-2 font-medium">Invoice</th>
                    <th className="px-4 py-2 font-medium">Customer</th>
                    <th className="px-4 py-2 font-medium">Cashier</th>
                    <th className="px-4 py-2 font-medium">When</th>
                    <th className="px-4 py-2 text-right font-medium">Total</th>
                    <th className="px-4 py-2 text-right font-medium">Due</th>
                    <th className="px-4 py-2 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {isLoading && (
                    <tr><td colSpan={7} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td></tr>
                  )}
                  {invoices.map((inv) => (
                    <tr
                      key={inv.id}
                      className={`cursor-pointer border-b border-border/60 hover:bg-background/50 ${selectedId === inv.id ? 'bg-primary/5' : ''}`}
                      onClick={() => { setSelectedId(inv.id); setModal('none'); }}
                    >
                      <td className="px-4 py-2 font-mono text-xs font-medium">
                        <button className="text-primary hover:underline">{inv.invoiceNo}</button>
                        {inv.isCredit && <span className="ml-2 text-xs text-muted">Credit</span>}
                      </td>
                      <td className="px-4 py-2">{inv.customerName ?? 'Walk-in'}</td>
                      <td className="px-4 py-2 text-muted">{inv.cashierName ?? '—'}</td>
                      <td className="px-4 py-2 text-muted">{formatBusinessDateTime(inv.createdAt)}</td>
                      <td className="px-4 py-2 text-right font-medium">{formatMoney(inv.total)}</td>
                      <td className="px-4 py-2 text-right">
                        {inv.status !== 'voided' && Number(inv.dueAmount) > 0 ? (
                          <span className="text-amber-600">{formatMoney(inv.dueAmount)}</span>
                        ) : (
                          <span className="text-muted">—</span>
                        )}
                      </td>
                      <td className="px-4 py-2">
                        <Badge className={inv.status === 'voided' ? 'border-red-300 text-red-600' : 'border-emerald-300 text-emerald-600'}>
                          {inv.status}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                  {!error && !isLoading && invoices.length === 0 && (
                    <tr><td colSpan={7} className="px-4 py-8 text-center text-muted">No bills match this selection.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </Card>

          {(page > 1 || (pagination?.totalPages ?? 1) > 1) && (
            <div className="flex items-center justify-end gap-3 text-sm">
              <Button size="sm" variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
              <span>Page {page}{pagination && ` of ${Math.max(page, pagination.totalPages)}`}</span>
              <Button size="sm" variant="outline" disabled={!pagination || page >= pagination.totalPages}
                onClick={() => setPage(page + 1)}>Next</Button>
            </div>
          )}
        </>
      )}

      {selectedId && d && (
        <Card className="p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="font-semibold">{d.invoiceNo}</h2>
              <p className="text-sm text-muted">
                {d.customerName ?? 'Walk-in'} · {formatBusinessDateTime(d.createdAt)}
              </p>
              {d.voidReason && <p className="mt-1 text-xs text-red-500">Voided: {d.voidReason}</p>}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => printInvoice(d, me?.organization, 'thermal80')}>
                <Printer className="h-3.5 w-3.5" /> 80mm
              </Button>
              <Button variant="outline" size="sm" onClick={() => printInvoice(d, me?.organization, 'a4')}>
                <Printer className="h-3.5 w-3.5" /> A4 Invoice
              </Button>
              {canReturn && d.status === 'completed' && (
                <Button variant="outline" size="sm" onClick={() => { setReturnQtys({}); setModal('return'); }}>
                  <RotateCcw className="h-3.5 w-3.5" /> Return items
                </Button>
              )}
              {canVoid && d.status === 'completed' && (
                <Button variant="destructive" size="sm" onClick={() => setModal('void')}>
                  Void invoice
                </Button>
              )}
            </div>
          </div>

          <div className="mt-4 flex flex-wrap gap-x-6 gap-y-2 border-y border-border py-3 text-sm">
            <strong>Total {formatMoney(d.total)}</strong>
            {d.status !== 'voided' && <>
              <span>Paid {formatMoney(d.paidAmount)}</span>
              <strong>Balance due {formatMoney(d.dueAmount)}</strong>
              {Number(d.dueAmount) > 0 && d.dueDate && <span>Due by {d.dueDate.slice(0, 10)}</span>}
            </>}
          </div>

          {modal === 'void' && (
            <form
              className="mt-4 flex flex-col gap-3 rounded-md border border-red-500/40 bg-red-500/5 p-3"
              onSubmit={(e) => {
                e.preventDefault();
                voidMut.mutate({ id: d.id, reason: voidReason });
              }}
            >
              <div className="flex items-center justify-between text-sm font-semibold text-red-600">
                <span>Void invoice {d.invoiceNo} (restores stock &amp; reverses GL)</span>
                <Button variant="ghost" size="icon" onClick={() => setModal('none')}><X className="h-4 w-4" /></Button>
              </div>
              <Input
                required
                minLength={3}
                value={voidReason}
                onChange={(e) => setVoidReason(e.target.value)}
                placeholder="Reason for voiding (required)…"
              />
              {voidMut.error && <p className="text-xs text-red-500">{(voidMut.error as Error).message}</p>}
              <div className="flex justify-end gap-2">
                <Button variant="outline" size="sm" onClick={() => setModal('none')}>Cancel</Button>
                <Button variant="destructive" size="sm" type="submit" disabled={voidMut.isPending}>Confirm void</Button>
              </div>
            </form>
          )}

          {modal === 'return' && (
            <form
              className="mt-4 flex flex-col gap-3 rounded-md border border-primary/40 bg-background/60 p-3"
              onSubmit={(e) => {
                e.preventDefault();
                const items = Object.entries(returnQtys)
                  .filter(([, q]) => Number(q) > 0)
                  .map(([productId, qty]) => ({ productId, qty }));
                if (items.length === 0) return;
                returnMut.mutate({
                  id: d.id,
                  body: { items, reason: returnReason, restock, refundMethod: returnMethod },
                });
              }}
            >
              <div className="flex items-center justify-between text-sm font-semibold">
                <span>Return items from {d.invoiceNo}</span>
                <Button variant="ghost" size="icon" onClick={() => setModal('none')}><X className="h-4 w-4" /></Button>
              </div>
              <div className="space-y-1.5 text-sm">
                {d.items.map((item) => {
                  const returnable = Number(item.qty) - Number(item.returnedQty ?? 0);
                  return (
                    <div key={item.id} className="flex items-center justify-between gap-2">
                      <span className="truncate">
                        {item.productName} <span className="text-xs text-muted">(returnable: {returnable})</span>
                      </span>
                      <Input
                        className="h-8 w-24 text-right"
                        placeholder="0"
                        disabled={returnable <= 0}
                        value={returnQtys[item.productId] ?? ''}
                        onChange={(e) =>
                          setReturnQtys((prev) => ({
                            ...prev,
                            [item.productId]: e.target.value.replace(/[^\d.]/g, ''),
                          }))
                        }
                      />
                    </div>
                  );
                })}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <Input
                  className="sm:col-span-2"
                  required
                  minLength={3}
                  value={returnReason}
                  onChange={(e) => setReturnReason(e.target.value)}
                  placeholder="Return reason (required)…"
                />
                <select
                  value={returnMethod}
                  onChange={(e) => setReturnMethod(e.target.value as typeof returnMethod)}
                  className="h-9 rounded-md border border-border bg-card px-2 text-sm"
                >
                  <option value="cash">Cash refund</option>
                  <option value="bank_transfer">Bank transfer</option>
                  <option value="card">Card refund</option>
                  <option value="credit_note">Credit note (reduce AR)</option>
                </select>
              </div>
              <label className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={restock} onChange={(e) => setRestock(e.target.checked)} />
                Restock returned items back into warehouse inventory
              </label>
              {returnMut.error && <p className="text-xs text-red-500">{(returnMut.error as Error).message}</p>}
              <div className="flex justify-end gap-2">
                <Button variant="outline" size="sm" onClick={() => setModal('none')}>Cancel</Button>
                <Button size="sm" type="submit" disabled={returnMut.isPending}>Process return</Button>
              </div>
            </form>
          )}

          <div className="mt-3 grid grid-cols-1 gap-4 text-sm sm:grid-cols-2">
            <div>
              <h3 className="mb-1 text-xs font-medium text-muted">Items</h3>
              {d.items.map((item) => (
                <div key={item.id} className="flex justify-between border-b border-border/40 py-1">
                  <span>
                    {item.productName} · {item.qty} {item.unit} × {formatMoney(item.unitPrice)}
                    {Number(item.discountPct) > 0 && <span className="text-muted"> (−{item.discountPct}%)</span>}
                  </span>
                  <span>{formatMoney(item.lineTotal)}</span>
                </div>
              ))}
            </div>
            <div>
              <h3 className="mb-1 text-xs font-medium text-muted">Payments</h3>
              {d.payments.map((p) => (
                <div key={p.id} className="flex justify-between border-b border-border/40 py-1">
                  <span className="capitalize">
                    {p.direction === 'out' ? 'Refund · ' : ''}
                    {p.method.replace('_', ' ')}
                  </span>
                  <span>{formatMoney(p.amount)}</span>
                </div>
              ))}
              {d.returns.length > 0 && (
                <>
                  <h3 className="mb-1 mt-2 text-xs font-medium text-muted">Returns</h3>
                  {d.returns.map((r) => (
                    <div key={r.id} className="flex justify-between border-b border-border/40 py-1">
                      <span>{r.returnNo}</span>
                      <span>−{formatMoney(r.refundAmount)}</span>
                    </div>
                  ))}
                </>
              )}
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}
