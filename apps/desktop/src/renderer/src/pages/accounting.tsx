import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftRight, CheckCircle2, Lock, Plus, RotateCcw, X } from 'lucide-react';
import { api } from '@/api/client';
import { addMoney, formatMoney } from '@hinton/shared-utils';
import { useAuthStore } from '@/stores/auth-store';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Input, Label, Skeleton } from '@/components/ui';

type Tab = 'accounts' | 'journals' | 'banking' | 'periods';

interface AccountRow {
  id: string;
  code: string;
  name: string;
  type: 'asset' | 'liability' | 'equity' | 'income' | 'expense';
  subtype: string | null;
  isSystem: boolean;
  totalDebit: string;
  totalCredit: string;
  balance: string;
}

interface JournalSummaryRow {
  id: string;
  entryNo: string;
  entryDate: string;
  memo: string;
  sourceType: string;
  status: string;
  totalAmount: string;
  lineCount: number;
  postedByName: string | null;
}

interface JournalDetail extends JournalSummaryRow {
  lines: Array<{
    id: string;
    accountCode: string;
    accountName: string;
    debit: string;
    credit: string;
    memo: string | null;
  }>;
}

interface BankAccountRow {
  id: string;
  bankName: string;
  branchName: string | null;
  accountNo: string;
  accountName: string;
  currency: string;
  openingBalance: string;
  currentBalance: string;
  unreconciledCount: number;
  pendingChequesIn: string;
  pendingChequesOut: string;
  isDefault: boolean;
}

interface BankTxRow {
  id: string;
  occurredOn: string;
  direction: 'in' | 'out';
  amount: string;
  description: string;
  reference: string | null;
  sourceType: string;
  reconciled: boolean;
}

interface PeriodRow {
  id: string;
  name: string;
  startsOn: string;
  endsOn: string;
  status: 'open' | 'closed';
  closedByName: string | null;
  closedAt: string | null;
}

/** Phase 3.1 / 3.5 / 3.6 — Chart of Accounts, Journal Entries, Banking & Financial Periods. */
export function AccountingPage(): React.JSX.Element {
  const [tab, setTab] = useState<Tab>('accounts');
  const { hasPermission } = useAuthStore();
  const canPost = hasPermission('accounting.post');
  const canClose = hasPermission('accounting.period.close');

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-5">
      <div>
        <h1 className="text-xl font-semibold">Accounting &amp; Banking</h1>
        <p className="text-sm text-muted">
          Double-entry general ledger, bank accounts &amp; reconciliation, cash transfers and period closing
        </p>
      </div>

      <div className="flex flex-wrap gap-1 border-b border-border pb-2">
        {(
          [
            ['accounts', 'Chart of Accounts'],
            ['journals', 'Journal Entries'],
            ['banking', 'Banking & Transfers'],
            ['periods', 'Financial Periods'],
          ] as const
        ).map(([key, label]) => (
          <Button
            key={key}
            size="sm"
            variant={tab === key ? 'default' : 'ghost'}
            onClick={() => setTab(key)}
          >
            {label}
          </Button>
        ))}
      </div>

      {tab === 'accounts' && <AccountsTab canPost={canPost} />}
      {tab === 'journals' && <JournalsTab canPost={canPost} />}
      {tab === 'banking' && <BankingTab canPost={canPost} />}
      {tab === 'periods' && <PeriodsTab canClose={canClose} />}
    </div>
  );
}

