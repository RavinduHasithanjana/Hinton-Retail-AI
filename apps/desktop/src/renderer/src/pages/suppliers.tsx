import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, X } from 'lucide-react';
import { api } from '@/api/client';
import { formatMoney } from '@hinton/shared-utils';
import { useAuthStore } from '@/stores/auth-store';
import { Badge, Button, Card, Input, Label, Skeleton } from '@/components/ui';

interface SupplierRow {
  id: string;
  code: string;
  name: string;
  phone: string | null;
  email: string | null;
  address?: string | null;
  paymentTerms: string | null;
  creditDays: number;
  creditLimit: string;
  outstanding: string;
  overdueAmount: string;
  openInvoices: number;
}

/** Suppliers: profiles with payment terms, live outstanding balances, create & edit. */
export function SuppliersPage(): React.JSX.Element {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<SupplierRow | null>(null);
  const { hasPermission } = useAuthStore();
  const canManage = hasPermission('suppliers.manage');
  const queryClient = useQueryClient();

  const { data, isLoading } = useQuery({
    queryKey: ['suppliers', query],
    queryFn: () => api<SupplierRow[]>(`/suppliers?search=${encodeURIComponent(query)}&pageSize=100`),
  });

  const saveMutation = useMutation({
    mutationFn: ({ id, body }: { id?: string; body: Record<string, unknown> }) =>
      id ? api(`/suppliers/${id}`, { method: 'PATCH', body }) : api('/suppliers', { method: 'POST', body }),
    onSuccess: () => {
      setShowForm(false);
      setEditing(null);
      void queryClient.invalidateQueries({ queryKey: ['suppliers'] });
    },
  });

  const suppliers = data?.data ?? [];

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Suppliers</h1>
          <p className="text-sm text-muted">
            {suppliers.length} suppliers · payment terms and outstanding balances
          </p>
        </div>
        <div className="flex gap-2">
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && setQuery(search)}
            placeholder="Search name or phone…"
            className="w-64"
            aria-label="Search suppliers"
          />
          {canManage && (
            <Button onClick={() => { setEditing(null); setShowForm((v) => !v); }}>
              {showForm ? <X className="h-4 w-4" aria-hidden /> : <Plus className="h-4 w-4" aria-hidden />}
              {showForm ? 'Cancel' : 'New supplier'}
            </Button>
          )}
        </div>
      </div>

      {(showForm || editing) && (
        <Card className="p-4">
          <SupplierForm
            key={editing?.id ?? 'new'}
            initial={editing}
            onCancel={() => { setShowForm(false); setEditing(null); }}
            onSubmit={(body) => saveMutation.mutate({ id: editing?.id, body })}
            submitting={saveMutation.isPending}
            error={saveMutation.error ? (saveMutation.error as Error).message : null}
          />
        </Card>
      )}

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">Code</th>
                <th className="px-4 py-2 font-medium">Supplier</th>
                <th className="px-4 py-2 font-medium">Phone</th>
                <th className="px-4 py-2 font-medium">Payment terms</th>
                <th className="px-4 py-2 text-right font-medium">Outstanding</th>
                <th className="px-4 py-2 text-right font-medium">Overdue</th>
                {canManage && <th className="px-4 py-2 text-right font-medium">Edit</th>}
              </tr>
            </thead>
            <tbody>
              {isLoading && (
                <tr>
                  <td colSpan={7} className="px-4 py-6">
                    <Skeleton className="h-5 w-full" />
                  </td>
                </tr>
              )}
              {suppliers.map((s) => (
                <tr key={s.id} className="border-b border-border/60 hover:bg-background/50">
                  <td className="px-4 py-2 font-mono text-xs">{s.code}</td>
                  <td className="px-4 py-2 font-medium">{s.name}</td>
                  <td className="px-4 py-2 text-muted">{s.phone ?? '—'}</td>
                  <td className="px-4 py-2 text-muted">
                    {s.creditDays > 0 ? `${s.creditDays}-day credit` : 'Cash on delivery'}
                  </td>
                  <td className="px-4 py-2 text-right font-medium">
                    {formatMoney(s.outstanding)}
                    {s.openInvoices > 0 && (
                      <span className="ml-1 text-xs text-muted">({s.openInvoices} open)</span>
                    )}
                  </td>
                  <td className="px-4 py-2 text-right">
                    <Badge className={Number(s.overdueAmount) > 0 ? 'border-red-300 text-red-600' : ''}>
                      {formatMoney(s.overdueAmount)}
                    </Badge>
                  </td>
                  {canManage && (
                    <td className="px-4 py-2 text-right">
                      <Button size="sm" variant="ghost" onClick={() => { setShowForm(false); setEditing(s); }} aria-label={`Edit ${s.name}`}>
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                    </td>
                  )}
                </tr>
              ))}
              {!isLoading && suppliers.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-muted">
                    No suppliers match “{query}”.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

function SupplierForm({ initial, onCancel, onSubmit, submitting, error }: {
  initial: SupplierRow | null;
  onCancel: () => void;
  onSubmit: (body: Record<string, unknown>) => void;
  submitting: boolean;
  error: string | null;
}): React.JSX.Element {
  const [form, setForm] = useState({
    name: initial?.name ?? '',
    phone: initial?.phone ?? '',
    email: initial?.email ?? '',
    address: initial?.address ?? '',
    paymentTerms: initial?.paymentTerms ?? '',
    creditDays: String(initial?.creditDays ?? 30),
    creditLimit: initial?.creditLimit ?? '0',
    notes: '',
  });
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  return (
    <form
      className="grid grid-cols-2 gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({
          name: form.name,
          phone: form.phone || undefined,
          email: form.email || undefined,
          address: form.address || undefined,
          paymentTerms: form.paymentTerms || undefined,
          creditDays: Number(form.creditDays) || 0,
          creditLimit: form.creditLimit || '0',
          notes: form.notes || undefined,
        });
      }}
    >
      <div className="col-span-2 flex items-center justify-between">
        <h3 className="font-semibold">{initial ? `Edit ${initial.code}` : 'New supplier'}</h3>
        <Button variant="ghost" size="icon" onClick={onCancel}><X className="h-4 w-4" /></Button>
      </div>
      <div className="col-span-2">
        <Label htmlFor="sup-name">Supplier name</Label>
        <Input id="sup-name" required minLength={3} value={form.name} onChange={(e) => set('name', e.target.value)} />
      </div>
      <div>
        <Label htmlFor="sup-phone">Phone</Label>
        <Input id="sup-phone" value={form.phone} onChange={(e) => set('phone', e.target.value)} />
      </div>
      <div>
        <Label htmlFor="sup-email">Email</Label>
        <Input id="sup-email" type="email" value={form.email} onChange={(e) => set('email', e.target.value)} />
      </div>
      <div>
        <Label htmlFor="sup-credit-days">Credit period (days)</Label>
        <Input id="sup-credit-days" type="number" min={0} max={180} value={form.creditDays} onChange={(e) => set('creditDays', e.target.value)} />
      </div>
      <div>
        <Label htmlFor="sup-credit-limit">Credit limit (LKR)</Label>
        <Input id="sup-credit-limit" value={form.creditLimit} onChange={(e) => set('creditLimit', e.target.value.replace(/[^\d.]/g, ''))} />
      </div>
      <div className="col-span-2">
        <Label htmlFor="sup-terms">Payment terms</Label>
        <Input id="sup-terms" placeholder="e.g. 30-day credit from invoice date" value={form.paymentTerms} onChange={(e) => set('paymentTerms', e.target.value)} />
      </div>
      <div className="col-span-2">
        <Label htmlFor="sup-address">Address</Label>
        <Input id="sup-address" value={form.address} onChange={(e) => set('address', e.target.value)} />
      </div>
      {error && <p className="col-span-2 text-xs text-red-500">{error}</p>}
      <div className="col-span-2 flex justify-end">
        <Button type="submit" disabled={submitting}>{submitting ? 'Saving…' : 'Save supplier'}</Button>
      </div>
    </form>
  );
}
