/**
 * Financial Reports & Real Owner Dashboard KPIs — Phase 3.6 & 3.7.
 *
 * Every figure is computed live from PostgreSQL double-entry journals and
 * transactional tables — zero mock numbers, strict permission gating.
 */
import { Router } from 'express';
import {
  ageingQuerySchema,
  reportAsOfQuerySchema,
  reportRangeQuerySchema,
} from '@hinton/validation';
import { addMoney, compareMoney, subtractMoney } from '@hinton/shared-utils';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query, tx } from '../../database/pool.js';
import { ensureFinancialDefaults } from '../accounting/coa-defaults.js';
import { colomboToday } from '../accounting/journal-poster.js';

function monthStart(dateStr) {
  return `${dateStr.slice(0, 7)}-01`;
}

function pct(part, whole) {
  const w = Number(whole);
  if (!w) return 0;
  return Math.round((Number(part) / w) * 10000) / 100;
}

class ReportsService {
  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  /** Trial Balance as of `asOf`: verifies total debits === total credits. */
  async trialBalance({ auth, asOf, branchId }) {
    const ctx = this.#ctx(auth);
    const dateStr = asOf ?? colomboToday();
    const params = [ctx.organizationId, dateStr];
    let branchFilter = '';
    if (branchId) {
      params.push(branchId);
      branchFilter = `AND l.branch_id = $${params.length}`;
    }

    let { rows } = await query(
      ctx,
      `SELECT a.id, a.code, a.name, a.type, a.subtype, a.opening_balance,
              COALESCE(SUM(l.debit), 0)::numeric(15,2) AS period_debit,
              COALESCE(SUM(l.credit), 0)::numeric(15,2) AS period_credit
         FROM accounts a
         LEFT JOIN (
           SELECT jel.account_id, jel.debit, jel.credit
             FROM journal_entry_lines jel
             JOIN journal_entries je ON je.id = jel.entry_id
            WHERE jel.organization_id = $1
              AND je.entry_date <= $2::date
              ${branchFilter.replace('l.', 'jel.')}
         ) l ON l.account_id = a.id
        WHERE a.organization_id = $1 AND a.is_active
        GROUP BY a.id
        ORDER BY a.code ASC`,
      params,
    );

    if (rows.length === 0) {
      await tx(ctx, (client) => ensureFinancialDefaults(client, ctx.organizationId));
      ({ rows } = await query(
        ctx,
        `SELECT a.id, a.code, a.name, a.type, a.subtype, a.opening_balance,
                '0.00'::numeric(15,2) AS period_debit, '0.00'::numeric(15,2) AS period_credit
           FROM accounts a WHERE a.organization_id = $1 AND a.is_active ORDER BY a.code ASC`,
        [ctx.organizationId],
      ));
    }

    let totalDebit = '0.00';
    let totalCredit = '0.00';
    const lines = [];

    for (const r of rows) {
      const debitNormal = r.type === 'asset' || r.type === 'expense';
      const opening = String(r.opening_balance ?? '0.00');
      const net = debitNormal
        ? subtractMoney(addMoney(opening, r.period_debit), r.period_credit)
        : subtractMoney(addMoney(opening, r.period_credit), r.period_debit);

      let closingDebit = '0.00';
      let closingCredit = '0.00';
      if (compareMoney(net, '0.00') > 0) {
        if (debitNormal) closingDebit = net;
        else closingCredit = net;
      } else if (compareMoney(net, '0.00') < 0) {
        const abs = net.slice(1);
        if (debitNormal) closingCredit = abs;
        else closingDebit = abs;
      }

      if (closingDebit === '0.00' && closingCredit === '0.00'
        && r.period_debit === '0.00' && r.period_credit === '0.00') {
        continue;
      }

      totalDebit = addMoney(totalDebit, closingDebit);
      totalCredit = addMoney(totalCredit, closingCredit);
      lines.push({
        account_id: r.id,
        code: r.code,
        name: r.name,
        type: r.type,
        period_debit: r.period_debit,
        period_credit: r.period_credit,
        closing_debit: closingDebit,
        closing_credit: closingCredit,
      });
    }

    return {
      as_of: dateStr,
      lines,
      total_debit: totalDebit,
      total_credit: totalCredit,
      is_balanced: totalDebit === totalCredit,
    };
  }

