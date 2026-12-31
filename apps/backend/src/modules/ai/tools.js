/**
 * Phase 6 — Hinton AI tool registry (spec §21).
 *
 * Design rules (acceptance criteria §"Phase 6"):
 * 1. Every figure is computed by deterministic SQL through the tenant-scoped
 *    pool — the model (optional narration layer) NEVER invents numbers.
 * 2. Every tool declares the permission it needs; runTool() enforces it
 *    server-side before executing anything.
 * 3. Every result is bounded (LIMIT) and logged to ai_tool_logs with the
 *    row count and latency.
 * 4. Tools that propose state changes only create *pending recommendations*;
 *    a human must approve before anything mutates.
 */
import { query } from '../../database/pool.js';
import { conflict } from '../../utils/errors.js';

/** Rs-formatted number for assistant answers. */
function rs(value) {
  const n = Number(value ?? 0);
  return `Rs ${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function qty(n) {
  const num = Number(n ?? 0);
  return num.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/** Colombo-local period windows as SQL predicates on a timestamptz column. */
function periodPredicate(column) {
  return {
    today: `${column}::date = (now() AT TIME ZONE 'Asia/Colombo')::date`,
    '7d': `${column}::date >= ((now() AT TIME ZONE 'Asia/Colombo')::date - INTERVAL '7 days')`,
    '30d': `${column}::date >= ((now() AT TIME ZONE 'Asia/Colombo')::date - INTERVAL '30 days')`,
    mtd: `${column}::date >= date_trunc('month', (now() AT TIME ZONE 'Asia/Colombo'))::date`,
    last_month:
      `${column}::date >= date_trunc('month', (now() AT TIME ZONE 'Asia/Colombo'))::date - INTERVAL '1 month'` +
      ` AND ${column}::date < date_trunc('month', (now() AT TIME ZONE 'Asia/Colombo'))::date`,
  };
}

function periodClause(column, period) {
  const predicates = periodPredicate(column);
  return predicates[period] ?? predicates['30d'];
}

const PERIOD_LABEL = {
  today: 'today',
  '7d': 'in the last 7 days',
  '30d': 'in the last 30 days',
  mtd: 'month to date',
  last_month: 'last month',
};

/** Extract a period word from free text ('this week' → 7d …). */
export function periodFromText(text) {
  const t = text.toLowerCase();
  if (t.includes('today') || t.includes('daily')) return 'today';
  if (t.includes('week')) return '7d';
  if (t.includes('last month')) return 'last_month';
  if (t.includes('month') || t.includes('mtd')) return 'mtd';
  if (t.includes('30 day')) return '30d';
  return '30d'; // default analytic window
}

const tools = [];

function tool(def) {
  tools.push(def);
}

/* ------------------------------------------------------------------ */
/* 1. Sales                                                            */
/* ------------------------------------------------------------------ */

tool({
  name: 'sales_summary',
  description: 'Revenue, invoice count, average basket and cash vs credit split for a period (today / 7d / 30d / mtd / last_month).',
  permission: 'sales.read',
  params: { period: { type: 'string', values: ['today', '7d', '30d', 'mtd', 'last_month'], default: 'today' } },
  async execute(ctx, params) {
    const period = params.period ?? 'today';
    const { rows } = await query(
      ctx,
      `SELECT COALESCE(SUM(total), 0) AS revenue,
              COUNT(*)::int AS invoice_count,
              COALESCE(AVG(total), 0) AS avg_basket,
              COALESCE(SUM(paid_amount), 0) AS paid_amount,
              COALESCE(SUM(due_amount), 0) AS due_amount
         FROM sales_invoices
        WHERE organization_id = $1 AND status = 'completed' AND ${periodClause('(created_at AT TIME ZONE \'Asia/Colombo\')', period)}`,
      [ctx.organizationId],
    );
    const r = rows[0];
    const answer =
      `Sales ${PERIOD_LABEL[period]}: ${rs(r.revenue)} across ${r.invoice_count} invoice${r.invoice_count === 1 ? '' : 's'} ` +
      `(average basket ${rs(r.avg_basket)}). Collected ${rs(r.paid_amount)}; still on credit ${rs(r.due_amount)}.`;
    return { answer, answerKind: 'actuals', data: r, rowCount: r.invoice_count };
  },
});

tool({
  name: 'top_products',
  description: 'Best-selling products by quantity and revenue for a period.',
  permission: 'sales.read',
  params: {
    period: { type: 'string', values: ['today', '7d', '30d', 'mtd', 'last_month'], default: 'mtd' },
    limit: { type: 'number', min: 1, max: 20, default: 10 },
  },
  async execute(ctx, params) {
    const period = params.period ?? 'mtd';
    const limit = Math.min(Math.max(Number(params.limit) || 10, 1), 20);
    const { rows } = await query(
      ctx,
      `SELECT p.sku, p.name, SUM(sii.qty) AS qty_sold, SUM(sii.line_total) AS revenue
         FROM sales_invoice_items sii
         JOIN sales_invoices si ON si.id = sii.invoice_id
         JOIN products p ON p.id = sii.product_id
        WHERE si.organization_id = $1 AND si.status = 'completed'
          AND ${periodClause('(si.created_at AT TIME ZONE \'Asia/Colombo\')', period)}
        GROUP BY p.sku, p.name
        ORDER BY revenue DESC
        LIMIT $2`,
      [ctx.organizationId, limit],
    );
    const lines = rows.map((r, i) => `${i + 1}. ${r.name} (${r.sku}) — ${qty(r.qty_sold)} sold, ${rs(r.revenue)}`);
    const answer = rows.length
      ? `Top sellers ${PERIOD_LABEL[period]}:\n${lines.join('\n')}`
      : `No sales recorded ${PERIOD_LABEL[period]}.`;
    return { answer, answerKind: 'actuals', data: rows, rowCount: rows.length };
  },
});

/* ------------------------------------------------------------------ */
/* 2. Inventory                                                        */
/* ------------------------------------------------------------------ */

tool({
  name: 'stock_status',
  description: 'Current stock levels across warehouses (on hand, reserved) for active products.',
  permission: 'inventory.read',
  params: { limit: { type: 'number', min: 1, max: 50, default: 20 }, sku: { type: 'string', optional: true } },
  async execute(ctx, params) {
    const limit = Math.min(Math.max(Number(params.limit) || 20, 1), 50);
    const sku = typeof params.sku === 'string' && params.sku.trim() ? params.sku.trim() : null;
    const { rows } = await query(
      ctx,
      `SELECT p.sku, p.name, w.code AS warehouse,
              ib.qty_on_hand, ib.qty_reserved,
              (ib.qty_on_hand - ib.qty_reserved) AS available,
              p.min_stock_level
         FROM inventory_balances ib
         JOIN products p ON p.id = ib.product_id
         JOIN warehouses w ON w.id = ib.warehouse_id
        WHERE ib.organization_id = $1 AND p.is_active
          AND ib.qty_on_hand <> 0
          ${sku ? 'AND p.sku ILIKE $3' : ''}
        ORDER BY p.name
        LIMIT $2`,
      sku ? [ctx.organizationId, limit, `%${sku}%`] : [ctx.organizationId, limit],
    );
    const lines = rows.map((r) => `${r.name} (${r.sku}) @ ${r.warehouse}: ${qty(r.qty_on_hand)} on hand, ${qty(r.available)} available`);
    const answer = rows.length
      ? `Stock levels:\n${lines.join('\n')}`
      : 'No stock rows to report for that filter.';
    return { answer, answerKind: 'actuals', data: rows, rowCount: rows.length };
  },
});

tool({
  name: 'low_stock_list',
  description: 'Products at or below their minimum stock level (reorder candidates).',
  permission: 'inventory.read',
  params: { limit: { type: 'number', min: 1, max: 50, default: 20 } },
  async execute(ctx, params) {
    const limit = Math.min(Math.max(Number(params.limit) || 20, 1), 50);
    const { rows } = await query(
      ctx,
      `SELECT p.sku, p.name, p.min_stock_level, p.reorder_qty,
              COALESCE(SUM(ib.qty_on_hand - ib.qty_reserved), 0) AS available
         FROM products p
         LEFT JOIN inventory_balances ib ON ib.product_id = p.id
        WHERE p.organization_id = $1 AND p.is_active AND p.min_stock_level > 0
        GROUP BY p.id, p.sku, p.name, p.min_stock_level, p.reorder_qty
       HAVING COALESCE(SUM(ib.qty_on_hand - ib.qty_reserved), 0) <= p.min_stock_level
        ORDER BY (p.min_stock_level - COALESCE(SUM(ib.qty_on_hand - ib.qty_reserved), 0)) DESC
        LIMIT $2`,
      [ctx.organizationId, limit],
    );
    const lines = rows.map((r) => `${r.name} (${r.sku}): ${qty(r.available)} left (min ${qty(r.min_stock_level)})`);
    const answer = rows.length
      ? `${rows.length} product${rows.length === 1 ? ' is' : 's are'} at or below the minimum level:\n${lines.join('\n')}`
      : 'No products are below their minimum stock level right now.';
    return { answer, answerKind: 'recommendation', data: rows, rowCount: rows.length };
  },
});

tool({
  name: 'reorder_recommendation',
  description: 'Computes reorder proposals from 30-day average demand vs available stock and files them as PENDING recommendations for human approval.',
  permission: 'inventory.read',
  params: { limit: { type: 'number', min: 1, max: 30, default: 15 } },
  async execute(ctx, params, _auth) {
    const limit = Math.min(Math.max(Number(params.limit) || 15, 1), 30);
    // 30-day average daily demand per product (bounded to sold products).
    const demand = await query(
      ctx,
      `SELECT p.id AS product_id, p.sku, p.name, p.min_stock_level, p.reorder_qty,
              COALESCE(SUM(sii.qty), 0) / 30.0 AS avg_daily_demand,
              COALESCE(SUM(ib.qty_on_hand - ib.qty_reserved), 0) AS available
         FROM products p
         LEFT JOIN sales_invoice_items sii ON sii.product_id = p.id
         LEFT JOIN sales_invoices si ON si.id = sii.invoice_id AND si.status = 'completed'
              AND (si.created_at AT TIME ZONE 'Asia/Colombo')::date
                  >= ((now() AT TIME ZONE 'Asia/Colombo')::date - INTERVAL '30 days')
         LEFT JOIN inventory_balances ib ON ib.product_id = p.id
        WHERE p.organization_id = $1 AND p.is_active
        GROUP BY p.id, p.sku, p.name, p.min_stock_level, p.reorder_qty
       HAVING COALESCE(SUM(ib.qty_on_hand - ib.qty_reserved), 0) <= p.min_stock_level * 1.25
        ORDER BY avg_daily_demand DESC
        LIMIT $2`,
      [ctx.organizationId, limit],
    );

    const proposals = [];
    for (const p of demand.rows) {
      const demandQty = Math.max(Number(p.avg_daily_demand) * 14, Number(p.reorder_qty)); // ~2-week cover or the preset reorder qty
      const shortfall = Math.max(Number(p.reorder_qty), Number(p.min_stock_level) * 2 - Number(p.available));
      const proposedQty = Math.max(Math.ceil(demandQty + shortfall - Number(p.available)), Math.ceil(Number(p.reorder_qty)));
      if (proposedQty <= 0) continue;
      const payload = {
        productId: p.product_id,
        sku: p.sku,
        productName: p.name,
        available: Number(p.available),
        minStockLevel: Number(p.min_stock_level),
        avgDailyDemand: Number(Number(p.avg_daily_demand).toFixed(3)),
        proposedQty,
        rationale: `${qty(p.available)} available (min ${qty(p.min_stock_level)}); 30-day average demand ${Number(p.avg_daily_demand).toFixed(2)}/day`,
      };
      // One pending reorder proposal per product — refresh it if it exists.
      const existing = await query(
        ctx,
        `SELECT id FROM ai_recommendations
          WHERE organization_id = $1 AND kind = 'reorder' AND status = 'pending'
            AND payload->>'productId' = $2`,
        [ctx.organizationId, p.product_id],
      );
      if (existing.rows[0]) {
        await query(
          ctx,
          `UPDATE ai_recommendations SET payload = $3, proposed_by_tool = 'reorder_recommendation', created_at = now()
            WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, existing.rows[0].id, JSON.stringify(payload)],
        );
      } else {
        await query(
          ctx,
          `INSERT INTO ai_recommendations (organization_id, kind, payload, proposed_by_tool)
           VALUES ($1, 'reorder', $2, 'reorder_recommendation')`,
          [ctx.organizationId, JSON.stringify(payload)],
        );
      }
      proposals.push(payload);
    }

    const answer = proposals.length
      ? `I drafted ${proposals.length} reorder proposal${proposals.length === 1 ? '' : 's'} (pending your approval under AI → Recommendations):\n` +
        proposals.map((p) => `• ${p.productName} (${p.sku}) — order ${qty(p.proposedQty)} · ${p.rationale}`).join('\n')
      : 'No reorder proposals right now — available stock covers current demand.';
    return { answer, answerKind: 'recommendation', data: proposals, rowCount: proposals.length };
  },
});

