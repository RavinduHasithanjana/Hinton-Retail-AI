import { SalesPage } from './sales';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CreditCard, Pencil, Plus, X } from 'lucide-react';
import { api } from '@/api/client';
import type { Branch } from '@hinton/shared-types';
import { useAuthStore } from '@/stores/auth-store';
import { formatMoney } from '@hinton/shared-utils';
import { Badge, Button, Card, Input, Label, Skeleton } from '@/components/ui';

interface CustomerRow {
  id: string;
  code: string;
  customerType: string;
  name: string;
  phone: string | null;
  priceKind: string;
  creditLimit?: string;
  creditDays?: number;
  outstanding?: string;
  openInvoices?: number;
}

interface OpenInvoiceRow {
  id: string;
  invoiceNo: string;
  dueDate: string;
  total: string;
  paidAmount: string;
  dueAmount: string;
  isOverdue: boolean;
}

const CONTRACTOR_TYPES = new Set(['contractor', 'plumber', 'electrician', 'painter', 'company']);

/** Customers & Contractor accounts with credit collection (Phase 3.2). */
export function CustomersPage({ contractorsOnly = false }: { contractorsOnly?: boolean }): React.JSX.Element {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [showNew, setShowNew] = useState(false);
  const [editing, setEditing] = useState<CustomerRow | null>(null);
  const [collectingFor, setCollectingFor] = useState<CustomerRow | null>(null);
  const { hasPermission } = useAuthStore();
  const [billingCustomer, setBillingCustomer] = useState<CustomerRow | null>(null);
  const canViewBills = hasPermission('sales.read');
  const canSeeCredit = hasPermission('customers.credit.view');
  const canManage = hasPermission('customers.manage');
  const canCollect = hasPermission('payments.manage');
  const queryClient = useQueryClient();

  const { data, isLoading } = useQuery({
    queryKey: ['customers', query],
    queryFn: () => api<CustomerRow[]>(`/customers?search=${encodeURIComponent(query)}&pageSize=200`),
  });

  const branchesQ = useQuery({
    queryKey: ['branches'],
    queryFn: () => api<Branch[]>('/branches'),
    enabled: Boolean(collectingFor),
  });

  const saveMut = useMutation({
    mutationFn: ({ id, body }: { id?: string; body: Record<string, unknown> }) =>
      id ? api(`/customers/${id}`, { method: 'PATCH', body }) : api('/customers', { method: 'POST', body }),
    onSuccess: () => {
      setShowNew(false);
      setEditing(null);
      void queryClient.invalidateQueries({ queryKey: ['customers'] });
      void queryClient.invalidateQueries({ queryKey: ['pos-customers'] });
    },
  });

  const collectMut = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/customer-payments', { method: 'POST', body }),
    onSuccess: () => {
      setCollectingFor(null);
      void queryClient.invalidateQueries({ queryKey: ['sales'] });
      void queryClient.invalidateQueries({ queryKey: ['sale'] });
      void queryClient.invalidateQueries({ queryKey: ['customers'] });
      void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      void queryClient.invalidateQueries({ queryKey: ['cheques'] });
    },
  });

  if (billingCustomer && canViewBills) {
    return <SalesPage customer={billingCustomer} onBack={() => setBillingCustomer(null)} />;
  }

  const allCustomers = data?.data ?? [];
  const customers = contractorsOnly
    ? allCustomers.filter((c) => CONTRACTOR_TYPES.has(c.customerType))
    : allCustomers;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">
            {contractorsOnly ? 'Contractors & Trade Accounts' : 'Customers'}
          </h1>
          <p className="text-sm text-muted">
            {customers.length} {contractorsOnly ? 'trade accounts' : 'customers'}
            {canSeeCredit ? ' · credit limits & collections live' : ''}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && setQuery(search)}
            placeholder="Search name, phone or code…"
            className="w-64"
            aria-label="Search customers"
          />
          <Button variant="outline" onClick={() => setQuery(search)}>
            Search
          </Button>
          {canManage && (
            <Button onClick={() => setShowNew((v) => !v)}>
              {showNew ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
              {showNew ? 'Cancel' : contractorsOnly ? 'New contractor' : 'New customer'}
            </Button>
          )}
        </div>
      </div>

      {(showNew || editing) && (
        <Card className="p-4">
          <CustomerForm
            key={editing?.id ?? 'new'}
            initial={editing}
            defaultType={contractorsOnly ? 'contractor' : 'retail'}
            defaultPriceKind={contractorsOnly ? 'contractor' : 'retail'}
            submitting={saveMut.isPending}
            error={saveMut.error ? (saveMut.error as Error).message : null}
            onCancel={() => { setShowNew(false); setEditing(null); }}
            onSubmit={(body) => saveMut.mutate({ id: editing?.id, body })}
          />
        </Card>
      )}

      {collectingFor && (
        <Card className="border-primary/40 p-4">
          <CollectPaymentPanel
            customer={collectingFor}
            branches={branchesQ.data?.data ?? []}
            submitting={collectMut.isPending}
            error={collectMut.error ? (collectMut.error as Error).message : null}
            onClose={() => setCollectingFor(null)}
            onSubmit={(body) => collectMut.mutate(body)}
          />
        </Card>
      )}

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">Code</th>
                <th className="px-4 py-2 font-medium">Name</th>
                <th className="px-4 py-2 font-medium">Type</th>
                <th className="px-4 py-2 font-medium">Phone</th>
                <th className="px-4 py-2 font-medium">Price tier</th>
                {canSeeCredit && <th className="px-4 py-2 text-right font-medium">Outstanding</th>}
                {canSeeCredit && <th className="px-4 py-2 text-right font-medium">Credit limit</th>}
                {(canViewBills || canManage || (canSeeCredit && canCollect)) && <th className="px-4 py-2 text-right font-medium">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {isLoading && (
                <tr>
                  <td colSpan={8} className="px-4 py-6">
                    <Skeleton className="h-5 w-full" />
                  </td>
                </tr>
              )}
              {customers.map((c) => {
                const outstanding = Number(c.outstanding ?? 0);
                const overLimit =
                  canSeeCredit &&
                  c.creditLimit !== undefined &&
                  Number(c.creditLimit) > 0 &&
                  outstanding >= Number(c.creditLimit) * 0.8;
                return (
                  <tr key={c.id} className="border-b border-border/60 hover:bg-background/50">
                    <td className="px-4 py-2 font-mono text-xs">{c.code}</td>
                    <td className="px-4 py-2 font-medium">{c.name}</td>
                    <td className="px-4 py-2">
                      <Badge>{c.customerType.replace('_', ' ')}</Badge>
                    </td>
                    <td className="px-4 py-2 text-muted">{c.phone ?? '—'}</td>
                    <td className="px-4 py-2 capitalize">{c.priceKind}</td>
                    {canSeeCredit && (
                      <td className="px-4 py-2 text-right font-medium">
                        <span className={overLimit ? 'text-amber-600' : ''}>
                          {formatMoney(c.outstanding ?? '0')}
                        </span>
                        {Number(c.openInvoices ?? 0) > 0 && (
                          <span className="ml-1 text-xs text-muted">({c.openInvoices} open)</span>
                        )}
                      </td>
                    )}
                    {canSeeCredit && (
                      <td className="px-4 py-2 text-right text-muted">
                        {formatMoney(c.creditLimit ?? '0')}
                        {Number(c.creditDays ?? 0) > 0 && (
                          <span className="ml-1 text-xs">({c.creditDays}d)</span>
                        )}
                      </td>
                    )}
                    {(canViewBills || canManage || (canSeeCredit && canCollect)) && (
                      <td className="px-4 py-2 text-right">
                        <div className="flex justify-end gap-1">
                          {canViewBills && (
                            <Button size="sm" variant="outline" onClick={() => setBillingCustomer(c)}
                              aria-label={`Bills for ${c.name}`}>Bills</Button>
                          )}
                          {canSeeCredit && canCollect && outstanding > 0 && c.customerType !== 'walk_in' && (
                            <Button size="sm" variant="outline" onClick={() => setCollectingFor(c)}>
                              <CreditCard className="h-3.5 w-3.5" /> Collect
                            </Button>
                          )}
                          {canManage && c.customerType !== 'walk_in' && (
                            <Button size="sm" variant="ghost" onClick={() => { setShowNew(false); setEditing(c); }} aria-label={`Edit ${c.name}`}>
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                          )}
                        </div>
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

function CustomerForm({ initial, defaultType, defaultPriceKind, submitting, error, onCancel, onSubmit }: {
  initial: CustomerRow | null;
  defaultType: string;
  defaultPriceKind: string;
  submitting: boolean;
  error: string | null;
  onCancel: () => void;
  onSubmit: (body: Record<string, unknown>) => void;
}): React.JSX.Element {
  const [form, setForm] = useState({
    name: initial?.name ?? '',
    customerType: initial?.customerType ?? defaultType,
    phone: initial?.phone ?? '',
    email: '',
    address: '',
    priceKind: initial?.priceKind ?? defaultPriceKind,
    creditLimit: initial?.creditLimit ?? '0.00',
    creditDays: String(initial?.creditDays ?? 30),
  });
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  return (
    <form
      className="grid grid-cols-1 gap-3 sm:grid-cols-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({
          name: form.name,
          customerType: form.customerType,
          phone: form.phone || undefined,
          email: form.email || undefined,
          address: form.address || undefined,
          priceKind: form.priceKind,
          creditLimit: form.creditLimit || '0.00',
          creditDays: Number(form.creditDays) || 0,
        });
      }}
    >
      <div className="col-span-full flex items-center justify-between">
        <h3 className="font-semibold">{initial ? `Edit ${initial.code}` : 'New customer'}</h3>
        <Button variant="ghost" size="icon" onClick={onCancel}><X className="h-4 w-4" /></Button>
      </div>
      <div className="sm:col-span-2">
        <Label htmlFor="cust-name">Full name / company</Label>
        <Input id="cust-name" required minLength={3} value={form.name} onChange={(e) => set('name', e.target.value)} />
      </div>
      <div>
        <Label htmlFor="cust-type">Type</Label>
        <select id="cust-type" value={form.customerType} onChange={(e) => set('customerType', e.target.value)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-3 text-sm">
          <option value="retail">Retail</option>
          <option value="contractor">Contractor</option>
          <option value="plumber">Plumber</option>
          <option value="electrician">Electrician</option>
          <option value="painter">Painter</option>
          <option value="company">Company</option>
        </select>
      </div>
      <div>
        <Label htmlFor="cust-phone">Phone</Label>
        <Input id="cust-phone" value={form.phone} onChange={(e) => set('phone', e.target.value)} />
      </div>
      <div>
        <Label htmlFor="cust-price">Price tier</Label>
        <select id="cust-price" value={form.priceKind} onChange={(e) => set('priceKind', e.target.value)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-3 text-sm">
          <option value="retail">Retail</option>
          <option value="wholesale">Wholesale</option>
          <option value="contractor">Contractor</option>
        </select>
      </div>
      <div>
        <Label htmlFor="cust-limit">Credit limit (LKR)</Label>
        <Input id="cust-limit" value={form.creditLimit} onChange={(e) => set('creditLimit', e.target.value.replace(/[^\d.]/g, ''))} />
      </div>
      <div>
        <Label htmlFor="cust-days">Credit period (days)</Label>
        <Input id="cust-days" type="number" min={0} max={180} value={form.creditDays} onChange={(e) => set('creditDays', e.target.value)} />
      </div>
      <div className="sm:col-span-2">
        <Label htmlFor="cust-addr">Address</Label>
        <Input id="cust-addr" value={form.address} onChange={(e) => set('address', e.target.value)} />
      </div>
      {error && <p className="col-span-full text-xs text-red-500">{error}</p>}
      <div className="col-span-full flex justify-end">
        <Button type="submit" disabled={submitting}>{submitting ? 'Saving…' : 'Save customer'}</Button>
      </div>
    </form>
  );
}

function CollectPaymentPanel({ customer, branches, submitting, error, onClose, onSubmit }: {
  customer: CustomerRow;
  branches: Branch[];
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (body: Record<string, unknown>) => void;
}): React.JSX.Element {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date());
  const openQ = useQuery({
    queryKey: ['customer-payments', 'open', customer.id],
    queryFn: () => api<OpenInvoiceRow[]>(`/customer-payments/open-invoices/${customer.id}`),
  });

  const [method, setMethod] = useState<'cash' | 'card' | 'bank_transfer' | 'cheque'>('cash');
  const [amount, setAmount] = useState(customer.outstanding ?? '');
  const [branchId, setBranchId] = useState('');
  const [reference, setReference] = useState('');
  const [chequeBankName, setChequeBankName] = useState('');
  const [chequeNo, setChequeNo] = useState('');
  const [dueDate, setDueDate] = useState(today);

  const openInvoices = openQ.data?.data ?? [];

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({
          customerId: customer.id,
          branchId: branchId || branches[0]?.id,
          method,
          amount,
          reference: reference || undefined,
          ...(method === 'cheque' && chequeNo && chequeBankName
            ? { cheque: { chequeBankName, chequeNo, dueDate } }
            : {}),
        });
      }}
    >
      <div className="flex items-center justify-between">
        <div>
          <div className="text-sm font-semibold">Collect credit payment — {customer.name}</div>
          <div className="text-xs text-muted">
            Outstanding: {formatMoney(customer.outstanding ?? '0')} · auto-allocates oldest due invoices first (FIFO)
          </div>
        </div>
        <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close"><X className="h-4 w-4" /></Button>
      </div>

      {openInvoices.length > 0 && (
        <div className="rounded-md border border-border bg-background/50 p-2 text-xs">
          <div className="mb-1 font-medium text-muted">Open credit invoices</div>
          {openInvoices.map((inv) => (
            <div key={inv.id} className="flex justify-between py-0.5">
              <span className="font-mono">{inv.invoiceNo} · due {inv.dueDate.slice(0, 10)} {inv.isOverdue ? '(OVERDUE)' : ''}</span>
              <span className="font-medium">{formatMoney(inv.dueAmount)}</span>
            </div>
          ))}
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
        <div>
          <Label htmlFor="cp-branch">Branch</Label>
          <select id="cp-branch" value={branchId || branches[0]?.id || ''} onChange={(e) => setBranchId(e.target.value)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-3 text-sm">
            {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </div>
        <div>
          <Label htmlFor="cp-method">Method</Label>
          <select id="cp-method" value={method} onChange={(e) => setMethod(e.target.value as typeof method)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-3 text-sm">
            <option value="cash">Cash</option>
            <option value="bank_transfer">Bank transfer</option>
            <option value="card">Card</option>
            <option value="cheque">Cheque (PDC)</option>
          </select>
        </div>
        <div>
          <Label htmlFor="cp-amt">Amount (LKR)</Label>
          <Input id="cp-amt" required value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))} />
        </div>
        <div>
          <Label htmlFor="cp-ref">Reference</Label>
          <Input id="cp-ref" value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Receipt / transfer ref" />
        </div>
      </div>

      {method === 'cheque' && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <Label htmlFor="cp-chq-no">Cheque number</Label>
            <Input id="cp-chq-no" required value={chequeNo} onChange={(e) => setChequeNo(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="cp-chq-bank">Cheque bank</Label>
            <Input id="cp-chq-bank" required value={chequeBankName} onChange={(e) => setChequeBankName(e.target.value)} placeholder="e.g. Commercial Bank" />
          </div>
          <div>
            <Label htmlFor="cp-chq-due">Cheque due date</Label>
            <Input id="cp-chq-due" type="date" required value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
          </div>
        </div>
      )}

      {error && <p className="text-xs text-red-500">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button type="submit" disabled={submitting}>{submitting ? 'Recording…' : 'Record payment'}</Button>
      </div>
    </form>
  );
}