  /** Profit & Loss (Income Statement) over [from, to]. */
  async profitAndLoss({ auth, from, to, branchId }) {
    const ctx = this.#ctx(auth);
    const toDate = to ?? colomboToday();
    const fromDate = from ?? monthStart(toDate);
    const params = [ctx.organizationId, fromDate, toDate];
    let branchFilter = '';
    if (branchId) {
      params.push(branchId);
      branchFilter = `AND jel.branch_id = $${params.length}`;
    }

    const { rows } = await query(
      ctx,
      `SELECT a.id, a.code, a.name, a.type, a.subtype,
              COALESCE(SUM(jel.debit), 0)::numeric(15,2) AS debit,
              COALESCE(SUM(jel.credit), 0)::numeric(15,2) AS credit
         FROM accounts a
         JOIN journal_entry_lines jel ON jel.account_id = a.id
         JOIN journal_entries je ON je.id = jel.entry_id
        WHERE a.organization_id = $1
          AND a.type IN ('income', 'expense')
          AND je.entry_date BETWEEN $2::date AND $3::date
          ${branchFilter}
        GROUP BY a.id
        ORDER BY a.code ASC`,
      params,
    );

    const income = [];
    const cogs = [];
    const operatingExpenses = [];
    let totalRevenue = '0.00';
    let totalCogs = '0.00';
    let totalOperatingExpenses = '0.00';

    for (const r of rows) {
      if (r.type === 'income') {
        const amt = subtractMoney(r.credit, r.debit);
        if (amt === '0.00') continue;
        totalRevenue = addMoney(totalRevenue, amt);
        income.push({ code: r.code, name: r.name, subtype: r.subtype, amount: amt });
      } else if (r.subtype === 'cogs') {
        const amt = subtractMoney(r.debit, r.credit);
        if (amt === '0.00') continue;
        totalCogs = addMoney(totalCogs, amt);
        cogs.push({ code: r.code, name: r.name, subtype: r.subtype, amount: amt });
      } else {
        const amt = subtractMoney(r.debit, r.credit);
        if (amt === '0.00') continue;
        totalOperatingExpenses = addMoney(totalOperatingExpenses, amt);
        operatingExpenses.push({ code: r.code, name: r.name, subtype: r.subtype, amount: amt });
      }
    }

    const grossProfit = subtractMoney(totalRevenue, totalCogs);
    const netProfit = subtractMoney(grossProfit, totalOperatingExpenses);

    return {
      from: fromDate,
      to: toDate,
      income,
      cogs,
      operating_expenses: operatingExpenses,
      total_revenue: totalRevenue,
      total_cogs: totalCogs,
      gross_profit: grossProfit,
      gross_margin_pct: pct(grossProfit, totalRevenue),
      total_operating_expenses: totalOperatingExpenses,
      net_profit: netProfit,
      net_margin_pct: pct(netProfit, totalRevenue),
    };
  }

