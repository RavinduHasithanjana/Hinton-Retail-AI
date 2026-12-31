import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/api/client';
import { formatMoney } from '@hinton/shared-utils';
import { useAuthStore } from '@/stores/auth-store';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Input, Label, Skeleton } from '@/components/ui';

type ReportTab = 'pnl' | 'balance_sheet' | 'trial_balance' | 'cash_flow' | 'ageing';

interface PnlData {
  from: string;
  to: string;
  income: Array<{ code: string; name: string; amount: string }>;
  cogs: Array<{ code: string; name: string; amount: string }>;
  operatingExpenses: Array<{ code: string; name: string; amount: string }>;
  totalRevenue: string;
  totalCogs: string;
  grossProfit: string;
  grossMarginPct: number;
  totalOperatingExpenses: string;
  netProfit: string;
  netMarginPct: number;
}

interface BalanceSheetData {
  asOf: string;
  assets: Array<{ code: string; name: string; balance: string }>;
  liabilities: Array<{ code: string; name: string; balance: string }>;
  equity: Array<{ code: string; name: string; balance: string }>;
  totalAssets: string;
  totalLiabilities: string;
  totalEquity: string;
  totalLiabilitiesAndEquity: string;
  isBalanced: boolean;
}

interface TrialBalanceData {
  asOf: string;
  lines: Array<{
    accountId: string;
    code: string;
    name: string;
    type: string;
    closingDebit: string;
    closingCredit: string;
  }>;
  totalDebit: string;
  totalCredit: string;
  isBalanced: boolean;
}

interface CashFlowData {
  from: string;
  to: string;
  openingCash: string;
  totalInflows: string;
  totalOutflows: string;
  netChange: string;
  closingCash: string;
  breakdown: Array<{ sourceType: string; inflows: string; outflows: string; net: string }>;
}

interface AgeingData {
  type: 'customers' | 'suppliers';
  asOf: string;
  rows: Array<{
    entityId: string;
    code: string;
    name: string;
    openInvoices: number;
    bucketCurrent: string;
    bucketThirty: string;
    bucketSixty: string;
    bucketNinety: string;
    bucketOverNinety: string;
    totalDue: string;
  }>;
  totals: {
    bucketCurrent: string;
    bucketThirty: string;
    bucketSixty: string;
    bucketNinety: string;
    bucketOverNinety: string;
    totalDue: string;
  };
}

/** Phase 3.6 — Financial Statements & Credit Ageing Reports (real GL data only). */
export function ReportsPage(): React.JSX.Element {
  const { hasPermission } = useAuthStore();
  const canFinancial = hasPermission('reports.financial.view');
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date());
  const firstOfMonth = `${today.slice(0, 7)}-01`;

  const [tab, setTab] = useState<ReportTab>('pnl');
  const [from, setFrom] = useState(firstOfMonth);
  const [to, setTo] = useState(today);
  const [asOf, setAsOf] = useState(today);
  const [ageingType, setAgeingType] = useState<'customers' | 'suppliers'>('customers');

  if (!canFinancial) {
    return (
      <div className="mx-auto max-w-3xl">
        <Card className="p-6 text-center">
          <h1 className="text-lg font-semibold">Financial Reports</h1>
          <p className="mt-2 text-sm text-muted">
            Your role does not include <code className="rounded bg-border/50 px-1">reports.financial.view</code>.
          </p>
        </Card>
      </div>
    );
  }

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-5">
      <div>
        <h1 className="text-xl font-semibold">Financial Reports</h1>
        <p className="text-sm text-muted">
          Live general-ledger statements: Profit &amp; Loss, Balance Sheet, Trial Balance, Cash Flow and Credit Ageing
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-2">
        <div className="flex flex-wrap gap-1">
          {(
            [
              ['pnl', 'Profit & Loss'],
              ['balance_sheet', 'Balance Sheet'],
              ['trial_balance', 'Trial Balance'],
              ['cash_flow', 'Cash Flow'],
              ['ageing', 'Credit Ageing'],
            ] as const
          ).map(([key, label]) => (
            <Button key={key} size="sm" variant={tab === key ? 'default' : 'ghost'} onClick={() => setTab(key)}>
              {label}
            </Button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          {(tab === 'pnl' || tab === 'cash_flow') && (
            <>
              <Label htmlFor="rep-from">From</Label>
              <Input id="rep-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="h-8 w-36" />
              <Label htmlFor="rep-to">To</Label>
              <Input id="rep-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} className="h-8 w-36" />
            </>
          )}
          {(tab === 'balance_sheet' || tab === 'trial_balance' || tab === 'ageing') && (
            <>
              <Label htmlFor="rep-asof">As of</Label>
              <Input id="rep-asof" type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} className="h-8 w-36" />
            </>
          )}
          {tab === 'ageing' && (
            <select
              value={ageingType}
              onChange={(e) => setAgeingType(e.target.value as 'customers' | 'suppliers')}
              className="h-8 rounded-md border border-border bg-card px-2 text-xs"
              aria-label="Ageing ledger"
            >
              <option value="customers">Customer Receivables (AR)</option>
              <option value="suppliers">Supplier Payables (AP)</option>
            </select>
          )}
        </div>
      </div>

      {tab === 'pnl' && <ProfitLossView from={from} to={to} />}
      {tab === 'balance_sheet' && <BalanceSheetView asOf={asOf} />}
      {tab === 'trial_balance' && <TrialBalanceView asOf={asOf} />}
      {tab === 'cash_flow' && <CashFlowView from={from} to={to} />}
      {tab === 'ageing' && <AgeingView type={ageingType} asOf={asOf} />}
    </div>
  );
}