tool({
  name: 'demand_forecast',
  description: 'Forecasts expected units-per-day demand for the next 7/14/30 days from recent sales history (moving average + trend).',
  permission: 'inventory.read',
  params: {
    sku: { type: 'string', optional: true },
    horizonDays: { type: 'number', min: 7, max: 30, default: 14 },
  },
  async execute(ctx, params) {
    const horizon = Math.min(Math.max(Number(params.horizonDays) || 14, 7), 30);
    const sku = typeof params.sku === 'string' && params.sku.trim() ? params.sku.trim() : null;
    const { rows } = await query(
      ctx,
      `WITH daily AS (
         SELECT (si.created_at AT TIME ZONE 'Asia/Colombo')::date AS d, SUM(sii.qty) AS q
           FROM sales_invoice_items sii
           JOIN sales_invoices si ON si.id = sii.invoice_id
          WHERE si.organization_id = $1 AND si.status = 'completed'
            AND (si.created_at AT TIME ZONE 'Asia/Colombo')::date
                >= ((now() AT TIME ZONE 'Asia/Colombo')::date - INTERVAL '60 days')
            ${sku ? 'AND EXISTS (SELECT 1 FROM products p WHERE p.id = sii.product_id AND p.sku ILIKE $3)' : ''}
          GROUP BY d
       )
       SELECT
         (SELECT COALESCE(AVG(q), 0) FROM daily WHERE d >= CURRENT_DATE - 7) AS avg_7d,
         (SELECT COALESCE(AVG(q), 0) FROM daily WHERE d >= CURRENT_DATE - 14) AS avg_14d,
         (SELECT COALESCE(SUM(q), 0) FROM daily WHERE d >= CURRENT_DATE - 30) AS total_30d,
         (SELECT COUNT(*)::int FROM daily WHERE d >= CURRENT_DATE - 30) AS active_days_30d`,
      sku ? [ctx.organizationId, horizon, `%${sku}%`] : [ctx.organizationId, horizon],
    );
    const r = rows[0];
    const recent = Number(r.avg_7d);
    const base = Number(r.avg_14d) || recent;
    const trend = recent > 0 && base > 0 ? (recent / base - 1) : 0; // -1..+∞, clipped below
    const dailyForecast = Math.max(base * (1 + Math.min(trend, 0.5) * 0.5), 0);
    const units = Math.round(dailyForecast * horizon);
    const answer =
      `${sku ? `For SKU matching “${sku}”, b` : 'B'}ased on the last 30 days (${r.active_days_30d} active sales days, ` +
      `${qty(r.total_30d)} units sold), average demand is ${qty(base)} units/day and recently ${qty(recent)} units/day. ` +
      `Forecast for the next ${horizon} days: about ${qty(units)} units (≈${qty(dailyForecast.toFixed(1))}/day). ` +
      `This is a statistical estimate from your own sales history — not a guarantee.`;
    return { answer, answerKind: 'forecast', data: { ...r, horizonDays: horizon, forecastUnits: units }, rowCount: 1 };
  },
});