  /** Balance Sheet as of `asOf` (Assets = Liabilities + Equity + Current Earnings). */
  async balanceSheet({ auth, asOf, branchId }) {
    const ctx = this.#ctx(auth);
    const dateStr = asOf ?? colomboToday();
    const params = [ctx.organizationId, dateStr];
    let branchFilter = '';
    if (branchId) {
      params.push(branchId);
      branchFilter = `AND jel.branch_id = $${params.length}`;
    }

    const { rows } = await query(
      ctx,
      `SELECT a.id, a.code, a.name, a.type, a.subtype, a.opening_balance,
              COALESCE(l.debit, 0)::numeric(15,2) AS debit,
              COALESCE(l.credit, 0)::numeric(15,2) AS credit
         FROM accounts a
         LEFT JOIN (
           SELECT jel.account_id, SUM(jel.debit) AS debit, SUM(jel.credit) AS credit
             FROM journal_entry_lines jel
             JOIN journal_entries je ON je.id = jel.entry_id
            WHERE jel.organization_id = $1
              AND je.entry_date <= $2::date
              ${branchFilter}
            GROUP BY jel.account_id
         ) l ON l.account_id = a.id
        WHERE a.organization_id = $1 AND a.is_active
        ORDER BY a.code ASC`,
      params,
    );

    const assets = [];
    const liabilities = [];
    const equity = [];
    let totalAssets = '0.00';
    let totalLiabilities = '0.00';
    let totalEquity = '0.00';
    let currentEarnings = '0.00';

    for (const r of rows) {
      const opening = String(r.opening_balance ?? '0.00');
      if (r.type === 'asset') {
        const bal = subtractMoney(addMoney(opening, r.debit), r.credit);
        if (bal !== '0.00') {
          assets.push({ code: r.code, name: r.name, subtype: r.subtype, balance: bal });
          totalAssets = addMoney(totalAssets, bal);
        }
      } else if (r.type === 'liability') {
        const bal = subtractMoney(addMoney(opening, r.credit), r.debit);
        if (bal !== '0.00') {
          liabilities.push({ code: r.code, name: r.name, subtype: r.subtype, balance: bal });
          totalLiabilities = addMoney(totalLiabilities, bal);
        }
      } else if (r.type === 'equity') {
        const bal = subtractMoney(addMoney(opening, r.credit), r.debit);
        if (bal !== '0.00') {
          equity.push({ code: r.code, name: r.name, subtype: r.subtype, balance: bal });
          totalEquity = addMoney(totalEquity, bal);
        }
      } else if (r.type === 'income') {
        const net = subtractMoney(r.credit, r.debit);
        currentEarnings = addMoney(currentEarnings, net);
      } else if (r.type === 'expense') {
        const net = subtractMoney(r.debit, r.credit);
        currentEarnings = subtractMoney(currentEarnings, net);
      }
    }

    if (currentEarnings !== '0.00') {
      equity.push({
        code: '3999',
        name: 'Current Period Net Profit / (Loss)',
        subtype: 'current_earnings',
        balance: currentEarnings,
      });
      totalEquity = addMoney(totalEquity, currentEarnings);
    }

    const totalLiabilitiesAndEquity = addMoney(totalLiabilities, totalEquity);

    return {
      as_of: dateStr,
      assets,
      liabilities,
      equity,
      total_assets: totalAssets,
      total_liabilities: totalLiabilities,
      total_equity: totalEquity,
      current_earnings: currentEarnings,
      total_liabilities_and_equity: totalLiabilitiesAndEquity,
      is_balanced: totalAssets === totalLiabilitiesAndEquity,
    };
  }

  /** Direct Cash Flow statement from cash & bank GL accounts over [from, to]. */
  async cashFlow({ auth, from, to, branchId }) {
    const ctx = this.#ctx(auth);
    const toDate = to ?? colomboToday();
    const fromDate = from ?? monthStart(toDate);
    const params = [ctx.organizationId, fromDate, toDate];
    let branchFilter = '';
    if (branchId) {
      params.push(branchId);
      branchFilter = `AND jel.branch_id = $${params.length}`;
    }

    const [openRes, periodRes] = await Promise.all([
      query(
        ctx,
        `SELECT (COALESCE(SUM(a.opening_balance), 0)
                 + COALESCE((
                     SELECT SUM(jel.debit - jel.credit)
                       FROM journal_entry_lines jel
                       JOIN journal_entries je ON je.id = jel.entry_id
                       JOIN accounts ca ON ca.id = jel.account_id
                      WHERE jel.organization_id = $1
                        AND ca.type = 'asset' AND ca.subtype IN ('cash', 'bank')
                        AND je.entry_date < $2::date
                        ${branchFilter}
                   ), 0))::numeric(15,2) AS opening_cash
           FROM accounts a
          WHERE a.organization_id = $1 AND a.type = 'asset' AND a.subtype IN ('cash', 'bank')`,
        branchId ? [ctx.organizationId, fromDate, branchId] : [ctx.organizationId, fromDate],
      ),
      query(
        ctx,
        `SELECT je.source_type,
                COALESCE(SUM(jel.debit), 0)::numeric(15,2) AS inflows,
                COALESCE(SUM(jel.credit), 0)::numeric(15,2) AS outflows
           FROM journal_entry_lines jel
           JOIN journal_entries je ON je.id = jel.entry_id
           JOIN accounts a ON a.id = jel.account_id
          WHERE jel.organization_id = $1
            AND a.type = 'asset' AND a.subtype IN ('cash', 'bank')
            AND je.entry_date BETWEEN $2::date AND $3::date
            ${branchFilter}
          GROUP BY je.source_type
          ORDER BY je.source_type`,
        params,
      ),
    ]);

    const openingCash = openRes.rows[0]?.opening_cash ?? '0.00';
    let totalInflows = '0.00';
    let totalOutflows = '0.00';
    const breakdown = periodRes.rows.map((r) => {
      totalInflows = addMoney(totalInflows, r.inflows);
      totalOutflows = addMoney(totalOutflows, r.outflows);
      return {
        source_type: r.source_type,
        inflows: r.inflows,
        outflows: r.outflows,
        net: subtractMoney(r.inflows, r.outflows),
      };
    });
    const netChange = subtractMoney(totalInflows, totalOutflows);
    const closingCash = addMoney(openingCash, netChange);

    return {
      from: fromDate,
      to: toDate,
      opening_cash: openingCash,
      total_inflows: totalInflows,
      total_outflows: totalOutflows,
      net_change: netChange,
      closing_cash: closingCash,
      breakdown,
    };
  }