function ProfitLossView({ from, to }: { from: string; to: string }): React.JSX.Element {
  const q = useQuery({
    queryKey: ['reports', 'pnl', from, to],
    queryFn: () => api<PnlData>(`/reports/profit-loss?from=${from}&to=${to}`),
  });
  const d = q.data?.data;
  if (q.isLoading) return <Skeleton className="h-64 w-full" />;
  if (!d) return <p className="text-sm text-muted">Unable to load statement.</p>;

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
        <SummaryCard label="Total Revenue" value={formatMoney(d.totalRevenue)} />
        <SummaryCard label="Cost of Goods Sold" value={formatMoney(d.totalCogs)} />
        <SummaryCard label={`Gross Profit (${d.grossMarginPct}%)`} value={formatMoney(d.grossProfit)} tone="emerald" />
        <SummaryCard
          label={`Net Profit (${d.netMarginPct}%)`}
          value={formatMoney(d.netProfit)}
          tone={Number(d.netProfit) >= 0 ? 'emerald' : 'red'}
        />
      </div>

      <Card className="p-4">
        <SectionTable title="Revenue" rows={d.income.map((r) => ({ ...r, val: r.amount }))} totalLabel="Net Revenue" total={d.totalRevenue} />
        <SectionTable title="Cost of Goods Sold (COGS)" rows={d.cogs.map((r) => ({ ...r, val: r.amount }))} totalLabel="Total COGS" total={d.totalCogs} />
        <div className="my-3 flex justify-between border-y border-border py-2 text-sm font-semibold">
          <span>Gross Profit ({d.grossMarginPct}%)</span>
          <span>{formatMoney(d.grossProfit)}</span>
        </div>
        <SectionTable title="Operating Expenses" rows={d.operatingExpenses.map((r) => ({ ...r, val: r.amount }))} totalLabel="Total Operating Expenses" total={d.totalOperatingExpenses} />
        <div className="mt-3 flex justify-between border-t-2 border-border pt-3 text-base font-bold">
          <span>Net Profit / (Loss) ({d.netMarginPct}%)</span>
          <span className={Number(d.netProfit) >= 0 ? 'text-emerald-600' : 'text-red-600'}>{formatMoney(d.netProfit)}</span>
        </div>
      </Card>
    </div>
  );
}

function BalanceSheetView({ asOf }: { asOf: string }): React.JSX.Element {
  const q = useQuery({
    queryKey: ['reports', 'balance-sheet', asOf],
    queryFn: () => api<BalanceSheetData>(`/reports/balance-sheet?asOf=${asOf}`),
  });
  const d = q.data?.data;
  if (q.isLoading) return <Skeleton className="h-64 w-full" />;
  if (!d) return <p className="text-sm text-muted">Unable to load balance sheet.</p>;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <div className="text-sm text-muted">Statement of Financial Position as of {d.asOf}</div>
        <Badge className={d.isBalanced ? 'border-emerald-300 text-emerald-600' : 'border-red-300 text-red-600'}>
          {d.isBalanced ? 'Balanced (Assets = Liabilities + Equity)' : 'Out of balance'}
        </Badge>
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card className="p-4">
          <SectionTable title="Assets" rows={d.assets.map((r) => ({ ...r, val: r.balance }))} totalLabel="Total Assets" total={d.totalAssets} />
        </Card>
        <Card className="p-4">
          <SectionTable title="Liabilities" rows={d.liabilities.map((r) => ({ ...r, val: r.balance }))} totalLabel="Total Liabilities" total={d.totalLiabilities} />
          <SectionTable title="Equity" rows={d.equity.map((r) => ({ ...r, val: r.balance }))} totalLabel="Total Equity" total={d.totalEquity} />
          <div className="mt-3 flex justify-between border-t-2 border-border pt-3 text-sm font-bold">
            <span>Total Liabilities &amp; Equity</span>
            <span>{formatMoney(d.totalLiabilitiesAndEquity)}</span>
          </div>
        </Card>
      </div>
    </div>
  );
}