/* ------------------------------------------------------------------ */
/* 3. Receivables & payables                                           */
/* ------------------------------------------------------------------ */

tool({
  name: 'receivables_summary',
  description: 'How much customers owe in total, how much is overdue, and the top debtors.',
  permission: 'customers.credit.view',
  params: { limit: { type: 'number', min: 1, max: 20, default: 10 } },
  async execute(ctx, params) {
    const limit = Math.min(Math.max(Number(params.limit) || 10, 1), 20);
    const totals = await query(
      ctx,
      `SELECT COALESCE(SUM(due_amount), 0) AS total_due,
              COALESCE(SUM(CASE WHEN COALESCE(due_date, (created_at AT TIME ZONE 'Asia/Colombo')::date) < CURRENT_DATE
                            THEN due_amount ELSE 0 END), 0) AS overdue_due
         FROM sales_invoices
        WHERE organization_id = $1 AND status = 'completed' AND due_amount > 0`,
      [ctx.organizationId],
    );
    const top = await query(
      ctx,
      `SELECT c.name, SUM(si.due_amount) AS due_amount,
              COUNT(*)::int AS open_bills,
              MIN(COALESCE(si.due_date, (si.created_at AT TIME ZONE 'Asia/Colombo')::date)) AS oldest_due
         FROM sales_invoices si JOIN customers c ON c.id = si.customer_id
        WHERE si.organization_id = $1 AND si.status = 'completed' AND si.due_amount > 0
        GROUP BY c.name
        ORDER BY due_amount DESC
        LIMIT $2`,
      [ctx.organizationId, limit],
    );
    const t = totals.rows[0];
    const lines = top.rows.map((r) => `• ${r.name} — ${rs(r.due_amount)} (${r.open_bills} bill${r.open_bills === 1 ? '' : 's'}, oldest due ${r.oldest_due})`);
    const answer =
      `Customers owe ${rs(t.total_due)} in total, of which ${rs(t.overdue_due)} is past due.\n` +
      (lines.length ? `Top debtors:\n${lines.join('\n')}` : 'No open credit bills.');
    return { answer, answerKind: 'actuals', data: { totals: t, top: top.rows }, rowCount: top.rows.length };
  },
});