  /** Customer AR or Supplier AP Ageing buckets as of `asOf`. */
  async ageing({ auth, type, asOf }) {
    const ctx = this.#ctx(auth);
    const dateStr = asOf ?? colomboToday();

    const sql =
      type === 'customers'
        ? `SELECT c.id AS entity_id, c.code, c.name, c.phone, c.credit_days, c.credit_limit,
                  COUNT(si.id)::int AS open_invoices,
                  COALESCE(SUM(si.due_amount) FILTER (WHERE ($2::date - COALESCE(si.due_date, (si.created_at AT TIME ZONE 'Asia/Colombo')::date)) <= 0), 0)::numeric(15,2) AS bucket_current,
                  COALESCE(SUM(si.due_amount) FILTER (WHERE ($2::date - COALESCE(si.due_date, (si.created_at AT TIME ZONE 'Asia/Colombo')::date)) BETWEEN 1 AND 30), 0)::numeric(15,2) AS bucket_thirty,
                  COALESCE(SUM(si.due_amount) FILTER (WHERE ($2::date - COALESCE(si.due_date, (si.created_at AT TIME ZONE 'Asia/Colombo')::date)) BETWEEN 31 AND 60), 0)::numeric(15,2) AS bucket_sixty,
                  COALESCE(SUM(si.due_amount) FILTER (WHERE ($2::date - COALESCE(si.due_date, (si.created_at AT TIME ZONE 'Asia/Colombo')::date)) BETWEEN 61 AND 90), 0)::numeric(15,2) AS bucket_ninety,
                  COALESCE(SUM(si.due_amount) FILTER (WHERE ($2::date - COALESCE(si.due_date, (si.created_at AT TIME ZONE 'Asia/Colombo')::date)) > 90), 0)::numeric(15,2) AS bucket_over_ninety,
                  COALESCE(SUM(si.due_amount), 0)::numeric(15,2) AS total_due
             FROM customers c
             JOIN sales_invoices si ON si.customer_id = c.id
            WHERE c.organization_id = $1 AND si.status = 'completed' AND si.due_amount > 0
            GROUP BY c.id
            ORDER BY total_due DESC`
        : `SELECT s.id AS entity_id, s.code, s.name, s.phone, s.credit_days, s.credit_limit,
                  COUNT(pi.id)::int AS open_invoices,
                  COALESCE(SUM(pi.due_amount) FILTER (WHERE ($2::date - pi.due_date) <= 0), 0)::numeric(15,2) AS bucket_current,
                  COALESCE(SUM(pi.due_amount) FILTER (WHERE ($2::date - pi.due_date) BETWEEN 1 AND 30), 0)::numeric(15,2) AS bucket_thirty,
                  COALESCE(SUM(pi.due_amount) FILTER (WHERE ($2::date - pi.due_date) BETWEEN 31 AND 60), 0)::numeric(15,2) AS bucket_sixty,
                  COALESCE(SUM(pi.due_amount) FILTER (WHERE ($2::date - pi.due_date) BETWEEN 61 AND 90), 0)::numeric(15,2) AS bucket_ninety,
                  COALESCE(SUM(pi.due_amount) FILTER (WHERE ($2::date - pi.due_date) > 90), 0)::numeric(15,2) AS bucket_over_ninety,
                  COALESCE(SUM(pi.due_amount), 0)::numeric(15,2) AS total_due
             FROM suppliers s
             JOIN purchase_invoices pi ON pi.supplier_id = s.id
            WHERE s.organization_id = $1 AND pi.status IN ('unpaid', 'partial') AND pi.due_amount > 0
            GROUP BY s.id
            ORDER BY total_due DESC`;

    const { rows } = await query(ctx, sql, [ctx.organizationId, dateStr]);
    const totals = {
      bucket_current: '0.00',
      bucket_thirty: '0.00',
      bucket_sixty: '0.00',
      bucket_ninety: '0.00',
      bucket_over_ninety: '0.00',
      total_due: '0.00',
    };
    for (const r of rows) {
      totals.bucket_current = addMoney(totals.bucket_current, r.bucket_current);
      totals.bucket_thirty = addMoney(totals.bucket_thirty, r.bucket_thirty);
      totals.bucket_sixty = addMoney(totals.bucket_sixty, r.bucket_sixty);
      totals.bucket_ninety = addMoney(totals.bucket_ninety, r.bucket_ninety);
      totals.bucket_over_ninety = addMoney(totals.bucket_over_ninety, r.bucket_over_ninety);
      totals.total_due = addMoney(totals.total_due, r.total_due);
    }

    return { type, as_of: dateStr, rows, totals };
  }