function TrialBalanceView({ asOf }: { asOf: string }): React.JSX.Element {
  const q = useQuery({
    queryKey: ['reports', 'trial-balance', asOf],
    queryFn: () => api<TrialBalanceData>(`/reports/trial-balance?asOf=${asOf}`),
  });
  const d = q.data?.data;
  if (q.isLoading) return <Skeleton className="h-64 w-full" />;
  if (!d) return <p className="text-sm text-muted">Unable to load trial balance.</p>;

  return (
    <Card>
      <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
        <span className="text-sm font-medium">Trial Balance as of {d.asOf}</span>
        <Badge className={d.isBalanced ? 'border-emerald-300 text-emerald-600' : 'border-red-300 text-red-600'}>
          {d.isBalanced ? 'Balanced' : 'Unbalanced'}
        </Badge>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-muted">
              <th className="px-4 py-2 font-medium">Code</th>
              <th className="px-4 py-2 font-medium">Account</th>
              <th className="px-4 py-2 font-medium">Type</th>
              <th className="px-4 py-2 text-right font-medium">Debit</th>
              <th className="px-4 py-2 text-right font-medium">Credit</th>
            </tr>
          </thead>
          <tbody>
            {d.lines.map((l) => (
              <tr key={l.accountId} className="border-b border-border/60">
                <td className="px-4 py-2 font-mono text-xs">{l.code}</td>
                <td className="px-4 py-2 font-medium">{l.name}</td>
                <td className="px-4 py-2 capitalize text-muted">{l.type}</td>
                <td className="px-4 py-2 text-right">{Number(l.closingDebit) > 0 ? formatMoney(l.closingDebit) : '—'}</td>
                <td className="px-4 py-2 text-right">{Number(l.closingCredit) > 0 ? formatMoney(l.closingCredit) : '—'}</td>
              </tr>
            ))}
            <tr className="border-t-2 border-border font-bold">
              <td colSpan={3} className="px-4 py-2.5">Totals</td>
              <td className="px-4 py-2.5 text-right">{formatMoney(d.totalDebit)}</td>
              <td className="px-4 py-2.5 text-right">{formatMoney(d.totalCredit)}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function CashFlowView({ from, to }: { from: string; to: string }): React.JSX.Element {
  const q = useQuery({
    queryKey: ['reports', 'cash-flow', from, to],
    queryFn: () => api<CashFlowData>(`/reports/cash-flow?from=${from}&to=${to}`),
  });
  const d = q.data?.data;
  if (q.isLoading) return <Skeleton className="h-64 w-full" />;
  if (!d) return <p className="text-sm text-muted">Unable to load cash flow.</p>;

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
        <SummaryCard label="Opening Cash & Bank" value={formatMoney(d.openingCash)} />
        <SummaryCard label="Cash Inflows" value={formatMoney(d.totalInflows)} tone="emerald" />
        <SummaryCard label="Cash Outflows" value={formatMoney(d.totalOutflows)} tone="red" />
        <SummaryCard label="Closing Cash & Bank" value={formatMoney(d.closingCash)} />
      </div>
      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted">
                <th className="px-4 py-2 font-medium">Activity / Source</th>
                <th className="px-4 py-2 text-right font-medium">Inflows</th>
                <th className="px-4 py-2 text-right font-medium">Outflows</th>
                <th className="px-4 py-2 text-right font-medium">Net movement</th>
              </tr>
            </thead>
            <tbody>
              {d.breakdown.map((b) => (
                <tr key={b.sourceType} className="border-b border-border/60">
                  <td className="px-4 py-2 capitalize">{b.sourceType.replace('_', ' ')}</td>
                  <td className="px-4 py-2 text-right text-emerald-600">{formatMoney(b.inflows)}</td>
                  <td className="px-4 py-2 text-right text-red-600">{formatMoney(b.outflows)}</td>
                  <td className="px-4 py-2 text-right font-medium">{formatMoney(b.net)}</td>
                </tr>
              ))}
              {d.breakdown.length === 0 && (
                <tr><td colSpan={4} className="px-4 py-8 text-center text-muted">No cash or bank movements in this period.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

function AgeingView({ type, asOf }: { type: 'customers' | 'suppliers'; asOf: string }): React.JSX.Element {
  const q = useQuery({
    queryKey: ['reports', 'ageing', type, asOf],
    queryFn: () => api<AgeingData>(`/reports/ageing?type=${type}&asOf=${asOf}`),
  });
  const d = q.data?.data;
  if (q.isLoading) return <Skeleton className="h-64 w-full" />;
  if (!d) return <p className="text-sm text-muted">Unable to load ageing report.</p>;

  return (
    <Card>
      <div className="border-b border-border px-4 py-2.5 text-sm font-medium">
        {type === 'customers' ? 'Customer Receivables (AR) Ageing' : 'Supplier Payables (AP) Ageing'} as of {d.asOf}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-muted">
              <th className="px-4 py-2 font-medium">{type === 'customers' ? 'Customer' : 'Supplier'}</th>
              <th className="px-4 py-2 text-right font-medium">Current</th>
              <th className="px-4 py-2 text-right font-medium">1–30d</th>
              <th className="px-4 py-2 text-right font-medium">31–60d</th>
              <th className="px-4 py-2 text-right font-medium">61–90d</th>
              <th className="px-4 py-2 text-right font-medium">90+d</th>
              <th className="px-4 py-2 text-right font-medium">Total due</th>
            </tr>
          </thead>
          <tbody>
            {d.rows.map((r) => (
              <tr key={r.entityId} className="border-b border-border/60">
                <td className="px-4 py-2">
                  <div className="font-medium">{r.name}</div>
                  <div className="font-mono text-xs text-muted">{r.code} · {r.openInvoices} open</div>
                </td>
                <td className="px-4 py-2 text-right">{formatMoney(r.bucketCurrent)}</td>
                <td className="px-4 py-2 text-right">{formatMoney(r.bucketThirty)}</td>
                <td className="px-4 py-2 text-right text-amber-600">{formatMoney(r.bucketSixty)}</td>
                <td className="px-4 py-2 text-right text-red-500">{formatMoney(r.bucketNinety)}</td>
                <td className="px-4 py-2 text-right font-medium text-red-600">{formatMoney(r.bucketOverNinety)}</td>
                <td className="px-4 py-2 text-right font-semibold">{formatMoney(r.totalDue)}</td>
              </tr>
            ))}
            {d.rows.length === 0 ? (
              <tr><td colSpan={7} className="px-4 py-8 text-center text-muted">No outstanding credit balances.</td></tr>
            ) : (
              <tr className="border-t-2 border-border font-bold">
                <td className="px-4 py-2.5">Grand Total</td>
                <td className="px-4 py-2.5 text-right">{formatMoney(d.totals.bucketCurrent)}</td>
                <td className="px-4 py-2.5 text-right">{formatMoney(d.totals.bucketThirty)}</td>
                <td className="px-4 py-2.5 text-right">{formatMoney(d.totals.bucketSixty)}</td>
                <td className="px-4 py-2.5 text-right">{formatMoney(d.totals.bucketNinety)}</td>
                <td className="px-4 py-2.5 text-right">{formatMoney(d.totals.bucketOverNinety)}</td>
                <td className="px-4 py-2.5 text-right">{formatMoney(d.totals.totalDue)}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function SummaryCard({ label, value, tone }: { label: string; value: string; tone?: 'emerald' | 'red' }): React.JSX.Element {
  return (
    <Card>
      <CardHeader><CardTitle className="text-xs text-muted">{label}</CardTitle></CardHeader>
      <CardContent>
        <div className={`text-lg font-semibold ${tone === 'emerald' ? 'text-emerald-600' : tone === 'red' ? 'text-red-600' : ''}`}>
          {value}
        </div>
      </CardContent>
    </Card>
  );
}

function SectionTable({ title, rows, totalLabel, total }: {
  title: string;
  rows: Array<{ code: string; name: string; val: string }>;
  totalLabel: string;
  total: string;
}): React.JSX.Element {
  return (
    <div className="mb-4">
      <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">{title}</div>
      <table className="w-full text-sm">
        <tbody>
          {rows.map((r) => (
            <tr key={r.code} className="border-b border-border/40">
              <td className="py-1.5 font-mono text-xs text-muted w-16">{r.code}</td>
              <td className="py-1.5">{r.name}</td>
              <td className="py-1.5 text-right">{formatMoney(r.val)}</td>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr><td colSpan={3} className="py-2 text-xs text-muted">No postings yet</td></tr>
          )}
          <tr className="font-semibold">
            <td colSpan={2} className="pt-2">{totalLabel}</td>
            <td className="pt-2 text-right">{formatMoney(total)}</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}
