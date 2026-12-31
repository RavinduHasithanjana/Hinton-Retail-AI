import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, X } from 'lucide-react';
import { api } from '@/api/client';
import { formatMoney } from '@hinton/shared-utils';
import { useAuthStore } from '@/stores/auth-store';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Input, Label, Skeleton } from '@/components/ui';

interface ChequeRow {
  id: string;
  direction: 'received' | 'issued';
  chequeBankName: string;
  chequeNo: string;
  chequeDate: string;
  dueDate: string;
  payeePayerName: string;
  amount: string;
  status: string;
  depositBankName: string | null;
  returnedReason: string | null;
  isMature: boolean;
  isOverdue: boolean;
  notes: string | null;
}

interface ChequeSummary {
  pendingReceivedTotal: string;
  pendingReceivedCount: number;
  pendingIssuedTotal: string;
  pendingIssuedCount: number;
  dueWeekReceived: string;
  dueWeekIssued: string;
  dueMonthReceived: string;
  dueMonthIssued: string;
  overdueCount: number;
  overdueTotal: string;
  returnedCount: number;
  returnedTotal: string;
}

interface BankAccountRow {
  id: string;
  bankName: string;
  accountNo: string;
  isDefault: boolean;
}

const STATUS_BADGE: Record<string, string> = {
  received: 'border-blue-300 text-blue-600',
  issued: 'border-amber-300 text-amber-600',
  deposited: 'border-indigo-300 text-indigo-600',
  cleared: 'border-emerald-300 text-emerald-600',
  returned: 'border-red-300 text-red-600',
  replaced: 'border-border text-muted',
  cancelled: 'border-border text-muted',
};