  /**
   * Real Owner Dashboard KPIs — single multi-CTE SQL query (1 RTT over WAN!),
   * with strict RBAC trimming before returning to non-financial roles.
   */
  async dashboard({ auth }) {
    const ctx = this.#ctx(auth);
    const today = colomboToday();
    const mStart = monthStart(today);
    const perms = auth.permissions;

    const { rows } = await query(
      ctx,
      `WITH
         today_sales AS (
           SELECT COUNT(*)::int AS invoice_count,
                  COALESCE(SUM(total), 0)::numeric(15,2) AS sales_total,
                  COALESCE(SUM(cost_total), 0)::numeric(15,2) AS cogs_total
             FROM sales_invoices
            WHERE organization_id = $1 AND status = 'completed'
              AND created_at >= ($2 || 'T00:00:00+05:30')::timestamptz
              AND created_at <= ($2 || 'T23:59:59+05:30')::timestamptz
         ),
         mtd_sales AS (
           SELECT COUNT(*)::int AS invoice_count,
                  COALESCE(SUM(total), 0)::numeric(15,2) AS sales_total,
                  COALESCE(SUM(cost_total), 0)::numeric(15,2) AS cogs_total
             FROM sales_invoices
            WHERE organization_id = $1 AND status = 'completed'
              AND created_at >= ($3 || 'T00:00:00+05:30')::timestamptz
         ),
         mtd_expenses AS (
           SELECT COALESCE(SUM(amount), 0)::numeric(15,2) AS paid_total,
                  COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_count
             FROM expenses
            WHERE organization_id = $1
              AND ((status = 'paid' AND expense_date >= $3::date) OR status = 'pending')
         ),
         cash_bank AS (
           SELECT
             COALESCE(SUM(CASE WHEN a.subtype = 'cash'
               THEN a.opening_balance + COALESCE(t.d, 0) - COALESCE(t.c, 0) ELSE 0 END), 0)::numeric(15,2) AS cash_on_hand,
             COALESCE(SUM(CASE WHEN a.subtype = 'bank'
               THEN a.opening_balance + COALESCE(t.d, 0) - COALESCE(t.c, 0) ELSE 0 END), 0)::numeric(15,2) AS bank_balance
             FROM accounts a
             LEFT JOIN (
               SELECT account_id, SUM(debit) AS d, SUM(credit) AS c
                 FROM journal_entry_lines WHERE organization_id = $1 GROUP BY account_id
             ) t ON t.account_id = a.id
            WHERE a.organization_id = $1 AND a.type = 'asset' AND a.subtype IN ('cash', 'bank')
         ),
         ar AS (
           SELECT COALESCE(SUM(due_amount), 0)::numeric(15,2) AS total_ar,
                  COALESCE(SUM(due_amount) FILTER (WHERE $2::date > COALESCE(due_date, (created_at AT TIME ZONE 'Asia/Colombo')::date)), 0)::numeric(15,2) AS overdue_ar,
                  COUNT(*)::int AS open_invoices
             FROM sales_invoices
            WHERE organization_id = $1 AND status = 'completed' AND due_amount > 0
         ),
         ap AS (
           SELECT COALESCE(SUM(due_amount), 0)::numeric(15,2) AS total_ap,
                  COALESCE(SUM(due_amount) FILTER (WHERE $2::date > due_date), 0)::numeric(15,2) AS overdue_ap,
                  COUNT(*)::int AS open_invoices
             FROM purchase_invoices
            WHERE organization_id = $1 AND status IN ('unpaid', 'partial') AND due_amount > 0
         ),
         chq AS (
           SELECT
             COALESCE(SUM(amount) FILTER (WHERE direction = 'received' AND status IN ('received','deposited')), 0)::numeric(15,2) AS pending_received,
             COALESCE(SUM(amount) FILTER (WHERE direction = 'issued' AND status = 'issued'), 0)::numeric(15,2) AS pending_issued,
             COALESCE(SUM(amount) FILTER (WHERE direction = 'received' AND status IN ('received','deposited') AND due_date <= $2::date + 7), 0)::numeric(15,2) AS due_week_received,
             COALESCE(SUM(amount) FILTER (WHERE direction = 'issued' AND status = 'issued' AND due_date <= $2::date + 7), 0)::numeric(15,2) AS due_week_issued,
             COUNT(*) FILTER (WHERE status IN ('received','deposited','issued') AND due_date < $2::date)::int AS overdue_count
             FROM cheques WHERE organization_id = $1
         ),
         inv AS (
           SELECT COUNT(DISTINCT p.id)::int AS total_skus,
                  COUNT(*) FILTER (WHERE COALESCE(b.qty_on_hand, 0) <= p.min_stock_level AND p.min_stock_level > 0)::int AS low_stock_count,
                  COALESCE(SUM(COALESCE(b.qty_on_hand, 0) * COALESCE(b.avg_cost, 0)), 0)::numeric(15,2) AS inventory_value
             FROM products p
             LEFT JOIN inventory_balances b ON b.product_id = p.id AND b.organization_id = $1
            WHERE p.organization_id = $1 AND p.is_active
         ),
         br AS (
           SELECT COUNT(*)::int AS active_branches FROM branches WHERE organization_id = $1 AND is_active
         )
       SELECT ts.invoice_count AS today_invoices, ts.sales_total AS today_sales, ts.cogs_total AS today_cogs,
              ms.invoice_count AS mtd_invoices, ms.sales_total AS mtd_sales, ms.cogs_total AS mtd_cogs,
              me.paid_total AS mtd_expenses, me.pending_count AS pending_expenses,
              cb.cash_on_hand, cb.bank_balance,
              ar.total_ar, ar.overdue_ar, ar.open_invoices AS ar_open_invoices,
              ap.total_ap, ap.overdue_ap, ap.open_invoices AS ap_open_invoices,
              chq.pending_received, chq.pending_issued, chq.due_week_received, chq.due_week_issued, chq.overdue_count AS overdue_cheques,
              inv.total_skus, inv.low_stock_count, inv.inventory_value,
              br.active_branches
         FROM today_sales ts, mtd_sales ms, mtd_expenses me, cash_bank cb, ar, ap, chq, inv, br`,
      [ctx.organizationId, today, mStart],
    );

    const d = rows[0];
    const canFinance = perms.has('reports.financial.view');
    const canSales = perms.has('sales.read');
    const canAr = perms.has('customers.credit.view') || canFinance;
    const canAp = perms.has('purchases.read') || canFinance;
    const canCheques = perms.has('cheques.read');
    const canInventory = perms.has('inventory.read');
    const canCost = perms.has('products.cost.view') || canFinance;

    const todayGross = subtractMoney(d.today_sales, d.today_cogs);
    const mtdGross = subtractMoney(d.mtd_sales, d.mtd_cogs);
    const mtdNet = subtractMoney(mtdGross, d.mtd_expenses);
    const totalLiquid = addMoney(d.cash_on_hand, d.bank_balance);

    return {
      date: today,
      month_start: mStart,
      active_branches: d.active_branches,
      today: canSales
        ? {
            sales_total: d.today_sales,
            invoice_count: d.today_invoices,
            ...(canFinance
              ? {
                  cogs_total: d.today_cogs,
                  gross_profit: todayGross,
                  gross_margin_pct: pct(todayGross, d.today_sales),
                }
              : {}),
          }
        : null,
      month_to_date: canFinance
        ? {
            sales_total: d.mtd_sales,
            invoice_count: d.mtd_invoices,
            cogs_total: d.mtd_cogs,
            gross_profit: mtdGross,
            gross_margin_pct: pct(mtdGross, d.mtd_sales),
            expenses_total: d.mtd_expenses,
            pending_expenses: d.pending_expenses,
            net_profit: mtdNet,
          }
        : null,
      cash_position: canFinance
        ? {
            cash_on_hand: d.cash_on_hand,
            bank_balance: d.bank_balance,
            total_liquid: totalLiquid,
          }
        : null,
      receivables: canAr
        ? {
            total: d.total_ar,
            overdue: d.overdue_ar,
            open_invoices: d.ar_open_invoices,
          }
        : null,
      payables: canAp
        ? {
            total: d.total_ap,
            overdue: d.overdue_ap,
            open_invoices: d.ap_open_invoices,
          }
        : null,
      cheques: canCheques
        ? {
            pending_received: d.pending_received,
            pending_issued: d.pending_issued,
            due_week_received: d.due_week_received,
            due_week_issued: d.due_week_issued,
            overdue_count: d.overdue_cheques,
          }
        : null,
      inventory: canInventory
        ? {
            total_skus: d.total_skus,
            low_stock_count: d.low_stock_count,
            ...(canCost ? { inventory_value: d.inventory_value } : {}),
          }
        : null,
    };
  }
}

