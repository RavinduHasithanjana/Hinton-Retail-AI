import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '@/api/client';
import { formatMoney } from '@hinton/shared-utils';
import { useAuthStore } from '@/stores/auth-store';
import { Badge, Card, CardContent, CardHeader, CardTitle, Skeleton } from '@/components/ui';

interface DashboardData {
  date: string;
  monthStart: string;
  activeBranches: number;
  today: {
    salesTotal: string;
    invoiceCount: number;
    cogsTotal?: string;
    grossProfit?: string;
    grossMarginPct?: number;
  } | null;
  monthToDate: {
    salesTotal: string;
    invoiceCount: number;
    cogsTotal: string;
    grossProfit: string;
    grossMarginPct: number;
    expensesTotal: string;
    pendingExpenses: number;
    netProfit: string;
  } | null;
  cashPosition: {
    cashOnHand: string;
    bankBalance: string;
    totalLiquid: string;
  } | null;
  receivables: {
    total: string;
    overdue: string;
    openInvoices: number;
  } | null;
  payables: {
    total: string;
    overdue: string;
    openInvoices: number;
  } | null;
  cheques: {
    pendingReceived: string;
    pendingIssued: string;
    dueWeekReceived: string;
    dueWeekIssued: string;
    overdueCount: number;
  } | null;
  inventory: {
    totalSkus: number;
    lowStockCount: number;
    inventoryValue?: string;
  } | null;
}

/**
 * Owner financial dashboard — Phase 3.7.
 * Every figure comes from a single live PostgreSQL query (`/reports/dashboard`),
 * strictly permission-trimmed server-side.
 */