tool({
  name: 'payables_summary',
  description: 'How much the business owes suppliers, how much is overdue, and the top creditors.',
  permission: 'suppliers.read',
  params: { limit: { type: 'number', min: 1, max: 20, default: 10 } },
  async execute(ctx, params) {
    const limit = Math.min(Math.max(Number(params.limit) || 10, 1), 20);
    const totals = await query(
      ctx,
      `SELECT COALESCE(SUM(due_amount), 0) AS total_due,
              COALESCE(SUM(CASE WHEN due_date < CURRENT_DATE THEN due_amount ELSE 0 END), 0) AS overdue_due
         FROM purchase_invoices
        WHERE organization_id = $1 AND status IN ('unpaid', 'partial')`,
      [ctx.organizationId],
    );
    const top = await query(
      ctx,
      `SELECT s.name, SUM(pi.due_amount) AS due_amount, COUNT(*)::int AS open_bills, MIN(pi.due_date) AS oldest_due
         FROM purchase_invoices pi JOIN suppliers s ON s.id = pi.supplier_id
        WHERE pi.organization_id = $1 AND pi.status IN ('unpaid', 'partial')
        GROUP BY s.name
        ORDER BY due_amount DESC
        LIMIT $2`,
      [ctx.organizationId, limit],
    );
    const t = totals.rows[0];
    const lines = top.rows.map((r) => `• ${r.name} — ${rs(r.due_amount)} (${r.open_bills} bill${r.open_bills === 1 ? '' : 's'}, oldest due ${r.oldest_due})`);
    const answer =
      `You owe suppliers ${rs(t.total_due)} in total, of which ${rs(t.overdue_due)} is past due.\n` +
      (lines.length ? `Top creditors:\n${lines.join('\n')}` : 'No open supplier bills.');
    return { answer, answerKind: 'actuals', data: { totals: t, top: top.rows }, rowCount: top.rows.length };
  },
});

/* ------------------------------------------------------------------ */
/* 4. Cash & banking                                                   */
/* ------------------------------------------------------------------ */