/** Phase 3.3 — Cheques & Post-Dated Cheque (PDC) register and lifecycle hub. */
export function ChequesPage(): React.JSX.Element {
  const { hasPermission } = useAuthStore();
  const canManage = hasPermission('cheques.manage');
  const queryClient = useQueryClient();

  const [direction, setDirection] = useState('');
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [activeAction, setActiveAction] = useState<{
    kind: 'deposit' | 'clear' | 'bounce' | 'replace';
    cheque: ChequeRow;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const summaryQ = useQuery({
    queryKey: ['cheques', 'summary'],
    queryFn: () => api<ChequeSummary>('/cheques/summary'),
  });

  const listQ = useQuery({
    queryKey: ['cheques', direction, status, search],
    queryFn: () => {
      const qs = new URLSearchParams({ pageSize: '100' });
      if (direction) qs.set('direction', direction);
      if (status) qs.set('status', status);
      if (search.trim()) qs.set('search', search.trim());
      return api<ChequeRow[]>(`/cheques?${qs.toString()}`);
    },
  });

  const banksQ = useQuery({
    queryKey: ['banking', 'accounts'],
    queryFn: () => api<BankAccountRow[]>('/banking/accounts'),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['cheques'] });
    void queryClient.invalidateQueries({ queryKey: ['banking'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
  };

  const createMut = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/cheques', { method: 'POST', body }),
    onSuccess: () => {
      setShowCreate(false);
      invalidate();
    },
  });

  const actionMut = useMutation({
    mutationFn: ({ id, path, body }: { id: string; path: string; body: Record<string, unknown> }) =>
      api(`/cheques/${id}/${path}`, { method: 'POST', body }),
    onSuccess: () => {
      setActiveAction(null);
      setActionError(null);
      invalidate();
    },
    onError: (err) => setActionError((err as Error).message),
  });

  const summary = summaryQ.data?.data;
  const cheques = listQ.data?.data ?? [];
  const banks = banksQ.data?.data ?? [];

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Cheques &amp; PDC Register</h1>
          <p className="text-sm text-muted">
            Received and issued post-dated cheques, maturity schedule, clearing and bounce handling
          </p>
        </div>
        {canManage && (
          <Button onClick={() => setShowCreate((v) => !v)}>
            {showCreate ? <X className="h-4 w-4" aria-hidden /> : <Plus className="h-4 w-4" aria-hidden />}
            {showCreate ? 'Cancel' : 'Register cheque'}
          </Button>
        )}
      </div>

      {/* Summary KPIs */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader><CardTitle className="text-xs text-muted">Pending received PDCs</CardTitle></CardHeader>
          <CardContent>
            <div className="text-xl font-semibold text-emerald-600">
              {formatMoney(summary?.pendingReceivedTotal ?? '0.00')}
            </div>
            <div className="text-xs text-muted">
              {summary?.pendingReceivedCount ?? 0} cheques · due 7d: {formatMoney(summary?.dueWeekReceived ?? '0.00')}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-xs text-muted">Pending issued PDCs</CardTitle></CardHeader>
          <CardContent>
            <div className="text-xl font-semibold text-amber-600">
              {formatMoney(summary?.pendingIssuedTotal ?? '0.00')}
            </div>
            <div className="text-xs text-muted">
              {summary?.pendingIssuedCount ?? 0} cheques · due 7d: {formatMoney(summary?.dueWeekIssued ?? '0.00')}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-xs text-muted">30-day maturity window</CardTitle></CardHeader>
          <CardContent>
            <div className="text-sm font-medium">
              In: <span className="text-emerald-600">{formatMoney(summary?.dueMonthReceived ?? '0.00')}</span>
            </div>
            <div className="text-sm font-medium">
              Out: <span className="text-amber-600">{formatMoney(summary?.dueMonthIssued ?? '0.00')}</span>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-xs text-muted">Overdue / Bounced</CardTitle></CardHeader>
          <CardContent>
            <div className="text-xl font-semibold text-red-600">
              {formatMoney(summary?.returnedTotal ?? '0.00')}
            </div>
            <div className="text-xs text-muted">
              {summary?.returnedCount ?? 0} returned · {summary?.overdueCount ?? 0} past due date
            </div>
          </CardContent>
        </Card>
      </div>

      {showCreate && (
        <Card className="p-4">
          <ChequeForm
            banks={banks}
            submitting={createMut.isPending}
            error={createMut.error ? (createMut.error as Error).message : null}
            onSubmit={(body) => createMut.mutate(body)}
          />
        </Card>
      )}

      {activeAction && (
        <Card className="border-primary/40 p-4">
          <ChequeActionPanel
            action={activeAction}
            banks={banks}
            submitting={actionMut.isPending}
            error={actionError}
            onClose={() => { setActiveAction(null); setActionError(null); }}
            onSubmit={(path, body) => actionMut.mutate({ id: activeAction.cheque.id, path, body })}
          />
        </Card>
      )}

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={direction}
          onChange={(e) => setDirection(e.target.value)}
          className="h-9 rounded-md border border-border bg-card px-3 text-sm"
          aria-label="Filter direction"
        >
          <option value="">All directions</option>
          <option value="received">Received (from customers)</option>
          <option value="issued">Issued (to suppliers)</option>
        </select>
        <select
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          className="h-9 rounded-md border border-border bg-card px-3 text-sm"
          aria-label="Filter status"
        >
          <option value="">All statuses</option>
          <option value="received">Received</option>
          <option value="deposited">Deposited</option>
          <option value="issued">Issued</option>
          <option value="cleared">Cleared</option>
          <option value="returned">Returned / Bounced</option>
          <option value="replaced">Replaced</option>
          <option value="cancelled">Cancelled</option>
        </select>
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search cheque #, bank or party…"
          className="w-64"
          aria-label="Search cheques"
        />
      </div>

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">Due date</th>
                <th className="px-4 py-2 font-medium">Dir</th>
                <th className="px-4 py-2 font-medium">Cheque # / Bank</th>
                <th className="px-4 py-2 font-medium">Party</th>
                <th className="px-4 py-2 text-right font-medium">Amount</th>
                <th className="px-4 py-2 font-medium">Status</th>
                {canManage && <th className="px-4 py-2 text-right font-medium">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {listQ.isLoading && (
                <tr>
                  <td colSpan={7} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td>
                </tr>
              )}
              {cheques.map((c) => (
                <tr key={c.id} className="border-b border-border/60 hover:bg-background/50">
                  <td className="px-4 py-2 font-mono text-xs">
                    {c.dueDate.slice(0, 10)}
                    {c.isOverdue && (
                      <span className="ml-1.5 rounded bg-red-500/10 px-1.5 py-0.5 text-[10px] font-medium text-red-600">
                        DUE
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2">
                    <Badge className={c.direction === 'received' ? 'border-emerald-300 text-emerald-600' : 'border-amber-300 text-amber-600'}>
                      {c.direction}
                    </Badge>
                  </td>
                  <td className="px-4 py-2">
                    <div className="font-mono text-xs font-medium">{c.chequeNo}</div>
                    <div className="text-xs text-muted">{c.chequeBankName}</div>
                  </td>
                  <td className="px-4 py-2">
                    <div className="font-medium">{c.payeePayerName}</div>
                    {c.returnedReason && (
                      <div className="text-xs text-red-500">Returned: {c.returnedReason}</div>
                    )}
                  </td>
                  <td className="px-4 py-2 text-right font-medium">{formatMoney(c.amount)}</td>
                  <td className="px-4 py-2">
                    <Badge className={STATUS_BADGE[c.status] ?? ''}>{c.status}</Badge>
                  </td>
                  {canManage && (
                    <td className="px-4 py-2 text-right">
                      <div className="flex justify-end gap-1">
                        {c.direction === 'received' && c.status === 'received' && (
                          <Button size="sm" variant="outline" onClick={() => setActiveAction({ kind: 'deposit', cheque: c })}>
                            Deposit
                          </Button>
                        )}
                        {['received', 'deposited', 'issued'].includes(c.status) && (
                          <>
                            <Button size="sm" onClick={() => setActiveAction({ kind: 'clear', cheque: c })}>
                              Clear
                            </Button>
                            <Button size="sm" variant="destructive" onClick={() => setActiveAction({ kind: 'bounce', cheque: c })}>
                              Bounce
                            </Button>
                          </>
                        )}
                        {c.status === 'returned' && (
                          <Button size="sm" variant="outline" onClick={() => setActiveAction({ kind: 'replace', cheque: c })}>
                            Replace
                          </Button>
                        )}
                      </div>
                    </td>
                  )}
                </tr>
              ))}
              {!listQ.isLoading && cheques.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-muted">
                    No cheques found for the current filters.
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

function ChequeForm({ banks, submitting, error, onSubmit }: {
  banks: BankAccountRow[];
  submitting: boolean;
  error: string | null;
  onSubmit: (body: Record<string, unknown>) => void;
}): React.JSX.Element {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date());
  const [form, setForm] = useState({
    direction: 'received',
    chequeBankName: '',
    chequeNo: '',
    chequeDate: today,
    dueDate: today,
    payeePayerName: '',
    amount: '',
    bankAccountId: banks.find((b) => b.isDefault)?.id ?? banks[0]?.id ?? '',
    notes: '',
  });
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  return (
    <form
      className="grid grid-cols-1 gap-3 sm:grid-cols-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({
          direction: form.direction,
          chequeBankName: form.chequeBankName,
          chequeNo: form.chequeNo,
          chequeDate: form.chequeDate,
          dueDate: form.dueDate,
          payeePayerName: form.payeePayerName,
          amount: form.amount,
          bankAccountId: form.bankAccountId || undefined,
          notes: form.notes || undefined,
        });
      }}
    >
      <div>
        <Label htmlFor="chq-dir">Direction</Label>
        <select
          id="chq-dir"
          value={form.direction}
          onChange={(e) => set('direction', e.target.value)}
          className="mt-1 h-9 w-full rounded-md border border-border bg-card px-3 text-sm"
        >
          <option value="received">Received (from customer)</option>
          <option value="issued">Issued (to supplier)</option>
        </select>
      </div>
      <div>
        <Label htmlFor="chq-no">Cheque number</Label>
        <Input id="chq-no" required value={form.chequeNo} onChange={(e) => set('chequeNo', e.target.value)} placeholder="e.g. 445812" />
      </div>
      <div>
        <Label htmlFor="chq-bank">Cheque bank</Label>
        <Input id="chq-bank" required value={form.chequeBankName} onChange={(e) => set('chequeBankName', e.target.value)} placeholder="e.g. Sampath Bank" />
      </div>
      <div>
        <Label htmlFor="chq-party">{form.direction === 'received' ? 'Payer (Customer)' : 'Payee (Supplier)'}</Label>
        <Input id="chq-party" required value={form.payeePayerName} onChange={(e) => set('payeePayerName', e.target.value)} />
      </div>
      <div>
        <Label htmlFor="chq-amt">Amount (LKR)</Label>
        <Input id="chq-amt" required value={form.amount} onChange={(e) => set('amount', e.target.value.replace(/[^\d.]/g, ''))} placeholder="50000.00" />
      </div>
      <div>
        <Label htmlFor="chq-due">Due / maturity date</Label>
        <Input id="chq-due" type="date" required value={form.dueDate} onChange={(e) => set('dueDate', e.target.value)} />
      </div>
      <div>
        <Label htmlFor="chq-date">Cheque date</Label>
        <Input id="chq-date" type="date" value={form.chequeDate} onChange={(e) => set('chequeDate', e.target.value)} />
      </div>
      <div>
        <Label htmlFor="chq-acct">Our bank account</Label>
        <select
          id="chq-acct"
          value={form.bankAccountId}
          onChange={(e) => set('bankAccountId', e.target.value)}
          className="mt-1 h-9 w-full rounded-md border border-border bg-card px-3 text-sm"
        >
          <option value="">Select later</option>
          {banks.map((b) => (
            <option key={b.id} value={b.id}>{b.bankName} — {b.accountNo}</option>
          ))}
        </select>
      </div>
      <div>
        <Label htmlFor="chq-notes">Notes</Label>
        <Input id="chq-notes" value={form.notes} onChange={(e) => set('notes', e.target.value)} />
      </div>
      {error && <p className="col-span-full text-xs text-red-500">{error}</p>}
      <div className="col-span-full flex justify-end">
        <Button type="submit" disabled={submitting}>{submitting ? 'Saving…' : 'Register cheque'}</Button>
      </div>
    </form>
  );
}

function ChequeActionPanel({ action, banks, submitting, error, onClose, onSubmit }: {
  action: { kind: 'deposit' | 'clear' | 'bounce' | 'replace'; cheque: ChequeRow };
  banks: BankAccountRow[];
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (path: string, body: Record<string, unknown>) => void;
}): React.JSX.Element {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date());
  const [bankId, setBankId] = useState(banks.find((b) => b.isDefault)?.id ?? banks[0]?.id ?? '');
  const [date, setDate] = useState(today);
  const [reason, setReason] = useState('');
  const [repBank, setRepBank] = useState(action.cheque.chequeBankName);
  const [repNo, setRepNo] = useState('');
  const [repDue, setRepDue] = useState(today);

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (action.kind === 'deposit') onSubmit('deposit', { bankAccountId: bankId, depositDate: date });
        else if (action.kind === 'clear') onSubmit('clear', { bankAccountId: bankId || undefined, clearedDate: date });
        else if (action.kind === 'bounce') onSubmit('bounce', { returnedDate: date, reason });
        else onSubmit('replace', { chequeBankName: repBank, chequeNo: repNo, dueDate: repDue });
      }}
    >
      <div className="flex items-center justify-between">
        <div className="text-sm font-semibold capitalize">
          {action.kind} cheque #{action.cheque.chequeNo} ({formatMoney(action.cheque.amount)} — {action.cheque.payeePayerName})
        </div>
        <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close">
          <X className="h-4 w-4" />
        </Button>
      </div>

      {(action.kind === 'deposit' || action.kind === 'clear') && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="act-bank">Bank account</Label>
            <select
              id="act-bank"
              required={action.kind === 'deposit'}
              value={bankId}
              onChange={(e) => setBankId(e.target.value)}
              className="mt-1 h-9 w-full rounded-md border border-border bg-card px-3 text-sm"
            >
              {banks.map((b) => (
                <option key={b.id} value={b.id}>{b.bankName} — {b.accountNo}</option>
              ))}
            </select>
          </div>
          <div>
            <Label htmlFor="act-date">{action.kind === 'deposit' ? 'Deposit date' : 'Cleared date'}</Label>
            <Input id="act-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
        </div>
      )}

      {action.kind === 'bounce' && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="act-reason">Return / bounce reason</Label>
            <Input id="act-reason" required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Insufficient funds / Refer to drawer" />
          </div>
          <div>
            <Label htmlFor="act-ret-date">Returned date</Label>
            <Input id="act-ret-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
        </div>
      )}

      {action.kind === 'replace' && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <Label htmlFor="rep-no">New cheque number</Label>
            <Input id="rep-no" required value={repNo} onChange={(e) => setRepNo(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="rep-bank">Bank</Label>
            <Input id="rep-bank" required value={repBank} onChange={(e) => setRepBank(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="rep-due">New due date</Label>
            <Input id="rep-due" type="date" required value={repDue} onChange={(e) => setRepDue(e.target.value)} />
          </div>
        </div>
      )}

      {error && <p className="text-xs text-red-500">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button type="submit" disabled={submitting}>{submitting ? 'Processing…' : `Confirm ${action.kind}`}</Button>
      </div>
    </form>
  );
}