/* ==================== Chart of Accounts ==================== */
function AccountsTab({ canPost }: { canPost: boolean }): React.JSX.Element {
  const [typeFilter, setTypeFilter] = useState('');
  const [showNew, setShowNew] = useState(false);
  const queryClient = useQueryClient();

  const q = useQuery({
    queryKey: ['accounting', 'accounts', typeFilter],
    queryFn: () => api<AccountRow[]>(`/accounting/accounts${typeFilter ? `?type=${typeFilter}` : ''}`),
  });

  const createMut = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/accounting/accounts', { method: 'POST', body }),
    onSuccess: () => {
      setShowNew(false);
      void queryClient.invalidateQueries({ queryKey: ['accounting', 'accounts'] });
    },
  });

  const [form, setForm] = useState({ code: '', name: '', type: 'expense', subtype: 'operating_expense' });
  const rows = q.data?.data ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <select
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value)}
          className="h-9 rounded-md border border-border bg-card px-3 text-sm"
          aria-label="Filter account type"
        >
          <option value="">All account types</option>
          <option value="asset">Assets (1xxx)</option>
          <option value="liability">Liabilities (2xxx)</option>
          <option value="equity">Equity (3xxx)</option>
          <option value="income">Income (4xxx)</option>
          <option value="expense">Expenses &amp; COGS (5xxx–6xxx)</option>
        </select>
        {canPost && (
          <Button size="sm" onClick={() => setShowNew((v) => !v)}>
            {showNew ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
            {showNew ? 'Cancel' : 'New account'}
          </Button>
        )}
      </div>

      {showNew && (
        <Card className="p-4">
          <form
            className="grid grid-cols-1 gap-3 sm:grid-cols-4"
            onSubmit={(e) => {
              e.preventDefault();
              createMut.mutate({ code: form.code.toUpperCase(), name: form.name, type: form.type, subtype: form.subtype || undefined });
            }}
          >
            <div>
              <Label htmlFor="acct-code">Code</Label>
              <Input id="acct-code" required value={form.code} onChange={(e) => setForm((f) => ({ ...f, code: e.target.value }))} placeholder="6800" />
            </div>
            <div className="sm:col-span-2">
              <Label htmlFor="acct-name">Account name</Label>
              <Input id="acct-name" required value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="e.g. Security Services" />
            </div>
            <div>
              <Label htmlFor="acct-type">Type</Label>
              <select
                id="acct-type"
                value={form.type}
                onChange={(e) => setForm((f) => ({ ...f, type: e.target.value }))}
                className="mt-1 h-9 w-full rounded-md border border-border bg-card px-3 text-sm"
              >
                <option value="asset">Asset</option>
                <option value="liability">Liability</option>
                <option value="equity">Equity</option>
                <option value="income">Income</option>
                <option value="expense">Expense</option>
              </select>
            </div>
            {createMut.error && <p className="col-span-full text-xs text-red-500">{(createMut.error as Error).message}</p>}
            <div className="col-span-full flex justify-end">
              <Button type="submit" disabled={createMut.isPending}>Create account</Button>
            </div>
          </form>
        </Card>
      )}

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">Code</th>
                <th className="px-4 py-2 font-medium">Account</th>
                <th className="px-4 py-2 font-medium">Type</th>
                <th className="px-4 py-2 text-right font-medium">Debits</th>
                <th className="px-4 py-2 text-right font-medium">Credits</th>
                <th className="px-4 py-2 text-right font-medium">Balance</th>
              </tr>
            </thead>
            <tbody>
              {q.isLoading && <tr><td colSpan={6} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td></tr>}
              {rows.map((a) => (
                <tr key={a.id} className="border-b border-border/60 hover:bg-background/50">
                  <td className="px-4 py-2 font-mono text-xs">{a.code}</td>
                  <td className="px-4 py-2 font-medium">
                    {a.name}
                    {a.isSystem && <span className="ml-1.5 text-[10px] text-muted">system</span>}
                  </td>
                  <td className="px-4 py-2"><Badge className="capitalize">{a.type}</Badge></td>
                  <td className="px-4 py-2 text-right text-muted">{formatMoney(a.totalDebit)}</td>
                  <td className="px-4 py-2 text-right text-muted">{formatMoney(a.totalCredit)}</td>
                  <td className="px-4 py-2 text-right font-medium">{formatMoney(a.balance)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

/* ==================== Journal Entries ==================== */
function JournalsTab({ canPost }: { canPost: boolean }): React.JSX.Element {
  const [sourceType, setSourceType] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showNew, setShowNew] = useState(false);
  const queryClient = useQueryClient();

  const q = useQuery({
    queryKey: ['accounting', 'journals', sourceType],
    queryFn: () => {
      const qs = new URLSearchParams({ pageSize: '50' });
      if (sourceType) qs.set('sourceType', sourceType);
      return api<JournalSummaryRow[]>(`/accounting/journals?${qs.toString()}`);
    },
  });

  const detailQ = useQuery({
    queryKey: ['accounting', 'journal', expandedId],
    queryFn: () => api<JournalDetail>(`/accounting/journals/${expandedId}`),
    enabled: Boolean(expandedId),
  });

  const accountsQ = useQuery({
    queryKey: ['accounting', 'accounts'],
    queryFn: () => api<AccountRow[]>('/accounting/accounts'),
    enabled: showNew,
  });

  const reverseMut = useMutation({
    mutationFn: (id: string) =>
      api(`/accounting/journals/${id}/reverse`, { method: 'POST', body: { reason: 'Manual accounting reversal' } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['accounting'] });
    },
  });

  const createMut = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/accounting/journals', { method: 'POST', body }),
    onSuccess: () => {
      setShowNew(false);
      void queryClient.invalidateQueries({ queryKey: ['accounting'] });
    },
  });

  const rows = q.data?.data ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <select
          value={sourceType}
          onChange={(e) => setSourceType(e.target.value)}
          className="h-9 rounded-md border border-border bg-card px-3 text-sm"
          aria-label="Filter source"
        >
          <option value="">All sources</option>
          <option value="sale">Sales</option>
          <option value="sale_return">Sales returns</option>
          <option value="sale_void">Sale voids</option>
          <option value="customer_payment">Customer receipts</option>
          <option value="grn">GRNs</option>
          <option value="purchase_invoice">Supplier bills</option>
          <option value="supplier_payment">Supplier payments</option>
          <option value="cheque_clear">Cheque clears</option>
          <option value="cheque_bounce">Cheque bounces</option>
          <option value="expense">Expenses</option>
          <option value="bank_transfer">Bank transfers</option>
          <option value="manual">Manual entries</option>
        </select>
        {canPost && (
          <Button size="sm" onClick={() => setShowNew((v) => !v)}>
            {showNew ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
            {showNew ? 'Cancel' : 'Manual journal entry'}
          </Button>
        )}
      </div>

      {showNew && (
        <Card className="p-4">
          <ManualJournalForm
            accounts={accountsQ.data?.data ?? []}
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
                <th className="px-4 py-2 font-medium">Entry # / Date</th>
                <th className="px-4 py-2 font-medium">Source</th>
                <th className="px-4 py-2 font-medium">Memo</th>
                <th className="px-4 py-2 text-right font-medium">Amount</th>
                <th className="px-4 py-2 font-medium">Status</th>
                <th className="px-4 py-2 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {q.isLoading && <tr><td colSpan={6} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td></tr>}
              {rows.map((je) => (
                <>
                  <tr
                    key={je.id}
                    className="cursor-pointer border-b border-border/60 hover:bg-background/50"
                    onClick={() => setExpandedId((id) => (id === je.id ? null : je.id))}
                  >
                    <td className="px-4 py-2">
                      <div className="font-mono text-xs font-medium">{je.entryNo}</div>
                      <div className="text-xs text-muted">{je.entryDate.slice(0, 10)}</div>
                    </td>
                    <td className="px-4 py-2"><Badge>{je.sourceType.replace('_', ' ')}</Badge></td>
                    <td className="px-4 py-2">{je.memo}</td>
                    <td className="px-4 py-2 text-right font-medium">{formatMoney(je.totalAmount)}</td>
                    <td className="px-4 py-2">
                      <Badge className={je.status === 'reversed' ? 'border-amber-300 text-amber-600' : 'border-emerald-300 text-emerald-600'}>
                        {je.status}
                      </Badge>
                    </td>
                    <td className="px-4 py-2 text-right" onClick={(e) => e.stopPropagation()}>
                      {canPost && je.status === 'posted' && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => reverseMut.mutate(je.id)}
                          disabled={reverseMut.isPending}
                          title="Post reversing journal entry"
                        >
                          <RotateCcw className="h-3.5 w-3.5" /> Reverse
                        </Button>
                      )}
                    </td>
                  </tr>
                  {expandedId === je.id && (
                    <tr key={`${je.id}-detail`} className="bg-background/40">
                      <td colSpan={6} className="px-6 py-3">
                        {detailQ.isLoading ? (
                          <Skeleton className="h-10 w-full" />
                        ) : (
                          <table className="w-full text-xs">
                            <thead>
                              <tr className="border-b border-border text-muted">
                                <th className="py-1 text-left">Account</th>
                                <th className="py-1 text-right">Debit</th>
                                <th className="py-1 text-right">Credit</th>
                              </tr>
                            </thead>
                            <tbody>
                              {(detailQ.data?.data.lines ?? []).map((l) => (
                                <tr key={l.id} className="border-b border-border/40">
                                  <td className="py-1">
                                    <span className="font-mono text-muted">{l.accountCode}</span> {l.accountName}
                                  </td>
                                  <td className="py-1 text-right">{Number(l.debit) > 0 ? formatMoney(l.debit) : '—'}</td>
                                  <td className="py-1 text-right">{Number(l.credit) > 0 ? formatMoney(l.credit) : '—'}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                      </td>
                    </tr>
                  )}
                </>
              ))}
              {!q.isLoading && rows.length === 0 && (
                <tr><td colSpan={6} className="px-4 py-8 text-center text-muted">No journal entries yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

function ManualJournalForm({ accounts, submitting, error, onSubmit }: {
  accounts: AccountRow[];
  submitting: boolean;
  error: string | null;
  onSubmit: (body: Record<string, unknown>) => void;
}): React.JSX.Element {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date());
  const [entryDate, setEntryDate] = useState(today);
  const [memo, setMemo] = useState('');
  const [lines, setLines] = useState([
    { accountId: '', debit: '', credit: '' },
    { accountId: '', debit: '', credit: '' },
  ]);

  const totalDebit = lines.reduce((acc, l) => addMoney(acc, l.debit || '0.00'), '0.00');
  const totalCredit = lines.reduce((acc, l) => addMoney(acc, l.credit || '0.00'), '0.00');
  const isBalanced = totalDebit === totalCredit && Number(totalDebit) > 0;

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({
          entryDate,
          memo,
          lines: lines.map((l) => ({
            accountId: l.accountId,
            debit: l.debit || '0.00',
            credit: l.credit || '0.00',
          })),
        });
      }}
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div>
          <Label htmlFor="je-date">Entry date</Label>
          <Input id="je-date" type="date" value={entryDate} onChange={(e) => setEntryDate(e.target.value)} />
        </div>
        <div className="sm:col-span-2">
          <Label htmlFor="je-memo">Memo / Narration</Label>
          <Input id="je-memo" required minLength={3} value={memo} onChange={(e) => setMemo(e.target.value)} placeholder="e.g. Owner capital injection" />
        </div>
      </div>

      <div className="flex flex-col gap-2">
        {lines.map((l, idx) => (
          <div key={idx} className="grid grid-cols-12 gap-2">
            <select
              required
              value={l.accountId}
              onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, accountId: e.target.value } : x)))}
              className="col-span-6 h-9 rounded-md border border-border bg-card px-2 text-sm"
            >
              <option value="">Select account…</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>)}
            </select>
            <Input
              className="col-span-3"
              placeholder="Debit"
              value={l.debit}
              onChange={(e) => {
                const v = e.target.value.replace(/[^\d.]/g, '');
                setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, debit: v, credit: v ? '' : x.credit } : x)));
              }}
            />
            <Input
              className="col-span-3"
              placeholder="Credit"
              value={l.credit}
              onChange={(e) => {
                const v = e.target.value.replace(/[^\d.]/g, '');
                setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, credit: v, debit: v ? '' : x.debit } : x)));
              }}
            />
          </div>
        ))}
      </div>

      <div className="flex items-center justify-between text-xs">
        <Button type="button" size="sm" variant="outline" onClick={() => setLines((p) => [...p, { accountId: '', debit: '', credit: '' }])}>
          + Add line
        </Button>
        <div className="flex items-center gap-4">
          <span>DR: <strong>{formatMoney(totalDebit)}</strong></span>
          <span>CR: <strong>{formatMoney(totalCredit)}</strong></span>
          <Badge className={isBalanced ? 'border-emerald-300 text-emerald-600' : 'border-red-300 text-red-600'}>
            {isBalanced ? 'Balanced' : 'Unbalanced'}
          </Badge>
        </div>
      </div>

      {error && <p className="text-xs text-red-500">{error}</p>}
      <div className="flex justify-end">
        <Button type="submit" disabled={submitting || !isBalanced}>{submitting ? 'Posting…' : 'Post journal entry'}</Button>
      </div>
    </form>
  );
}