export function buildReportsRouter() {
  const service = new ReportsService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/dashboard',
    requirePermission('dashboard.view'),
    async (req, res, next) => {
      try {
        res.json({ data: await service.dashboard({ auth: req.auth }) });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/trial-balance',
    requirePermission('reports.financial.view'),
    validate('query', reportAsOfQuerySchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.trialBalance({
            auth: req.auth, asOf: req.query.asOf, branchId: req.query.branchId,
          }),
        });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/profit-loss',
    requirePermission('reports.financial.view'),
    validate('query', reportRangeQuerySchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.profitAndLoss({
            auth: req.auth, from: req.query.from, to: req.query.to, branchId: req.query.branchId,
          }),
        });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/balance-sheet',
    requirePermission('reports.financial.view'),
    validate('query', reportAsOfQuerySchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.balanceSheet({
            auth: req.auth, asOf: req.query.asOf, branchId: req.query.branchId,
          }),
        });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/cash-flow',
    requirePermission('reports.financial.view'),
    validate('query', reportRangeQuerySchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.cashFlow({
            auth: req.auth, from: req.query.from, to: req.query.to, branchId: req.query.branchId,
          }),
        });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/ageing',
    requirePermission('reports.financial.view'),
    validate('query', ageingQuerySchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.ageing({
            auth: req.auth, type: req.query.type, asOf: req.query.asOf,
          }),
        });
      } catch (err) { next(err); }
    },
  );

  return router;
}

export { ReportsService };
