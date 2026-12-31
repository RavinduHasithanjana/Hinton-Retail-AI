import { loadActiveProducts } from '@/api/product-catalog';
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Plus, Truck, X } from 'lucide-react';
import { api } from '@/api/client';
import { formatBusinessDateTime, formatMoney } from '@hinton/shared-utils';
import { useAuthStore } from '@/stores/auth-store';
import { Badge, Button, Card, Input, Label, Skeleton } from '@/components/ui';

/**
 * Purchasing hub — Orders | Receive goods (GRN) | Supplier bills | Payments.
 * The full purchasing chain of spec §9 with credit periods end-to-end.
 */
type Tab = 'orders' | 'grns' | 'bills' | 'payments';

interface Branch { id: string; code: string; name: string }
interface Supplier { id: string; code: string; name: string; creditDays: number }
interface Product { id: string; sku: string; name: string; unitAbbr: string }
interface PoRow { id: string; poNo: string; status: string; supplierName: string; total: string; createdAt: string }
interface GrnRow { id: string; grnNo: string; supplierName: string; poNo: string | null; itemsTotal: string; landedCostTotal: string; receivedAt: string }
interface BillRow { id: string; invoiceNo: string; supplierInvoiceNo: string | null; supplierName: string; effectiveStatus: string; invoiceDate: string; dueDate: string; creditDays: number; total: string; paidAmount: string; dueAmount: string; grnId: string | null }
interface PaymentRow { id: string; supplierName: string; method: string; amount: string; reference: string | null; paidAt: string; recordedByName: string | null }

interface LineDraft { productId: string; qty: string; unitCost: string }