/* ==================== Banking & Transfers ==================== */
function BankingTab({ canPost }: { canPost: boolean }): React.JSX.Element {
  const queryClient = useQueryClient();
  const [selectedBankId, setSelectedBankId] = useState<string | null>(null);
  const [showAddBank, setShowAddBank] = useState(false);
  const [showTransfer, setShowTransfer] = useState(false);

  const banksQ = useQuery({
    queryKey: ['banking', 'accounts'],
    queryFn: () => api<BankAccountRow[]>('/banking/accounts'),
  });
  const banks = banksQ.data?.data ?? [];
  const activeBankId = selectedBankId ?? banks[0]?.id ?? null;

  const txQ = useQuery({
    queryKey: ['banking', 'tx', activeBankId],
    queryFn: () => api<BankTxRow[]>(`/banking/accounts/${activeBankId}/transactions?pageSize=50`),
    enabled: Boolean(activeBankId),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['banking'] });
    void queryClient.invalidateQueries({ queryKey: ['accounting'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
  };

  const addBankMut = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/banking/accounts', { method: 'POST', body }),
    onSuccess: () => { setShowAddBank(false); invalidate(); },
  });

  const transferMut = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/banking/transfers', { method: 'POST', body }),
    onSuccess: () => { setShowTransfer(false); invalidate(); },
  });

  const reconcileMut = useMutation({
    mutationFn: ({ id, reconciled }: { id: string; reconciled: boolean }) =>
      api(`/banking/transactions/${id}/reconcile`, { method: 'POST', body: { reconciled } }),
    onSuccess: invalidate,
  });

  const [bankForm, setBankForm] = useState({ bankName: '', branchName: '', accountNo: '', accountName: '', openingBalance: '0.00' });
  const [txForm, setTxForm] = useState({ kind: 'cash_to_bank', fromBankAccountId: '', toBankAccountId: '', amount: '', description: '' });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {canPost && (
          <>
            <Button size="sm" variant="outline" onClick={() => { setShowTransfer((v) => !v); setShowAddBank(false); }}>
              <ArrowLeftRight className="h-4 w-4" /> Cash / Bank transfer
            </Button>
            <Button size="sm" onClick={() => { setShowAddBank((v) => !v); setShowTransfer(false); }}>
              <Plus className="h-4 w-4" /> Add bank account
            </Button>
          </>
        )}
      </div>

      {showAddBank && (
        <Card className="p-4">
          <form
            className="grid grid-cols-1 gap-3 sm:grid-cols-3"
            onSubmit={(e) => {
              e.preventDefault();
              addBankMut.mutate(bankForm);
            }}
          >
            <div>
              <Label htmlFor="ba-bank">Bank name</Label>
              <Input id="ba-bank" required value={bankForm.bankName} onChange={(e) => setBankForm((f) => ({ ...f, bankName: e.target.value }))} placeholder="Sampath Bank" />
            </div>
            <div>
              <Label htmlFor="ba-br">Branch</Label>
              <Input id="ba-br" value={bankForm.branchName} onChange={(e) => setBankForm((f) => ({ ...f, branchName: e.target.value }))} placeholder="Panadura" />
            </div>
            <div>
              <Label htmlFor="ba-no">Account number</Label>
              <Input id="ba-no" required value={bankForm.accountNo} onChange={(e) => setBankForm((f) => ({ ...f, accountNo: e.target.value }))} />
            </div>
            <div className="sm:col-span-2">
              <Label htmlFor="ba-name">Account holder name</Label>
              <Input id="ba-name" required value={bankForm.accountName} onChange={(e) => setBankForm((f) => ({ ...f, accountName: e.target.value }))} />
            </div>
            <div>
              <Label htmlFor="ba-open">Opening balance (LKR)</Label>
              <Input id="ba-open" value={bankForm.openingBalance} onChange={(e) => setBankForm((f) => ({ ...f, openingBalance: e.target.value.replace(/[^\d.]/g, '') }))} />
            </div>
            {addBankMut.error && <p className="col-span-full text-xs text-red-500">{(addBankMut.error as Error).message}</p>}
            <div className="col-span-full flex justify-end">
              <Button type="submit" disabled={addBankMut.isPending}>Save bank account</Button>
            </div>
          </form>
        </Card>
      )}

      {showTransfer && (
        <Card className="p-4">
          <form
            className="grid grid-cols-1 gap-3 sm:grid-cols-4"
            onSubmit={(e) => {
              e.preventDefault();
              transferMut.mutate({
                kind: txForm.kind,
                fromBankAccountId: txForm.kind !== 'cash_to_bank' ? (txForm.fromBankAccountId || banks[0]?.id) : undefined,
                toBankAccountId: txForm.kind !== 'bank_to_cash' ? (txForm.toBankAccountId || banks[0]?.id) : undefined,
                amount: txForm.amount,
                description: txForm.description || undefined,
              });
            }}
          >
            <div>
              <Label htmlFor="tr-kind">Transfer type</Label>
              <select
                id="tr-kind"
                value={txForm.kind}
                onChange={(e) => setTxForm((f) => ({ ...f, kind: e.target.value }))}
                className="mt-1 h-9 w-full rounded-md border border-border bg-card px-3 text-sm"
              >
                <option value="cash_to_bank">Cash deposit → Bank</option>
                <option value="bank_to_cash">Bank withdrawal → Cash</option>
                <option value="bank_to_bank">Bank → Bank transfer</option>
              </select>
            </div>
            {txForm.kind !== 'cash_to_bank' && (
              <div>
                <Label htmlFor="tr-from">From bank</Label>
                <select
                  id="tr-from"
                  value={txForm.fromBankAccountId || banks[0]?.id || ''}
                  onChange={(e) => setTxForm((f) => ({ ...f, fromBankAccountId: e.target.value }))}
                  className="mt-1 h-9 w-full rounded-md border border-border bg-card px-3 text-sm"
                >
                  {banks.map((b) => <option key={b.id} value={b.id}>{b.bankName} ({b.accountNo})</option>)}
                </select>
              </div>
            )}
            {txForm.kind !== 'bank_to_cash' && (
              <div>
                <Label htmlFor="tr-to">To bank</Label>
                <select
                  id="tr-to"
                  value={txForm.toBankAccountId || banks[0]?.id || ''}
                  onChange={(e) => setTxForm((f) => ({ ...f, toBankAccountId: e.target.value }))}
                  className="mt-1 h-9 w-full rounded-md border border-border bg-card px-3 text-sm"
                >
                  {banks.map((b) => <option key={b.id} value={b.id}>{b.bankName} ({b.accountNo})</option>)}
                </select>
              </div>
            )}
            <div>
              <Label htmlFor="tr-amt">Amount (LKR)</Label>
              <Input id="tr-amt" required value={txForm.amount} onChange={(e) => setTxForm((f) => ({ ...f, amount: e.target.value.replace(/[^\d.]/g, '') }))} placeholder="100000.00" />
            </div>
            <div className="sm:col-span-3">
              <Label htmlFor="tr-desc">Description</Label>
              <Input id="tr-desc" value={txForm.description} onChange={(e) => setTxForm((f) => ({ ...f, description: e.target.value }))} placeholder="e.g. Daily cash counter deposit" />
            </div>
            {transferMut.error && <p className="col-span-full text-xs text-red-500">{(transferMut.error as Error).message}</p>}
            <div className="flex items-end justify-end">
              <Button type="submit" disabled={transferMut.isPending}>Post transfer</Button>
            </div>
          </form>
        </Card>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {banks.map((b) => (
          <Card
            key={b.id}
            className={`cursor-pointer transition-colors ${activeBankId === b.id ? 'border-primary' : ''}`}
            onClick={() => setSelectedBankId(b.id)}
          >
            <CardHeader>
              <div className="flex items-center justify-between">
                <CardTitle className="text-sm">{b.bankName}</CardTitle>
                {b.isDefault && <Badge>Default</Badge>}
              </div>
              <div className="font-mono text-xs text-muted">{b.accountNo} {b.branchName ? `· ${b.branchName}` : ''}</div>
            </CardHeader>
            <CardContent>
              <div className="text-xl font-semibold">{formatMoney(b.currentBalance)}</div>
              <div className="mt-1 text-xs text-muted">
                {b.unreconciledCount} unreconciled · PDC in: {formatMoney(b.pendingChequesIn)} / out: {formatMoney(b.pendingChequesOut)}
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      {activeBankId && (
        <Card>
          <div className="border-b border-border px-4 py-2.5 text-sm font-medium">
            Bank ledger &amp; statement reconciliation
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted">
                  <th className="px-4 py-2 font-medium">Date</th>
                  <th className="px-4 py-2 font-medium">Description</th>
                  <th className="px-4 py-2 font-medium">Source</th>
                  <th className="px-4 py-2 text-right font-medium">In / Out</th>
                  <th className="px-4 py-2 text-right font-medium">Reconciled</th>
                </tr>
              </thead>
              <tbody>
                {txQ.isLoading && <tr><td colSpan={5} className="px-4 py-6"><Skeleton className="h-5 w-full" /></td></tr>}
                {(txQ.data?.data ?? []).map((t) => (
                  <tr key={t.id} className="border-b border-border/60">
                    <td className="px-4 py-2 font-mono text-xs">{t.occurredOn.slice(0, 10)}</td>
                    <td className="px-4 py-2">
                      <div>{t.description}</div>
                      {t.reference && <div className="text-xs text-muted">Ref: {t.reference}</div>}
                    </td>
                    <td className="px-4 py-2"><Badge>{t.sourceType.replace('_', ' ')}</Badge></td>
                    <td className={`px-4 py-2 text-right font-medium ${t.direction === 'in' ? 'text-emerald-600' : 'text-red-600'}`}>
                      {t.direction === 'in' ? '+' : '−'}{formatMoney(t.amount)}
                    </td>
                    <td className="px-4 py-2 text-right">
                      {canPost ? (
                        <Button
                          size="sm"
                          variant={t.reconciled ? 'outline' : 'ghost'}
                          onClick={() => reconcileMut.mutate({ id: t.id, reconciled: !t.reconciled })}
                        >
                          <CheckCircle2 className={`h-4 w-4 ${t.reconciled ? 'text-emerald-600' : 'text-muted'}`} />
                          {t.reconciled ? 'Reconciled' : 'Mark'}
                        </Button>
                      ) : (
                        <Badge>{t.reconciled ? 'Yes' : 'No'}</Badge>
                      )}
                    </td>
                  </tr>
                ))}
                {!txQ.isLoading && (txQ.data?.data ?? []).length === 0 && (
                  <tr><td colSpan={5} className="px-4 py-8 text-center text-muted">No bank transactions recorded yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}

/* ==================== Financial Periods ==================== */
function PeriodsTab({ canClose }: { canClose: boolean }): React.JSX.Element {
  const queryClient = useQueryClient();
  const [showNew, setShowNew] = useState(false);
  const [form, setForm] = useState({ name: '', startsOn: '', endsOn: '' });

  const q = useQuery({
    queryKey: ['accounting', 'periods'],
    queryFn: () => api<PeriodRow[]>('/accounting/periods'),
  });

  const createMut = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/accounting/periods', { method: 'POST', body }),
    onSuccess: () => {
      setShowNew(false);
      void queryClient.invalidateQueries({ queryKey: ['accounting', 'periods'] });
    },
  });

  const closeMut = useMutation({
    mutationFn: (id: string) => api(`/accounting/periods/${id}/close`, { method: 'POST', body: {} }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['accounting', 'periods'] }),
  });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex justify-end">
        {canClose && (
          <Button size="sm" onClick={() => setShowNew((v) => !v)}>
            <Plus className="h-4 w-4" /> New financial period
          </Button>
        )}
      </div>

      {showNew && (
        <Card className="p-4">
          <form
            className="grid grid-cols-1 gap-3 sm:grid-cols-3"
            onSubmit={(e) => {
              e.preventDefault();
              createMut.mutate(form);
            }}
          >
            <div>
              <Label htmlFor="fp-name">Period name</Label>
              <Input id="fp-name" required value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="e.g. 2026-Q4" />
            </div>
            <div>
              <Label htmlFor="fp-start">Starts on</Label>
              <Input id="fp-start" type="date" required value={form.startsOn} onChange={(e) => setForm((f) => ({ ...f, startsOn: e.target.value }))} />
            </div>
            <div>
              <Label htmlFor="fp-end">Ends on</Label>
              <Input id="fp-end" type="date" required value={form.endsOn} onChange={(e) => setForm((f) => ({ ...f, endsOn: e.target.value }))} />
            </div>
            {createMut.error && <p className="col-span-full text-xs text-red-500">{(createMut.error as Error).message}</p>}
            <div className="col-span-full flex justify-end">
              <Button type="submit" disabled={createMut.isPending}>Create period</Button>
            </div>
          </form>
        </Card>
      )}

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">Period</th>
                <th className="px-4 py-2 font-medium">Date range</th>
                <th className="px-4 py-2 font-medium">Status</th>
                <th className="px-4 py-2 text-right font-medium">Action</th>
              </tr>
            </thead>
            <tbody>
              {(q.data?.data ?? []).map((p) => (
                <tr key={p.id} className="border-b border-border/60">
                  <td className="px-4 py-2 font-medium">{p.name}</td>
                  <td className="px-4 py-2 font-mono text-xs">{p.startsOn.slice(0, 10)} → {p.endsOn.slice(0, 10)}</td>
                  <td className="px-4 py-2">
                    <Badge className={p.status === 'closed' ? 'border-amber-300 text-amber-600' : 'border-emerald-300 text-emerald-600'}>
                      {p.status}
                    </Badge>
                  </td>
                  <td className="px-4 py-2 text-right">
                    {p.status === 'open' && canClose ? (
                      <Button size="sm" variant="outline" onClick={() => closeMut.mutate(p.id)} disabled={closeMut.isPending}>
                        <Lock className="h-3.5 w-3.5" /> Close period
                      </Button>
                    ) : (
                      <span className="text-xs text-muted">{p.closedByName ? `Closed by ${p.closedByName}` : ''}</span>
                    )}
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