tool({
  name: 'cash_position',
  description: 'Cash on hand plus bank balances, and post-dated cheques pending on both sides.',
  permission: 'reports.view',
  params: {},
  async execute(ctx) {
    const { rows } = await query(
      ctx,
      `WITH gl AS (
         SELECT a.system_key, COALESCE(SUM(jl.debit - jl.credit), 0) AS balance
           FROM accounts a
           LEFT JOIN journal_entry_lines jl ON jl.account_id = a.id
           LEFT JOIN journal_entries je ON je.id = jl.entry_id AND je.status = 'posted'
          WHERE a.organization_id = $1 AND a.is_active
          GROUP BY a.system_key
       )
       SELECT
         COALESCE((SELECT balance FROM gl WHERE system_key = 'cash_on_hand'), 0) AS cash_on_hand,
         COALESCE((SELECT balance FROM gl WHERE system_key = 'petty_cash'), 0) AS petty_cash,
         COALESCE((SELECT balance FROM gl WHERE system_key = 'bank_default'), 0) AS bank_default,
         COALESCE((SELECT balance FROM gl WHERE system_key = 'pdc_receivable'), 0) AS pdc_receivable,
         COALESCE((SELECT balance FROM gl WHERE system_key = 'pdc_payable'), 0) AS pdc_payable`,
      [ctx.organizationId],
    );
    const r = rows[0];
    const liquid = Number(r.cash_on_hand) + Number(r.petty_cash) + Number(r.bank_default);
    const answer =
      `Cash on hand ${rs(r.cash_on_hand)}, petty cash ${rs(r.petty_cash)}, main bank ${rs(r.bank_default)} — liquid position ${rs(liquid)}.\n` +
      `Pending PDCs: ${rs(r.pdc_receivable)} receivable, ${rs(r.pdc_payable)} payable (not yet cleared).`;
    return { answer, answerKind: 'actuals', data: { ...r, liquid }, rowCount: 1 };
  },
});

tool({
  name: 'cash_flow_projection',
  description: 'Projects cash in/out for the next 7/14/30/60/90 days from cheque maturity dates, credit due dates and recurring expenses.',
  permission: 'reports.view',
  params: { horizonDays: { type: 'number', min: 7, max: 90, default: 30 } },
  async execute(ctx, params) {
    const horizon = Math.min(Math.max(Number(params.horizonDays) || 30, 7), 90);
    const res = await query(
      ctx,
      `SELECT
        (SELECT COALESCE(SUM(amount), 0) FROM cheques
          WHERE organization_id = $1 AND direction = 'received'
            AND status IN ('received', 'deposited')
            AND due_date BETWEEN CURRENT_DATE AND CURRENT_DATE + $2::int) AS pdc_in,
        (SELECT COALESCE(SUM(amount), 0) FROM cheques
          WHERE organization_id = $1 AND direction = 'issued'
            AND status = 'issued'
            AND due_date BETWEEN CURRENT_DATE AND CURRENT_DATE + $2::int) AS pdc_out,
        (SELECT COALESCE(SUM(due_amount), 0) FROM sales_invoices
          WHERE organization_id = $1 AND status = 'completed' AND due_amount > 0
            AND COALESCE(due_date, (created_at AT TIME ZONE 'Asia/Colombo')::date)
                BETWEEN CURRENT_DATE AND CURRENT_DATE + $2::int) AS credit_in,
        (SELECT COALESCE(SUM(due_amount), 0) FROM purchase_invoices
          WHERE organization_id = $1 AND status IN ('unpaid', 'partial')
            AND due_date BETWEEN CURRENT_DATE AND CURRENT_DATE + $2::int) AS credit_out,
        (SELECT COALESCE(SUM(amount), 0) FROM expenses
          WHERE organization_id = $1 AND recurrence <> 'none' AND next_due IS NOT NULL
            AND next_due BETWEEN CURRENT_DATE AND CURRENT_DATE + $2::int) AS recurring_out`,
      [ctx.organizationId, horizon],
    );
    const r = res.rows[0];
    const inflow = Number(r.pdc_in) + Number(r.credit_in);
    const outflow = Number(r.pdc_out) + Number(r.credit_out) + Number(r.recurring_out);
    const net = inflow - outflow;
    const answer =
      `Projected cash movement over the next ${horizon} days (from your cheque register, credit due dates and recurring expenses):\n` +
      `• Expected in: ${rs(inflow)} (cheques receivable ${rs(r.pdc_in)}, credit due ${rs(r.credit_in)})\n` +
      `• Expected out: ${rs(outflow)} (cheques payable ${rs(r.pdc_out)}, supplier bills ${rs(r.credit_out)}, recurring expenses ${rs(r.recurring_out)})\n` +
      `• Net: ${net >= 0 ? '+' : '−'}${rs(Math.abs(net))}${net >= 0 ? ' — a projected surplus.' : ' — plan collections or delay payments to cover this gap.'} ` +
      `Projection only — actual timing depends on customers paying on time.`;
    return { answer, answerKind: 'forecast', data: { ...r, inflow, outflow, net, horizonDays: horizon }, rowCount: 1 };
  },
});

/* ------------------------------------------------------------------ */
/* 5. Profitability                                                    */
/* ------------------------------------------------------------------ */