export function PurchasesPage(): React.JSX.Element {
  const [tab, setTab] = useState<Tab>('orders');
  const { hasPermission } = useAuthStore();
  const canWrite = hasPermission('purchases.write');
  const canApprove = hasPermission('purchases.approve');

  // Shared reference data — cached for instant dropdowns.
  const branchesQ = useQuery({
    queryKey: ['branches'],
    queryFn: () => api<Branch[]>('/branches'),
  });
  const suppliersQ = useQuery({
    queryKey: ['suppliers', 'all'],
    queryFn: () => api<Supplier[]>('/suppliers?pageSize=500'),
    staleTime: 5 * 60 * 1000,
  });
  const productsQ = useQuery({
    queryKey: ['pos-catalog', 'all'],
    queryFn: loadActiveProducts<Product>,
    staleTime: 5 * 60 * 1000,
  });

  const branches = branchesQ.data?.data ?? [];
  const suppliers = suppliersQ.data?.data ?? [];
  const products = useMemo(
    () => productsQ.data?.data ?? [],
    [productsQ],
  );

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <div>
        <h1 className="text-xl font-semibold">Purchases</h1>
        <p className="text-sm text-muted">
          Orders → receive goods → supplier bills with credit periods → payments
        </p>
      </div>

      <div className="flex gap-1 rounded-lg border border-border bg-card p-1 text-sm">
        {(
          [
            ['orders', 'Purchase orders'],
            ['grns', 'Receive goods (GRN)'],
            ['bills', 'Supplier bills'],
            ['payments', 'Payments'],
          ] as Array<[Tab, string]>
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={`flex-1 rounded-md px-3 py-1.5 transition-colors ${
              tab === key ? 'bg-primary/10 font-medium text-primary' : 'text-muted hover:bg-background'
            }`}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'orders' && (
        <OrdersTab
          branches={branches}
          suppliers={suppliers}
          products={products}
          canWrite={canWrite}
          canApprove={canApprove}
        />
      )}
      {tab === 'grns' && (
        <GrnsTab branches={branches} suppliers={suppliers} products={products} canWrite={canWrite} />
      )}
      {tab === 'bills' && <BillsTab branches={branches} suppliers={suppliers} canWrite={canWrite} />}
      {tab === 'payments' && (
        <PaymentsTab branches={branches} suppliers={suppliers} canWrite={hasPermission('payments.manage')} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Purchase orders
// ---------------------------------------------------------------------------
function OrdersTab({ branches, suppliers, products, canWrite, canApprove }: {
  branches: Branch[];
  suppliers: Supplier[];
  products: Product[];
  canWrite: boolean;
  canApprove: boolean;
}): React.JSX.Element {
  const queryClient = useQueryClient();
  const [showForm, setShowForm] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: ['purchase-orders'],
    queryFn: () => api<PoRow[]>('/purchases/orders?pageSize=100'),
  });
  const rows = data?.data ?? [];

  const createMutation = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/purchases/orders', { method: 'POST', body }),
    onSuccess: () => {
      setShowForm(false);
      void queryClient.invalidateQueries({ queryKey: ['purchase-orders'] });
    },
  });
  const approveMutation = useMutation({
    mutationFn: (id: string) => api(`/purchases/orders/${id}/approve`, { method: 'POST' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['purchase-orders'] }),
  });
  const cancelMutation = useMutation({
    mutationFn: (id: string) => api(`/purchases/orders/${id}/cancel`, { method: 'POST' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['purchase-orders'] }),
  });

  return (
    <div className="flex flex-col gap-3">
      {canWrite && (
        <div className="flex justify-end">
          <Button onClick={() => setShowForm((v) => !v)}>
            {showForm ? <X className="h-4 w-4" aria-hidden /> : <Plus className="h-4 w-4" aria-hidden />}
            {showForm ? 'Cancel' : 'New purchase order'}
          </Button>
        </div>
      )}
      {showForm && (
        <Card className="p-4">
          <ItemDocumentForm
            title="Purchase order"
            branches={branches}
            partners={suppliers.map((s) => ({ id: s.id, label: s.name }))}
            partnerLabel="Supplier"
            products={products}
            onSubmit={(payload) => createMutation.mutate(payload)}
            submitting={createMutation.isPending}
            error={createMutation.error ? (createMutation.error as Error).message : null}
          />
        </Card>
      )}
      <Card>
        <TableShell loading={isLoading}>
          {rows.map((po) => (
            <tr key={po.id} className="border-b border-border/60 hover:bg-background/50">
              <td className="px-4 py-2 font-mono text-xs font-medium">{po.poNo}</td>
              <td className="px-4 py-2">{po.supplierName}</td>
              <td className="px-4 py-2 text-muted">{formatBusinessDateTime(po.createdAt)}</td>
              <td className="px-4 py-2 text-right font-medium">{formatMoney(po.total)}</td>
              <td className="px-4 py-2">
                <StatusBadge status={po.status} />
              </td>
              <td className="px-4 py-2 text-right">
                {po.status === 'pending_approval' && canApprove && (
                  <Button size="sm" variant="outline" onClick={() => approveMutation.mutate(po.id)}>
                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden /> Approve
                  </Button>
                )}
                {['pending_approval', 'approved'].includes(po.status) && canWrite && (
                  <Button size="sm" variant="ghost" className="ml-1 text-red-500" onClick={() => cancelMutation.mutate(po.id)}>
                    Cancel
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </TableShell>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------------------
// GRN — receive goods
// ---------------------------------------------------------------------------
function GrnsTab({ branches, suppliers, products, canWrite }: {
  branches: Branch[];
  suppliers: Supplier[];
  products: Product[];
  canWrite: boolean;
}): React.JSX.Element {
  const queryClient = useQueryClient();
  const [showForm, setShowForm] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: ['grns'],
    queryFn: () => api<GrnRow[]>('/purchases/grns?pageSize=100'),
  });
  const rows = data?.data ?? [];

  const createMutation = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/purchases/grns', { method: 'POST', body }),
    onSuccess: () => {
      setShowForm(false);
      void queryClient.invalidateQueries({ queryKey: ['grns'] });
      void queryClient.invalidateQueries({ queryKey: ['purchase-orders'] });
      void queryClient.invalidateQueries({ queryKey: ['pos-catalog'] });
      void queryClient.invalidateQueries({ queryKey: ['inventory'] });
    },
  });

  return (
    <div className="flex flex-col gap-3">
      {canWrite && (
        <div className="flex justify-end">
          <Button onClick={() => setShowForm((v) => !v)}>
            {showForm ? <X className="h-4 w-4" aria-hidden /> : <Truck className="h-4 w-4" aria-hidden />}
            {showForm ? 'Cancel' : 'Receive goods'}
          </Button>
        </div>
      )}
      {showForm && (
        <Card className="p-4">
          <ItemDocumentForm
            title="Goods received note"
            branches={branches}
            partners={suppliers.map((s) => ({ id: s.id, label: s.name }))}
            partnerLabel="Supplier"
            products={products}
            onSubmit={(payload) => createMutation.mutate(payload)}
            submitting={createMutation.isPending}
            error={createMutation.error ? (createMutation.error as Error).message : null}
            grnMode
          />
        </Card>
      )}
      <Card>
        <TableShell loading={isLoading}>
          {rows.map((g) => (
            <tr key={g.id} className="border-b border-border/60 hover:bg-background/50">
              <td className="px-4 py-2 font-mono text-xs font-medium">{g.grnNo}</td>
              <td className="px-4 py-2">{g.supplierName}</td>
              <td className="px-4 py-2 text-muted">{g.poNo ? `from ${g.poNo}` : 'Direct'}</td>
              <td className="px-4 py-2 text-right">{formatMoney(g.itemsTotal)}</td>
              <td className="px-4 py-2 text-right text-muted">
                + {formatMoney(g.landedCostTotal)} landed
              </td>
              <td className="px-4 py-2 text-muted">{formatBusinessDateTime(g.receivedAt)}</td>
            </tr>
          ))}
        </TableShell>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Supplier bills (credit periods)
// ---------------------------------------------------------------------------
function BillsTab({ branches, suppliers, canWrite }: {
  branches: Branch[];
  suppliers: Supplier[];
  canWrite: boolean;
}): React.JSX.Element {
  const queryClient = useQueryClient();
  const [showForm, setShowForm] = useState(false);
  const [filter, setFilter] = useState('');

  const { data, isLoading } = useQuery({
    queryKey: ['purchase-invoices', filter],
    queryFn: () => api<BillRow[]>(`/purchases/invoices${filter ? `?status=${filter}` : '?pageSize=100'}`),
  });
  const rows = data?.data ?? [];

  const grnsQ = useQuery({
    queryKey: ['grns', 'for-bill'],
    queryFn: () => api<Array<{ id: string; grnNo: string; supplierId: string }>>('/purchases/grns?pageSize=200'),
    enabled: showForm,
  });

  const createMutation = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/purchases/invoices', { method: 'POST', body }),
    onSuccess: () => {
      setShowForm(false);
      void queryClient.invalidateQueries({ queryKey: ['purchase-invoices'] });
      void queryClient.invalidateQueries({ queryKey: ['suppliers'] });
    },
  });

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <div className="flex gap-1">
          {(
            [
              ['', 'All'],
              ['unpaid', 'Unpaid'],
              ['partial', 'Partial'],
              ['overdue', 'Overdue'],
              ['paid', 'Paid'],
            ] as Array<[string, string]>
          ).map(([key, label]) => (
            <button
              key={key || 'all'}
              type="button"
              className={`rounded-md px-2.5 py-1 text-xs ${
                filter === key ? 'bg-primary/10 font-medium text-primary' : 'text-muted hover:bg-background'
              }`}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
        {canWrite && (
          <Button onClick={() => setShowForm((v) => !v)}>
            {showForm ? <X className="h-4 w-4" aria-hidden /> : <Plus className="h-4 w-4" aria-hidden />}
            {showForm ? 'Cancel' : 'Add supplier bill'}
          </Button>
        )}
      </div>

      {showForm && (
        <Card className="p-4">
          <BillForm
            branches={branches}
            suppliers={suppliers}
            grns={grnsQ.data?.data ?? []}
            onSubmit={(payload) => createMutation.mutate(payload)}
            submitting={createMutation.isPending}
            error={createMutation.error ? (createMutation.error as Error).message : null}
          />
        </Card>
      )}

      <Card>
        <TableShell loading={isLoading}>
          {rows.map((b) => (
            <tr key={b.id} className="border-b border-border/60 hover:bg-background/50">
              <td className="px-4 py-2 font-mono text-xs font-medium">{b.invoiceNo}</td>
              <td className="px-4 py-2">{b.supplierName}</td>
              <td className="px-4 py-2 text-muted">{b.supplierInvoiceNo ?? '—'}</td>
              <td className="px-4 py-2 text-muted">{b.invoiceDate}</td>
              <td className="px-4 py-2">
                <div>due {b.dueDate}</div>
                <div className="text-xs text-muted">{b.creditDays}-day credit</div>
              </td>
              <td className="px-4 py-2 text-right font-medium">{formatMoney(b.total)}</td>
              <td className="px-4 py-2 text-right">
                <StatusBadge status={b.effectiveStatus} />
                {Number(b.dueAmount) > 0 && (
                  <div className="mt-0.5 text-xs text-muted">due {formatMoney(b.dueAmount)}</div>
                )}
              </td>
            </tr>
          ))}
        </TableShell>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Supplier payments
// ---------------------------------------------------------------------------
function PaymentsTab({ branches, suppliers, canWrite }: {
  branches: Branch[];
  suppliers: Supplier[];
  canWrite: boolean;
}): React.JSX.Element {
  const queryClient = useQueryClient();
  const [showForm, setShowForm] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: ['supplier-payments'],
    queryFn: () => api<PaymentRow[]>('/purchases/payments?pageSize=100'),
  });
  const banksQ = useQuery({
    queryKey: ['banking', 'accounts'],
    queryFn: () => api<Array<{ id: string; bankName: string; accountNo: string; isDefault: boolean }>>('/banking/accounts'),
    enabled: showForm,
  });
  const rows = data?.data ?? [];

  const createMutation = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/purchases/payments', { method: 'POST', body }),
    onSuccess: () => {
      setShowForm(false);
      void queryClient.invalidateQueries({ queryKey: ['supplier-payments'] });
      void queryClient.invalidateQueries({ queryKey: ['purchase-invoices'] });
      void queryClient.invalidateQueries({ queryKey: ['suppliers'] });
      void queryClient.invalidateQueries({ queryKey: ['cheques'] });
      void queryClient.invalidateQueries({ queryKey: ['banking'] });
      void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    },
  });

  return (
    <div className="flex flex-col gap-3">
      {canWrite && (
        <div className="flex justify-end">
          <Button onClick={() => setShowForm((v) => !v)}>
            {showForm ? <X className="h-4 w-4" aria-hidden /> : <Plus className="h-4 w-4" aria-hidden />}
            {showForm ? 'Cancel' : 'Record payment'}
          </Button>
        </div>
      )}
      {showForm && (
        <Card className="p-4">
          <PaymentForm
            branches={branches}
            suppliers={suppliers}
            banks={banksQ.data?.data ?? []}
            onSubmit={(payload) => createMutation.mutate(payload)}
            submitting={createMutation.isPending}
            error={createMutation.error ? (createMutation.error as Error).message : null}
          />
        </Card>
      )}
      <Card>
        <TableShell loading={isLoading}>
          {rows.map((p) => (
            <tr key={p.id} className="border-b border-border/60 hover:bg-background/50">
              <td className="px-4 py-2">{p.supplierName}</td>
              <td className="px-4 py-2 capitalize">{p.method.replace('_', ' ')}</td>
              <td className="px-4 py-2 text-right font-medium">{formatMoney(p.amount)}</td>
              <td className="px-4 py-2 text-muted">{p.reference ?? '—'}</td>
              <td className="px-4 py-2 text-muted">{formatBusinessDateTime(p.paidAt)}</td>
              <td className="px-4 py-2 text-muted">{p.recordedByName ?? '—'}</td>
            </tr>
          ))}
        </TableShell>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shared form: item document (PO / GRN) with landed costs in GRN mode
// ---------------------------------------------------------------------------
function ItemDocumentForm({ title, branches, partners, partnerLabel, products, onSubmit, submitting, error, grnMode }: {
  title: string;
  branches: Branch[];
  partners: Array<{ id: string; label: string }>;
  partnerLabel: string;
  products: Product[];
  onSubmit: (payload: Record<string, unknown>) => void;
  submitting: boolean;
  error: string | null;
  grnMode?: boolean;
}): React.JSX.Element {
  const [branchId, setBranchId] = useState(branches[0]?.id ?? '');
  const [partnerId, setPartnerId] = useState('');
  const [lines, setLines] = useState<LineDraft[]>([{ productId: '', qty: '1', unitCost: '0' }]);
  const [landedCostTotal, setLandedCostTotal] = useState('0');
  const [landedCostMethod, setLandedCostMethod] = useState<'by_value' | 'by_qty'>('by_value');

  const setLine = (i: number, patch: Partial<LineDraft>) =>
    setLines((prev) => prev.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const validLines = lines.filter((l) => l.productId && Number(l.qty) > 0);
    if (!branchId || !partnerId || validLines.length === 0) return;
    const payload: Record<string, unknown> = {
      branchId,
      supplierId: partnerId,
      items: validLines.map((l) => ({ productId: l.productId, qty: l.qty, unitCost: l.unitCost })),
    };
    if (grnMode) {
      payload.landedCostTotal = landedCostTotal || '0';
      payload.landedCostMethod = landedCostMethod;
    } else {
      payload.taxTotal = '0';
    }
    onSubmit(payload);
  };

  return (
    <form className="flex flex-col gap-3" onSubmit={submit}>
      <h3 className="font-semibold">{title}</h3>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor={`${title}-branch`}>Branch</Label>
          <select
            id={`${title}-branch`}
            className="h-9 w-full rounded-md border border-border bg-card px-2 text-sm"
            value={branchId}
            onChange={(e) => setBranchId(e.target.value)}
          >
            {branches.map((b) => (
              <option key={b.id} value={b.id}>{b.code} — {b.name}</option>
            ))}
          </select>
        </div>
        <div>
          <Label htmlFor={`${title}-partner`}>{partnerLabel}</Label>
          <select
            id={`${title}-partner`}
            className="h-9 w-full rounded-md border border-border bg-card px-2 text-sm"
            required
            value={partnerId}
            onChange={(e) => setPartnerId(e.target.value)}
          >
            <option value="">Select…</option>
            {partners.map((p) => (
              <option key={p.id} value={p.id}>{p.label}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="space-y-2">
        {lines.map((line, i) => {
          const product = products.find((p) => p.id === line.productId);
          return (
            <div key={i} className="flex items-center gap-2">
              <select
                className="h-9 flex-1 rounded-md border border-border bg-card px-2 text-sm"
                value={line.productId}
                onChange={(e) => setLine(i, { productId: e.target.value })}
                aria-label={`Product line ${i + 1}`}
              >
                <option value="">Select product…</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>{p.name} ({p.sku})</option>
                ))}
              </select>
              <Input
                className="w-24 text-center"
                placeholder="Qty"
                value={line.qty}
                onChange={(e) => setLine(i, { qty: e.target.value.replace(/[^\d.]/g, '') })}
                aria-label={`Quantity line ${i + 1}`}
              />
              <span className="w-10 text-xs text-muted">{product?.unitAbbr ?? ''}</span>
              <Input
                className="w-28 text-right"
                placeholder="Unit cost"
                value={line.unitCost}
                onChange={(e) => setLine(i, { unitCost: e.target.value.replace(/[^\d.]/g, '') })}
                aria-label={`Unit cost line ${i + 1}`}
              />
              <button
                type="button"
                aria-label={`Remove line ${i + 1}`}
                className="rounded p-1 text-muted hover:text-red-500"
                onClick={() => setLines((prev) => prev.filter((_, j) => j !== i))}
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </div>
          );
        })}
        <Button type="button" variant="outline" size="sm" onClick={() => setLines((p) => [...p, { productId: '', qty: '1', unitCost: '0' }])}>
          <Plus className="h-3.5 w-3.5" aria-hidden /> Add line
        </Button>
      </div>

      {grnMode && (
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="landed-total">Landed cost total (transport, unloading)</Label>
            <Input
              id="landed-total"
              value={landedCostTotal}
              onChange={(e) => setLandedCostTotal(e.target.value.replace(/[^\d.]/g, ''))}
            />
          </div>
          <div>
            <Label htmlFor="landed-method">Allocate landed cost</Label>
            <select
              id="landed-method"
              className="h-9 w-full rounded-md border border-border bg-card px-2 text-sm"
              value={landedCostMethod}
              onChange={(e) => setLandedCostMethod(e.target.value as 'by_value' | 'by_qty')}
            >
              <option value="by_value">By line value (proportional to cost)</option>
              <option value="by_qty">By quantity (equal per unit)</option>
            </select>
          </div>
        </div>
      )}

      {error && <p className="text-xs text-red-500">{error}</p>}
      <div className="flex justify-end">
        <Button type="submit" disabled={submitting}>
          {submitting ? 'Saving…' : grnMode ? 'Receive stock' : 'Create order'}
        </Button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Bill form: GRN-linked or standalone, with credit period
// ---------------------------------------------------------------------------
function BillForm({ branches, suppliers, grns, onSubmit, submitting, error }: {
  branches: Branch[];
  suppliers: Supplier[];
  grns: Array<{ id: string; grnNo: string; supplierId: string }>;
  onSubmit: (payload: Record<string, unknown>) => void;
  submitting: boolean;
  error: string | null;
}): React.JSX.Element {
  const [branchId, setBranchId] = useState(branches[0]?.id ?? '');
  const [supplierId, setSupplierId] = useState('');
  const [grnId, setGrnId] = useState('');
  const [supplierInvoiceNo, setSupplierInvoiceNo] = useState('');
  const [creditDays, setCreditDays] = useState<string>('');
  const [invoiceDate, setInvoiceDate] = useState(new Date().toISOString().slice(0, 10));
  const [taxTotal, setTaxTotal] = useState('0');

  const supplier = suppliers.find((s) => s.id === supplierId);
  const effectiveCreditDays = creditDays === '' ? (supplier?.creditDays ?? 0) : Number(creditDays);
  const dueDate = useMemo(() => {
    const d = new Date(`${invoiceDate}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + effectiveCreditDays);
    return d.toISOString().slice(0, 10);
  }, [invoiceDate, effectiveCreditDays]);

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!grnId) return;
        const payload: Record<string, unknown> = {
          branchId,
          supplierId,
          grnId,
          supplierInvoiceNo,
          invoiceDate,
          taxTotal: taxTotal || '0',
        };
        if (creditDays !== '') payload.creditDays = Number(creditDays);
        onSubmit(payload);
      }}
    >
      <h3 className="font-semibold">Supplier bill</h3>
      <p className="text-xs text-muted">
        Bills are linked to a GRN — the item lines and totals import from the
        receipt; the credit period comes from the supplier's terms (editable).
      </p>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="bill-branch">Branch</Label>
          <select id="bill-branch" className="h-9 w-full rounded-md border border-border bg-card px-2 text-sm" value={branchId} onChange={(e) => setBranchId(e.target.value)}>
            {branches.map((b) => (
              <option key={b.id} value={b.id}>{b.code} — {b.name}</option>
            ))}
          </select>
        </div>
        <div>
          <Label htmlFor="bill-supplier">Supplier</Label>
          <select
            id="bill-supplier"
            required
            className="h-9 w-full rounded-md border border-border bg-card px-2 text-sm"
            value={supplierId}
            onChange={(e) => setSupplierId(e.target.value)}
          >
            <option value="">Select…</option>
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </select>
        </div>
        <div>
          <Label htmlFor="bill-grn">Link to GRN (optional)</Label>
          <select
            id="bill-grn"
            className="h-9 w-full rounded-md border border-border bg-card px-2 text-sm"
            value={grnId}
            onChange={(e) => {
              setGrnId(e.target.value);
              const g = grns.find((x) => x.id === e.target.value);
              if (g) setSupplierId(g.supplierId);
            }}
          >
            <option value="">— without GRN —</option>
            {grns
              .filter((g) => !supplierId || g.supplierId === supplierId)
              .map((g) => (
                <option key={g.id} value={g.id}>{g.grnNo}</option>
              ))}
          </select>
        </div>
        <div>
          <Label htmlFor="bill-no">Supplier bill number</Label>
          <Input id="bill-no" required value={supplierInvoiceNo} onChange={(e) => setSupplierInvoiceNo(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="bill-date">Bill date</Label>
          <Input id="bill-date" type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="bill-credit">
            Credit period (days)
          </Label>
          <Input
            id="bill-credit"
            type="number"
            min={0}
            max={180}
            placeholder={`Default: supplier terms (${supplier?.creditDays ?? 0})`}
            value={creditDays}
            onChange={(e) => setCreditDays(e.target.value)}
          />
        </div>
        <div className="flex items-end">
          <p className="text-sm text-muted">
            Due date: <span className="font-medium text-foreground">{dueDate}</span>
          </p>
        </div>
        <div>
          <Label htmlFor="bill-tax">Additional tax/charges (LKR)</Label>
          <Input id="bill-tax" value={taxTotal} onChange={(e) => setTaxTotal(e.target.value.replace(/[^\d.]/g, ''))} />
        </div>
      </div>
      {!grnId && (
        <p className="rounded-md border border-amber-300/50 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
          Select the GRN this bill pays for — totals import automatically.
        </p>
      )}
      {error && <p className="text-xs text-red-500">{error}</p>}
      <div className="flex justify-end">
        <Button type="submit" disabled={submitting || !grnId || !supplierInvoiceNo}>
          {submitting ? 'Saving…' : 'Add bill'}
        </Button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Payment form: FIFO auto-allocation or explicit
// ---------------------------------------------------------------------------
function PaymentForm({ branches, suppliers, banks, onSubmit, submitting, error }: {
  branches: Branch[];
  suppliers: Supplier[];
  banks: Array<{ id: string; bankName: string; accountNo: string; isDefault: boolean }>;
  onSubmit: (payload: Record<string, unknown>) => void;
  submitting: boolean;
  error: string | null;
}): React.JSX.Element {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date());
  const [branchId, setBranchId] = useState(branches[0]?.id ?? '');
  const [supplierId, setSupplierId] = useState('');
  const [method, setMethod] = useState('bank_transfer');
  const [bankAccountId, setBankAccountId] = useState('');
  const [amount, setAmount] = useState('');
  const [reference, setReference] = useState('');
  const [chequeNo, setChequeNo] = useState('');
  const [chequeBankName, setChequeBankName] = useState('');
  const [chequeDate, setChequeDate] = useState(today);
  const [dueDate, setDueDate] = useState(today);

  const selectedBank = banks.find((b) => b.id === (bankAccountId || banks.find((x) => x.isDefault)?.id || banks[0]?.id));
  const resolvedBankId = bankAccountId || selectedBank?.id || '';
  const resolvedChequeBank = chequeBankName || selectedBank?.bankName || '';

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        const payload: Record<string, unknown> = {
          branchId: branchId || branches[0]?.id,
          supplierId,
          method,
          amount,
          reference: reference || (method === 'cheque' && chequeNo ? `CHQ-${chequeNo}` : undefined),
        };
        if ((method === 'bank_transfer' || method === 'card' || method === 'cheque') && resolvedBankId) {
          payload.bankAccountId = resolvedBankId;
        }
        if (method === 'cheque' && chequeNo && resolvedChequeBank) {
          payload.cheque = {
            chequeBankName: resolvedChequeBank,
            chequeNo,
            chequeDate,
            dueDate,
          };
        }
        onSubmit(payload);
      }}
    >
      <h3 className="font-semibold">Pay supplier</h3>
      <p className="text-xs text-muted">
        Without explicit allocations, the payment settles the oldest open bills first (FIFO).
        Cheque payments automatically register an issued PDC in the Cheques register.
      </p>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="pay-branch">Branch</Label>
          <select id="pay-branch" className="h-9 w-full rounded-md border border-border bg-card px-2 text-sm" value={branchId} onChange={(e) => setBranchId(e.target.value)}>
            {branches.map((b) => (
              <option key={b.id} value={b.id}>{b.code} — {b.name}</option>
            ))}
          </select>
        </div>
        <div>
          <Label htmlFor="pay-supplier">Supplier</Label>
          <select
            id="pay-supplier"
            required
            className="h-9 w-full rounded-md border border-border bg-card px-2 text-sm"
            value={supplierId}
            onChange={(e) => setSupplierId(e.target.value)}
          >
            <option value="">Select…</option>
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </select>
        </div>
        <div>
          <Label htmlFor="pay-method">Method</Label>
          <select id="pay-method" className="h-9 w-full rounded-md border border-border bg-card px-2 text-sm" value={method} onChange={(e) => setMethod(e.target.value)}>
            <option value="cash">Cash</option>
            <option value="bank_transfer">Bank transfer</option>
            <option value="cheque">Cheque (PDC / Issued)</option>
            <option value="card">Card</option>
          </select>
        </div>
        <div>
          <Label htmlFor="pay-amount">Amount (LKR)</Label>
          <Input id="pay-amount" required value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))} />
        </div>
        {(method === 'bank_transfer' || method === 'card' || method === 'cheque') && banks.length > 0 && (
          <div className="col-span-2">
            <Label htmlFor="pay-bank">From bank account</Label>
            <select
              id="pay-bank"
              className="h-9 w-full rounded-md border border-border bg-card px-2 text-sm"
              value={resolvedBankId}
              onChange={(e) => {
                setBankAccountId(e.target.value);
                const found = banks.find((b) => b.id === e.target.value);
                if (found) setChequeBankName(found.bankName);
              }}
            >
              {banks.map((b) => (
                <option key={b.id} value={b.id}>{b.bankName} — {b.accountNo}</option>
              ))}
            </select>
          </div>
        )}
        {method === 'cheque' && (
          <>
            <div>
              <Label htmlFor="pay-chq-no">Cheque number</Label>
              <Input id="pay-chq-no" required value={chequeNo} onChange={(e) => setChequeNo(e.target.value)} placeholder="e.g. 778899" />
            </div>
            <div>
              <Label htmlFor="pay-chq-bank">Issuing bank name</Label>
              <Input id="pay-chq-bank" required value={resolvedChequeBank} onChange={(e) => setChequeBankName(e.target.value)} placeholder="e.g. Commercial Bank" />
            </div>
            <div>
              <Label htmlFor="pay-chq-date">Cheque written date</Label>
              <Input id="pay-chq-date" type="date" value={chequeDate} onChange={(e) => setChequeDate(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="pay-chq-due">Cheque maturity / due date (PDC)</Label>
              <Input id="pay-chq-due" type="date" required value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
            </div>
          </>
        )}
        <div className="col-span-2">
          <Label htmlFor="pay-ref">Reference / notes</Label>
          <Input id="pay-ref" value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Transfer ref or cheque note…" />
        </div>
      </div>
      {error && <p className="text-xs text-red-500">{error}</p>}
      <div className="flex justify-end">
        <Button type="submit" disabled={submitting}>{submitting ? 'Recording…' : 'Record payment'}</Button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Small shared pieces
// ---------------------------------------------------------------------------
function StatusBadge({ status }: { status: string }): React.JSX.Element {
  const styles: Record<string, string> = {
    pending_approval: 'border-amber-300 text-amber-600',
    approved: 'border-blue-300 text-blue-600',
    partially_received: 'border-violet-300 text-violet-600',
    received: 'border-emerald-300 text-emerald-600',
    closed: '',
    cancelled: 'border-red-300 text-red-600',
    unpaid: 'border-amber-300 text-amber-600',
    partial: 'border-violet-300 text-violet-600',
    paid: 'border-emerald-300 text-emerald-600',
    overdue: 'border-red-300 text-red-600',
    void: 'border-red-300 text-red-600',
  };
  return (
    <Badge className={styles[status] ?? ''}>
      {status.replace(/_/g, ' ')}
    </Badge>
  );
}

function TableShell({ loading, children }: {
  loading: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <div className="overflow-x-auto">
      {loading && (
        <div className="p-4">
          <Skeleton className="h-5 w-full" />
        </div>
      )}
      <table className="w-full text-sm">
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
