import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Plus, X } from 'lucide-react';
import { api } from '@/api/client';
import type { Branch } from '@hinton/shared-types';
import { addMoney, formatMoney } from '@hinton/shared-utils';
import { useAuthStore } from '@/stores/auth-store';
import { Badge, Button, Card, Input, Label, Skeleton } from '@/components/ui';

interface ExpenseCategory {
  id: string;
  code: string;
  name: string;
  accountCode: string | null;
}

interface ExpenseRow {
  id: string;
  expenseNo: string;
  expenseDate: string;
  categoryName: string;
  branchCode: string;
  vendorName: string | null;
  description: string;
  paymentMethod: string;
  amount: string;
  recurrence: string;
  nextDueDate: string | null;
  status: 'pending' | 'approved' | 'paid' | 'rejected';
}

interface BankAccountRow {
  id: string;
  bankName: string;
  accountNo: string;
}

const EXPENSE_BADGE: Record<string, string> = {
  pending: 'border-amber-300 text-amber-600',
  approved: 'border-blue-300 text-blue-600',
  paid: 'border-emerald-300 text-emerald-600',
  rejected: 'border-red-300 text-red-600',
};

/** Phase 3.4 — Operating expenses with approvals, recurring schedules and GL postings. */
export function ExpensesPage(): React.JSX.Element {
  const { hasPermission } = useAuthStore();
  const canManage = hasPermission('expenses.manage');
  const canApprove = hasPermission('expenses.approve');
  const queryClient = useQueryClient();

  const [status, setStatus] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [showNew, setShowNew] = useState(false);

  const categoriesQ = useQuery({
    queryKey: ['expenses', 'categories'],
    queryFn: () => api<ExpenseCategory[]>('/expenses/categories'),
  });
  const branchesQ = useQuery({
    queryKey: ['branches'],
    queryFn: () => api<Branch[]>('/branches'),
  });
  const banksQ = useQuery({
    queryKey: ['banking', 'accounts'],
    queryFn: () => api<BankAccountRow[]>('/banking/accounts'),
  });
  const listQ = useQuery({
    queryKey: ['expenses', status, categoryId],
    queryFn: () => {
      const qs = new URLSearchParams({ pageSize: '100' });
      if (status) qs.set('status', status);
      if (categoryId) qs.set('categoryId', categoryId);
      return api<ExpenseRow[]>(`/expenses?${qs.toString()}`);
    },
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['expenses'] });
    void queryClient.invalidateQueries({ queryKey: ['banking'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
  };

  const createMut = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/expenses', { method: 'POST', body }),
    onSuccess: () => {
      setShowNew(false);
      invalidate();
    },
  });

  const transitionMut = useMutation({
    mutationFn: ({ id, action, body }: { id: string; action: 'approve' | 'reject' | 'pay'; body?: Record<string, unknown> }) =>
      api(`/expenses/${id}/${action}`, { method: 'POST', body: body ?? {} }),
    onSuccess: invalidate,
  });

  const rows = listQ.data?.data ?? [];
  const categories = categoriesQ.data?.data ?? [];
  const branches = branchesQ.data?.data ?? [];
  const banks = banksQ.data?.data ?? [];

  const paidTotal = rows
    .filter((r) => r.status === 'paid')
    .reduce((acc, r) => addMoney(acc, r.amount), '0.00');
  const pendingTotal = rows
    .filter((r) => r.status === 'pending' || r.status === 'approved')
    .reduce((acc, r) => addMoney(acc, r.amount), '0.00');

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Expenses</h1>
          <p className="text-sm text-muted">
            Paid: <strong>{formatMoney(paidTotal)}</strong> · Pending/Approved: <strong>{formatMoney(pendingTotal)}</strong>
          </p>
        </div>
        {canManage && (
          <Button onClick={() => setShowNew((v) => !v)}>
            {showNew ? <X className="h-4 w-4" aria-hidden /> : <Plus className="h-4 w-4" aria-hidden />}
            {showNew ? 'Cancel' : 'Record expense'}
          </Button>
        )}
      </div>

      {showNew && (
        <Card className="p-4">
          <ExpenseForm
            categories={categories}
            branches={branches}
            banks={banks}
            canApprove={canApprove}
            submitting={createMut.isPending}
            error={createMut.error ? (createMut.error as Error).message : null}
            onSubmit={(body) => createMut.mutate(body)}
          />
        </Card>
      )}

      <div className="flex flex-wrap gap-2">
        <select
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          className="h-9 rounded-md border border-border bg-card px-3 text-sm"
          aria-label="Filter status"
        >
          <option value="">All statuses</option>
          <option value="pending">Pending approval</option>
          <option value="approved">Approved (unpaid)</option>
          <option value="paid">Paid</option>
          <option value="rejected">Rejected</option>
        </select>
        <select
          value={categoryId}
          onChange={(e) => setCategoryId(e.target.value)}
          className="h-9 rounded-md border border-border bg-card px-3 text-sm"
          aria-label="Filter category"
        >
          <option value="">All categories</option>
          {categories.map((c) => (
            <option key={c.id} value={c.id}>{c.name}</option>
          ))}
        </select>
      </div>

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">No / Date</th>
                <th className="px-4 py-2 font-medium">Category</th>
                <th className="px-4 py-2 font-medium">Description</th>
                <th className="px-4 py-2 font-medium">Method</th>
                <th className="px-4 py-2 text-right font-medium">Amount</th>
                <th className="px-4 py-2 font-medium">Status</th>
                <th className="px-4 py-2 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {listQ.isLoading && (
                <tr><td colSpan={7} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td></tr>
              )}
              {rows.map((e) => (
                <tr key={e.id} className="border-b border-border/60 hover:bg-background/50">
                  <td className="px-4 py-2">
                    <div className="font-mono text-xs font-medium">{e.expenseNo}</div>
                    <div className="text-xs text-muted">{e.expenseDate.slice(0, 10)} · {e.branchCode}</div>
                  </td>
                  <td className="px-4 py-2">
                    <div className="font-medium">{e.categoryName}</div>
                    {e.recurrence !== 'none' && (
                      <div className="text-[11px] text-muted capitalize">Recurring ({e.recurrence})</div>
                    )}
                  </td>
                  <td className="px-4 py-2">
                    <div>{e.description}</div>
                    {e.vendorName && <div className="text-xs text-muted">{e.vendorName}</div>}
                  </td>
                  <td className="px-4 py-2 capitalize text-muted">{e.paymentMethod.replace('_', ' ')}</td>
                  <td className="px-4 py-2 text-right font-medium">{formatMoney(e.amount)}</td>
                  <td className="px-4 py-2">
                    <Badge className={EXPENSE_BADGE[e.status] ?? ''}>{e.status}</Badge>
                  </td>
                  <td className="px-4 py-2 text-right">
                    <div className="flex justify-end gap-1">
                      {e.status === 'pending' && canApprove && (
                        <>
                          <Button
                            size="sm"
                            onClick={() => transitionMut.mutate({ id: e.id, action: 'approve' })}
                            disabled={transitionMut.isPending}
                          >
                            <Check className="h-3.5 w-3.5" /> Approve
                          </Button>
                          <Button
                            size="sm"
                            variant="destructive"
                            onClick={() => transitionMut.mutate({ id: e.id, action: 'reject', body: { reason: 'Rejected' } })}
                            disabled={transitionMut.isPending}
                          >
                            Reject
                          </Button>
                        </>
                      )}
                      {e.status === 'approved' && canManage && (
                        <Button
                          size="sm"
                          onClick={() => transitionMut.mutate({ id: e.id, action: 'pay' })}
                          disabled={transitionMut.isPending}
                        >
                          Mark paid
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {!listQ.isLoading && rows.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-muted">
                    No expenses recorded yet.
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

function ExpenseForm({ categories, branches, banks, canApprove, submitting, error, onSubmit }: {
  categories: ExpenseCategory[];
  branches: Branch[];
  banks: BankAccountRow[];
  canApprove: boolean;
  submitting: boolean;
  error: string | null;
  onSubmit: (body: Record<string, unknown>) => void;
}): React.JSX.Element {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date());
  const [form, setForm] = useState({
    branchId: branches[0]?.id ?? '',
    categoryId: categories[0]?.id ?? '',
    expenseDate: today,
    amount: '',
    paymentMethod: 'cash',
    bankAccountId: banks[0]?.id ?? '',
    vendorName: '',
    description: '',
    reference: '',
    recurrence: 'none',
    payImmediately: canApprove,
  });
  const set = (k: string, v: string | boolean) => setForm((f) => ({ ...f, [k]: v }));

  return (
    <form
      className="grid grid-cols-1 gap-3 sm:grid-cols-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({
          branchId: form.branchId || branches[0]?.id,
          categoryId: form.categoryId || categories[0]?.id,
          expenseDate: form.expenseDate,
          amount: form.amount,
          paymentMethod: form.paymentMethod,
          bankAccountId: form.paymentMethod === 'bank_transfer' || form.paymentMethod === 'card'
            ? (form.bankAccountId || undefined)
            : undefined,
          vendorName: form.vendorName || undefined,
          description: form.description,
          reference: form.reference || undefined,
          recurrence: form.recurrence,
          payImmediately: form.payImmediately,
        });
      }}
    >
      <div>
        <Label htmlFor="exp-cat">Category</Label>
        <select
          id="exp-cat"
          required
          value={form.categoryId || categories[0]?.id || ''}
          onChange={(e) => set('categoryId', e.target.value)}
          className="mt-1 h-9 w-full rounded-md border border-border bg-card px-3 text-sm"
        >
          {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </div>
      <div>
        <Label htmlFor="exp-branch">Branch</Label>
        <select
          id="exp-branch"
          required
          value={form.branchId || branches[0]?.id || ''}
          onChange={(e) => set('branchId', e.target.value)}
          className="mt-1 h-9 w-full rounded-md border border-border bg-card px-3 text-sm"
        >
          {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
      </div>
      <div>
        <Label htmlFor="exp-amt">Amount (LKR)</Label>
        <Input id="exp-amt" required value={form.amount} onChange={(e) => set('amount', e.target.value.replace(/[^\d.]/g, ''))} placeholder="12500.00" />
      </div>
      <div className="sm:col-span-2">
        <Label htmlFor="exp-desc">Description</Label>
        <Input id="exp-desc" required minLength={3} value={form.description} onChange={(e) => set('description', e.target.value)} placeholder="e.g. Monthly CEB electricity bill — Panadura" />
      </div>
      <div>
        <Label htmlFor="exp-vendor">Vendor / Payee</Label>
        <Input id="exp-vendor" value={form.vendorName} onChange={(e) => set('vendorName', e.target.value)} placeholder="e.g. Ceylon Electricity Board" />
      </div>
      <div>
        <Label htmlFor="exp-date">Expense date</Label>
        <Input id="exp-date" type="date" value={form.expenseDate} onChange={(e) => set('expenseDate', e.target.value)} />
      </div>
      <div>
        <Label htmlFor="exp-method">Payment method</Label>
        <select
          id="exp-method"
          value={form.paymentMethod}
          onChange={(e) => set('paymentMethod', e.target.value)}
          className="mt-1 h-9 w-full rounded-md border border-border bg-card px-3 text-sm"
        >
          <option value="cash">Cash</option>
          <option value="bank_transfer">Bank transfer</option>
          <option value="card">Card</option>
          <option value="cheque">Cheque</option>
        </select>
      </div>
      <div>
        <Label htmlFor="exp-rec">Recurrence</Label>
        <select
          id="exp-rec"
          value={form.recurrence}
          onChange={(e) => set('recurrence', e.target.value)}
          className="mt-1 h-9 w-full rounded-md border border-border bg-card px-3 text-sm"
        >
          <option value="none">One-time</option>
          <option value="weekly">Weekly</option>
          <option value="monthly">Monthly</option>
          <option value="quarterly">Quarterly</option>
          <option value="yearly">Yearly</option>
        </select>
      </div>
      {(form.paymentMethod === 'bank_transfer' || form.paymentMethod === 'card') && (
        <div>
          <Label htmlFor="exp-bank">Bank account</Label>
          <select
            id="exp-bank"
            value={form.bankAccountId}
            onChange={(e) => set('bankAccountId', e.target.value)}
            className="mt-1 h-9 w-full rounded-md border border-border bg-card px-3 text-sm"
          >
            {banks.map((b) => <option key={b.id} value={b.id}>{b.bankName} — {b.accountNo}</option>)}
          </select>
        </div>
      )}
      {canApprove && (
        <label className="col-span-full flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.payImmediately}
            onChange={(e) => set('payImmediately', e.target.checked)}
          />
          Approve and pay immediately (posts double-entry journal right away)
        </label>
      )}
      {error && <p className="col-span-full text-xs text-red-500">{error}</p>}
      <div className="col-span-full flex justify-end">
        <Button type="submit" disabled={submitting}>{submitting ? 'Saving…' : 'Save expense'}</Button>
      </div>
    </form>
  );
}