tool({
  name: 'profit_summary',
  description: 'Revenue, COGS, gross profit, operating expenses and net profit for a period (from the general ledger).',
  permission: 'reports.financial.view',
  params: { period: { type: 'string', values: ['today', '7d', '30d', 'mtd', 'last_month'], default: 'mtd' } },
  async execute(ctx, params) {
    const period = params.period ?? 'mtd';
    const { rows } = await query(
      ctx,
      `SELECT a.type,
              CASE WHEN a.system_key = 'cogs' THEN 'cogs' ELSE 'other' END AS bucket,
              COALESCE(SUM(jl.credit - jl.debit), 0) AS net_credit
         FROM accounts a
         JOIN journal_entry_lines jl ON jl.account_id = a.id
         JOIN journal_entries je ON je.id = jl.entry_id
        WHERE a.organization_id = $1 AND a.is_active AND je.status = 'posted'
          AND ${periodClause('je.entry_date', period)}
        GROUP BY a.type, bucket`,
      [ctx.organizationId],
    );
    let revenue = 0;
    let cogs = 0;
    let opex = 0;
    for (const r of rows) {
      const v = Number(r.net_credit);
      if (r.type === 'income') revenue += v;        // returns post as debits → net out automatically
      else if (r.bucket === 'cogs') cogs += -v;     // expenses carry debit balance
      else if (r.type === 'expense') opex += -v;
    }
    const gross = revenue - cogs;
    const net = gross - opex;
    const answer =
      `${PERIOD_LABEL[period][0].toUpperCase() + PERIOD_LABEL[period].slice(1)} (general ledger): revenue ${rs(revenue)}, ` +
      `cost of goods sold ${rs(cogs)} → gross profit ${rs(gross)} (${revenue > 0 ? ((gross / revenue) * 100).toFixed(1) : '0'}% margin). ` +
      `Operating expenses ${rs(opex)} → net profit ${rs(net)}.`;
    return { answer, answerKind: 'actuals', data: { revenue, cogs, gross, opex, net }, rowCount: rows.length };
  },
});

tool({
  name: 'expense_summary',
  description: 'Spending by expense category for a period.',
  permission: 'expenses.read',
  params: { period: { type: 'string', values: ['today', '7d', '30d', 'mtd', 'last_month'], default: 'mtd' } },
  async execute(ctx, params) {
    const period = params.period ?? 'mtd';
    const { rows } = await query(
      ctx,
      `SELECT ec.name AS category, SUM(e.amount) AS total, COUNT(*)::int AS entries
         FROM expenses e JOIN expense_categories ec ON ec.id = e.category_id
        WHERE e.organization_id = $1 AND e.status <> 'rejected'
          AND ${periodClause('e.expense_date', period)}
        GROUP BY ec.name
        ORDER BY total DESC
        LIMIT 15`,
      [ctx.organizationId],
    );
    const total = rows.reduce((s, r) => s + Number(r.total), 0);
    const lines = rows.map((r) => `• ${r.category}: ${rs(r.total)} (${r.entries} entr${r.entries === 1 ? 'y' : 'ies'})`);
    const answer = rows.length
      ? `Expenses ${PERIOD_LABEL[period]} total ${rs(total)}:\n${lines.join('\n')}`
      : `No expenses recorded ${PERIOD_LABEL[period]}.`;
    return { answer, answerKind: 'actuals', data: { total, byCategory: rows }, rowCount: rows.length };
  },
});

/* ------------------------------------------------------------------ */
/* 6. Relationships                                                    */
/* ------------------------------------------------------------------ */

tool({
  name: 'customer_insights',
  description: 'Top customers by spending for a period, plus inactive-customer count.',
  permission: 'customers.read',
  params: { period: { type: 'string', values: ['30d', 'mtd', 'last_month'], default: '30d' }, limit: { type: 'number', min: 1, max: 20, default: 10 } },
  async execute(ctx, params) {
    const period = params.period ?? '30d';
    const limit = Math.min(Math.max(Number(params.limit) || 10, 1), 20);
    const top = await query(
      ctx,
      `SELECT c.name, c.phone, SUM(si.total) AS spend, COUNT(*)::int AS visits
         FROM sales_invoices si JOIN customers c ON c.id = si.customer_id
        WHERE si.organization_id = $1 AND si.status = 'completed'
          AND ${periodClause('(si.created_at AT TIME ZONE \'Asia/Colombo\')', period)}
        GROUP BY c.name, c.phone
        ORDER BY spend DESC
        LIMIT $2`,
      [ctx.organizationId, limit],
    );
    const inactive = await query(
      ctx,
      `SELECT COUNT(*)::int AS n FROM customers c
        WHERE c.organization_id = $1 AND c.is_active AND c.customer_type <> 'walk_in'
          AND NOT EXISTS (
            SELECT 1 FROM sales_invoices si
             WHERE si.customer_id = c.id AND si.status = 'completed'
               AND (si.created_at AT TIME ZONE 'Asia/Colombo')::date >= CURRENT_DATE - 60
          )`,
      [ctx.organizationId],
    );
    const lines = top.rows.map((r, i) => `${i + 1}. ${r.name} — ${rs(r.spend)} over ${r.visits} visit${r.visits === 1 ? '' : 's'}${r.phone ? ` (${r.phone})` : ''}`);
    const answer =
      (top.rows.length ? `Top customers ${PERIOD_LABEL[period]}:\n${lines.join('\n')}` : `No named-customer sales ${PERIOD_LABEL[period]}.`) +
      `\n${inactive.rows[0].n} active customer${inactive.rows[0].n === 1 ? '' : 's'} have not purchased in 60+ days — worth a win-back call (see CRM).`;
    return { answer, answerKind: 'actuals', data: { top: top.rows, inactiveCount: inactive.rows[0].n }, rowCount: top.rows.length };
  },
});