export function DashboardPage(): React.JSX.Element {
  const { me } = useAuthStore();

  const q = useQuery({
    queryKey: ['dashboard'],
    queryFn: () => api<DashboardData>('/reports/dashboard'),
  });

  const d = q.data?.data;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold">Good day, {me?.user?.fullName?.split(' ')[0]}.</h1>
          <p className="text-sm text-muted">
            Live business overview · {d?.date ?? 'Asia/Colombo'} · {d?.activeBranches ?? '—'} active branches
          </p>
        </div>
      </div>

      {/* Primary KPIs */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          title="Today's sales"
          loading={q.isLoading}
          locked={d !== undefined && d.today === null}
          permission="sales.read"
          value={d?.today ? formatMoney(d.today.salesTotal) : '—'}
          sub={
            d?.today
              ? `${d.today.invoiceCount} invoices${
                  d.today.grossProfit !== undefined
                    ? ` · GP ${formatMoney(d.today.grossProfit)} (${d.today.grossMarginPct}%)`
                    : ''
                }`
              : ''
          }
          linkTo="/sales"
        />

        <KpiCard
          title="Month-to-date net profit"
          loading={q.isLoading}
          locked={d !== undefined && d.monthToDate === null}
          permission="reports.financial.view"
          value={d?.monthToDate ? formatMoney(d.monthToDate.netProfit) : '—'}
          tone={d?.monthToDate ? (Number(d.monthToDate.netProfit) >= 0 ? 'emerald' : 'red') : undefined}
          sub={
            d?.monthToDate
              ? `Sales ${formatMoney(d.monthToDate.salesTotal)} · Exp ${formatMoney(d.monthToDate.expensesTotal)}`
              : ''
          }
          linkTo="/reports"
        />

        <KpiCard
          title="Cash & bank liquidity"
          loading={q.isLoading}
          locked={d !== undefined && d.cashPosition === null}
          permission="reports.financial.view"
          value={d?.cashPosition ? formatMoney(d.cashPosition.totalLiquid) : '—'}
          sub={
            d?.cashPosition
              ? `Cash ${formatMoney(d.cashPosition.cashOnHand)} · Bank ${formatMoney(d.cashPosition.bankBalance)}`
              : ''
          }
          linkTo="/accounting"
        />

        <KpiCard
          title="Inventory & low stock"
          loading={q.isLoading}
          locked={d !== undefined && d.inventory === null}
          permission="inventory.read"
          value={
            d?.inventory?.inventoryValue !== undefined
              ? formatMoney(d.inventory.inventoryValue)
              : `${d?.inventory?.totalSkus ?? 0} SKUs`
          }
          sub={
            d?.inventory
              ? `${d.inventory.totalSkus} active SKUs · ${d.inventory.lowStockCount} at/below min level`
              : ''
          }
          linkTo="/inventory"
        />
      </div>

      {/* Credit, Payables & PDC Cheques */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <KpiCard
          title="Customer receivables (AR)"
          loading={q.isLoading}
          locked={d !== undefined && d.receivables === null}
          permission="customers.credit.view"
          value={d?.receivables ? formatMoney(d.receivables.total) : '—'}
          sub={
            d?.receivables
              ? `${d.receivables.openInvoices} open credit bills · overdue ${formatMoney(d.receivables.overdue)}`
              : ''
          }
          badge={d?.receivables && Number(d.receivables.overdue) > 0 ? 'Overdue' : undefined}
          linkTo="/customers"
        />

        <KpiCard
          title="Supplier payables (AP)"
          loading={q.isLoading}
          locked={d !== undefined && d.payables === null}
          permission="purchases.read"
          value={d?.payables ? formatMoney(d.payables.total) : '—'}
          sub={
            d?.payables
              ? `${d.payables.openInvoices} unpaid bills · overdue ${formatMoney(d.payables.overdue)}`
              : ''
          }
          badge={d?.payables && Number(d.payables.overdue) > 0 ? 'Overdue' : undefined}
          linkTo="/purchases"
        />

        <KpiCard
          title="Post-dated cheques (PDC)"
          loading={q.isLoading}
          locked={d !== undefined && d.cheques === null}
          permission="cheques.read"
          value={d?.cheques ? `In ${formatMoney(d.cheques.pendingReceived)}` : '—'}
          sub={
            d?.cheques
              ? `Issued ${formatMoney(d.cheques.pendingIssued)} · 7d due: +${formatMoney(d.cheques.dueWeekReceived)} / -${formatMoney(d.cheques.dueWeekIssued)}`
              : ''
          }
          badge={d?.cheques && d.cheques.overdueCount > 0 ? `${d.cheques.overdueCount} due` : undefined}
          linkTo="/cheques"
        />
      </div>

      {/* Upcoming module placeholder (honest empty state) */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Card className="border-dashed">
          <CardHeader><CardTitle className="text-sm text-muted">Operations (Quotations &amp; Deliveries)</CardTitle></CardHeader>
          <CardContent>
            <p className="text-xs text-muted">Arrives with Phase 4 — hardware estimates, lorry dispatch and proof of delivery.</p>
          </CardContent>
        </Card>
        <Card className="border-dashed">
          <CardHeader><CardTitle className="text-sm text-muted">Hinton AI insights &amp; forecasting</CardTitle></CardHeader>
          <CardContent>
            <p className="text-xs text-muted">Arrives with Phase 6 — demand reorder advisor and 30/60/90-day cash-flow projections.</p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function KpiCard({ title, loading, locked, permission, value, sub, tone, badge, linkTo }: {
  title: string;
  loading: boolean;
  locked: boolean;
  permission: string;
  value: string;
  sub: string;
  tone?: 'emerald' | 'red';
  badge?: string;
  linkTo: string;
}): React.JSX.Element {
  if (locked) {
    return (
      <Card className="border-dashed">
        <CardHeader><CardTitle className="text-sm text-muted">{title}</CardTitle></CardHeader>
        <CardContent>
          <p className="text-xs text-muted">
            Requires <code className="rounded bg-border/50 px-1">{permission}</code>.
          </p>
        </CardContent>
      </Card>
    );
  }
  return (
    <Link to={linkTo} className="block">
      <Card className="h-full transition-colors hover:border-primary/50">
        <CardHeader className="flex-row items-center justify-between space-y-0">
          <CardTitle className="text-xs font-medium text-muted">{title}</CardTitle>
          {badge && <Badge className="border-red-300 text-red-600">{badge}</Badge>}
        </CardHeader>
        <CardContent>
          {loading ? (
            <Skeleton className="h-8 w-32" />
          ) : (
            <>
              <div className={`text-xl font-semibold ${tone === 'emerald' ? 'text-emerald-600' : tone === 'red' ? 'text-red-600' : ''}`}>
                {value}
              </div>
              {sub && <div className="mt-1 text-xs text-muted">{sub}</div>}
            </>
          )}
        </CardContent>
      </Card>
    </Link>
  );
}