tool({
  name: 'supplier_insights',
  description: 'Outstanding balances and bill counts per supplier.',
  permission: 'suppliers.read',
  params: { limit: { type: 'number', min: 1, max: 20, default: 10 } },
  async execute(ctx, params) {
    const limit = Math.min(Math.max(Number(params.limit) || 10, 1), 20);
    const { rows } = await query(
      ctx,
      `SELECT s.name, s.phone, SUM(pi.due_amount) AS due_amount, COUNT(*)::int AS open_bills,
              SUM(CASE WHEN pi.due_date < CURRENT_DATE THEN pi.due_amount ELSE 0 END) AS overdue
         FROM purchase_invoices pi JOIN suppliers s ON s.id = pi.supplier_id
        WHERE pi.organization_id = $1 AND pi.status IN ('unpaid', 'partial')
        GROUP BY s.name, s.phone
        ORDER BY due_amount DESC
        LIMIT $2`,
      [ctx.organizationId, limit],
    );
    const lines = rows.map((r) => `• ${r.name} — ${rs(r.due_amount)} open${Number(r.overdue) > 0 ? ` (overdue ${rs(r.overdue)})` : ''}`);
    const answer = rows.length
      ? `Supplier balances:\n${lines.join('\n')}`
      : 'All supplier bills are settled — nothing outstanding.';
    return { answer, answerKind: 'actuals', data: rows, rowCount: rows.length };
  },
});

tool({
  name: 'promotion_effectiveness',
  description: 'Active promotions and the units their products sold in the last 30 days.',
  permission: 'promotions.read',
  params: {},
  async execute(ctx) {
    const { rows } = await query(
      ctx,
      `SELECT pr.id, pr.name, pr.promo_type, pr.value, pr.status,
              COALESCE(pr.ends_on::text, 'no end date') AS ends_on,
              COALESCE((SELECT SUM(sii.qty) FROM promotion_products pp
                 JOIN sales_invoice_items sii ON sii.product_id = pp.product_id
                 JOIN sales_invoices si ON si.id = sii.invoice_id AND si.status = 'completed'
                  AND (si.created_at AT TIME ZONE 'Asia/Colombo')::date >= CURRENT_DATE - 30
                WHERE pp.promotion_id = pr.id), 0) AS units_last_30d
         FROM promotions pr
        WHERE pr.organization_id = $1 AND pr.status = 'active'
        ORDER BY units_last_30d DESC
        LIMIT 20`,
      [ctx.organizationId],
    );
    const lines = rows.map((r) => `• ${r.name} (${r.promo_type}) — ${qty(r.units_last_30d)} units sold in 30 days, ends ${r.ends_on}`);
    const answer = rows.length
      ? `Active promotions:\n${lines.join('\n')}`
      : 'No active promotions. Consider one for slow-moving stock.';
    return { answer, answerKind: 'actuals', data: rows, rowCount: rows.length };
  },
});

/* ------------------------------------------------------------------ */
/* 7. Simulation & risk                                                */
/* ------------------------------------------------------------------ */

tool({
  name: 'business_simulation',
  description: 'What-if simulation: change price %, volume % and cost % against this month\u2019s GL baseline and see the profit impact.',
  permission: 'reports.financial.view',
  params: {
    priceChangePct: { type: 'number', min: -50, max: 50, default: 0 },
    volumeChangePct: { type: 'number', min: -50, max: 100, default: 0 },
    costChangePct: { type: 'number', min: -50, max: 50, default: 0 },
  },
  async execute(ctx, params) {
    const p = (v) => Math.min(Math.max(Number(v) || 0, -50), 100);
    const pricePct = p(params.priceChangePct) / 100;
    const volumePct = Math.min(p(params.volumeChangePct), 100) / 100;
    const costPct = Math.min(p(params.costChangePct), 50) / 100;
    const baseline = await query(
      ctx,
      `SELECT
         COALESCE((SELECT SUM(jl.credit - jl.debit) FROM journal_entry_lines jl
            JOIN accounts a ON a.id = jl.account_id
            JOIN journal_entries je ON je.id = jl.entry_id AND je.status = 'posted'
           WHERE a.organization_id = $1 AND a.type = 'income'
             AND je.entry_date >= date_trunc('month', (now() AT TIME ZONE 'Asia/Colombo'))::date), 0) AS revenue,
         COALESCE((SELECT SUM(jl.debit - jl.credit) FROM journal_entry_lines jl
            JOIN accounts a ON a.id = jl.account_id
            JOIN journal_entries je ON je.id = jl.entry_id AND je.status = 'posted'
           WHERE a.organization_id = $1 AND a.system_key = 'cogs'
             AND je.entry_date >= date_trunc('month', (now() AT TIME ZONE 'Asia/Colombo'))::date), 0) AS cogs`,
      [ctx.organizationId],
    );
    const b = baseline.rows[0];
    const revenue = Number(b.revenue);
    const cogs = Number(b.cogs);
    const opex = 0; // simulation isolates trade margins; fixed costs don't scale with volume
    const simRevenue = revenue * (1 + volumePct) * (1 + pricePct);
    const simCogs = cogs * (1 + volumePct) * (1 + costPct);
    const currentProfit = revenue - cogs - opex;
    const simProfit = simRevenue - simCogs - opex;
    const delta = simProfit - currentProfit;
    const answer =
      `What-if simulation against this month\u2019s baseline (revenue ${rs(revenue)}, COGS ${rs(cogs)}):\n` +
      `• Prices ${pricePct >= 0 ? '+' : ''}${(pricePct * 100).toFixed(1)}%, volume ${volumePct >= 0 ? '+' : ''}${(volumePct * 100).toFixed(1)}%, unit costs ${costPct >= 0 ? '+' : ''}${(costPct * 100).toFixed(1)}%\n` +
      `• Simulated revenue ${rs(simRevenue)}, COGS ${rs(simCogs)} → gross profit ${rs(simProfit)}\n` +
      `• vs current ${rs(currentProfit)} → change of ${delta >= 0 ? '+' : '−'}${rs(Math.abs(delta))}.\n` +
      `Assumptions: demand moves with volume but ignores elasticity (a 10% price rise may itself reduce volume), fixed costs unchanged. Use it as a direction, not a promise.`;
    return {
      answer, answerKind: 'forecast',
      data: { revenue, cogs, simRevenue, simCogs, currentProfit, simProfit, delta },
      rowCount: 1,
    };
  },
});

tool({
  name: 'risk_alerts',
  description: 'Composite risk scan: low stock, overdue credit, cheques clearing in 3 days, uncleared sync conflicts.',
  permission: 'reports.view',
  params: {},
  async execute(ctx) {
    const res = await query(
      ctx,
      `SELECT
        (SELECT COUNT(*)::int FROM products p
          WHERE p.organization_id = $1 AND p.is_active AND p.min_stock_level > 0
            AND COALESCE((SELECT SUM(ib.qty_on_hand - ib.qty_reserved) FROM inventory_balances ib WHERE ib.product_id = p.id), 0) <= p.min_stock_level) AS low_stock_count,
        (SELECT COALESCE(SUM(si.due_amount), 0) FROM sales_invoices si
          WHERE si.organization_id = $1 AND si.status = 'completed' AND si.due_amount > 0
            AND COALESCE(si.due_date, (si.created_at AT TIME ZONE 'Asia/Colombo')::date) < CURRENT_DATE) AS overdue_ar,
        (SELECT COUNT(*)::int FROM cheques
          WHERE organization_id = $1 AND status IN ('received', 'deposited', 'issued')
            AND due_date BETWEEN CURRENT_DATE AND CURRENT_DATE + 3) AS cheques_due_soon,
        (SELECT COUNT(*)::int FROM sync_events WHERE organization_id = $1 AND status = 'conflict') AS sync_conflicts`,
      [ctx.organizationId],
    );
    const r = res.rows[0];
    const risks = [];
    if (r.low_stock_count > 0) risks.push(`${r.low_stock_count} product${r.low_stock_count === 1 ? '' : 's'} at/below minimum stock`);
    if (Number(r.overdue_ar) > 0) risks.push(`${rs(r.overdue_ar)} of credit sales past due`);
    if (r.cheques_due_soon > 0) risks.push(`${r.cheques_due_soon} cheque${r.cheques_due_soon === 1 ? '' : 's'} clearing within 3 days`);
    if (r.sync_conflicts > 0) risks.push(`${r.sync_conflicts} offline sale conflict${r.sync_conflicts === 1 ? '' : 's'} awaiting review`);
    const answer = risks.length
      ? `Risk scan found ${risks.length} area${risks.length === 1 ? '' : 's'} needing attention:\n${risks.map((x) => `• ${x}`).join('\n')}`
      : 'Risk scan is clean — no low stock, overdue credit, imminent cheque clearings or sync conflicts.';
    return { answer, answerKind: 'recommendation', data: r, rowCount: risks.length };
  },
});

export const AI_TOOLS = tools;

export function toolCatalogFor(permissions) {
  return AI_TOOLS
    .filter((t) => !permissions || permissions.has(t.permission))
    .map((t) => ({
      name: t.name,
      description: t.description,
      permission: t.permission,
      params: t.params,
    }));
}

export function getTool(name) {
  return AI_TOOLS.find((t) => t.name === name) ?? null;
}

/**
 * Execute a tool with permission gate + audit logging (spec §21).
 * Every call — chat-planned or direct — flows through here.
 *
 * @returns {Promise<{tool: string, answer: string, answerKind: string,
 *                    data: unknown, rowCount: number, latencyMs: number}>}
 */
export async function runTool({ ctx, auth, toolName, args = {}, conversationId = null, messageId = null }) {
  const def = getTool(toolName);
  if (!def) throw conflict(`Unknown AI tool "${toolName}"`);
  const permissions = auth?.permissions instanceof Set ? auth.permissions : null;
  if (permissions && !permissions.has(def.permission)) {
    throw conflict(`The "${toolName}" tool needs the "${def.permission}" permission`);
  }
  const started = Date.now();
  const result = await def.execute(ctx, args, auth);
  const latencyMs = Date.now() - started;
  await query(
    ctx,
    `INSERT INTO ai_tool_logs
       (organization_id, user_id, conversation_id, message_id, tool_name, arguments, row_count, latency_ms)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)`,
    [
      ctx.organizationId, ctx.userId ?? null, conversationId, messageId,
      def.name, JSON.stringify(args ?? {}), result.rowCount ?? 0, latencyMs,
    ],
  );
  return { tool: def.name, answer: result.answer, answerKind: result.answerKind, data: result.data ?? null, rowCount: result.rowCount ?? 0, latencyMs };
}
