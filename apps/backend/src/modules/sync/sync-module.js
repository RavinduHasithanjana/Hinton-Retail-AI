/**
 * Phase 5 — Offline-First POS Sync Engine (`/api/v1/sync`).
 *
 * - GET  /sync/snapshot          : compact branch catalog + stock + customers for local SQLite
 * - POST /sync/push              : idempotent batch upload of offline cash sales;
 *                                  detects price drift & stock oversold conflicts without
 *                                  blocking valid sales in the same batch
 * - GET  /sync/summary           : org-wide sync & conflict counts
 * - GET  /sync/events            : administrative reconciliation queue (`sync.manage`)
 * - POST /sync/events/:id/resolve: resolve conflicts (`apply_current_price`,
 *                                  `apply_allow_negative_stock`, or `discard`)
 */
import { Router } from 'express';
import {
  idParamSchema,
  resolveSyncConflictSchema,
  syncEventQuerySchema,
  syncPushSchema,
  syncSnapshotQuerySchema,
} from '@hinton/validation';
import {
  addMoney,
  applyPercent,
  compareMoney,
  multiplyQtyPrice,
  subtractMoney,
} from '@hinton/shared-utils';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query, tx } from '../../database/pool.js';
import { conflict, notFound } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';
import { SalesService } from '../sales/sales-service.js';

/** Pure helper exported for unit testing price-drift detection. */
export function findPriceDrifts(items, productById, priceColumn) {
  const drifts = [];
  for (const item of items) {
    const p = productById.get(item.productId);
    if (!p) continue;
    const currentPrice = String(p[priceColumn]);
    if (compareMoney(item.expectedUnitPrice, currentPrice) !== 0) {
      drifts.push({
        productId: item.productId,
        sku: p.sku,
        productName: p.name,
        qty: item.qty,
        offlinePrice: item.expectedUnitPrice,
        currentPrice,
      });
    }
  }
  return drifts;
}

/** Pure helper computing exact server-side sale total for current-price resolution. */
export function computeCurrentBillTotal(items, productById, priceColumn, invoiceDiscount = '0.00', deliveryCharge = '0.00') {
  let subtotal = '0.00';
  let itemDiscountTotal = '0.00';
  let taxTotal = '0.00';
  for (const item of items) {
    const p = productById.get(item.productId);
    if (!p) continue;
    const gross = multiplyQtyPrice(item.qty, String(p[priceColumn]));
    const disc = applyPercent(gross, String(item.discountPct ?? 0));
    const net = subtractMoney(gross, disc);
    const tax = Number(p.tax_rate) > 0 ? applyPercent(net, String(p.tax_rate)) : '0.00';
    subtotal = addMoney(subtotal, gross);
    itemDiscountTotal = addMoney(itemDiscountTotal, disc);
    taxTotal = addMoney(taxTotal, tax);
  }
  const preDisc = addMoney(addMoney(subtractMoney(subtotal, itemDiscountTotal), taxTotal), deliveryCharge);
  const total = subtractMoney(preDisc, invoiceDiscount);
  return compareMoney(total, '0.00') < 0 ? '0.00' : total;
}

class SyncService {
  constructor({ salesService = new SalesService() } = {}) {
    this.sales = salesService;
  }

  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  /** Compact catalog + branch stock + customers snapshot for local SQLite cache. */
  async snapshot({ auth, branchId }) {
    const ctx = this.#ctx(auth);

    // Resolve branch (explicit → bound branch → PDR / first active branch).
    let branch;
    const targetBranchId = branchId ?? auth.branchId ?? null;
    if (targetBranchId) {
      const res = await query(
        ctx,
        `SELECT id, code, name FROM branches
          WHERE organization_id = $1 AND id = $2 AND is_active`,
        [ctx.organizationId, targetBranchId],
      );
      branch = res.rows[0];
    } else {
      const res = await query(
        ctx,
        `SELECT id, code, name FROM branches
          WHERE organization_id = $1 AND is_active
          ORDER BY (code = 'PDR') DESC, code ASC
          LIMIT 1`,
        [ctx.organizationId],
      );
      branch = res.rows[0];
    }
    if (!branch) throw notFound('No active branch found for snapshot');

    const whRes = await query(
      ctx,
      `SELECT id, code, name FROM warehouses
        WHERE organization_id = $1 AND branch_id = $2 AND is_active
        ORDER BY code ASC LIMIT 1`,
      [ctx.organizationId, branch.id],
    );
    const warehouse = whRes.rows[0] ?? null;

    const [orgRes, productsRes, customersRes] = await Promise.all([
      query(
        ctx,
        `SELECT id, name, legal_name, address, phone, tax_number, default_currency
           FROM organizations WHERE id = $1`,
        [ctx.organizationId],
      ),
      query(
        ctx,
        `SELECT p.id, p.sku, p.barcode, p.name, p.retail_price, p.wholesale_price,
                p.contractor_price, p.min_sell_price, p.tax_rate, p.is_active,
                u.abbreviation AS unit_abbr,
                COALESCE(ib.qty_on_hand, 0) AS qty_on_hand,
                COALESCE(ib.qty_reserved, 0) AS qty_reserved
           FROM products p
           JOIN units u ON u.id = p.unit_id
           LEFT JOIN inventory_balances ib
                  ON ib.product_id = p.id AND ib.warehouse_id = $2
          WHERE p.organization_id = $1 AND p.is_active
          ORDER BY lower(p.name) ASC`,
        [ctx.organizationId, warehouse?.id ?? null],
      ),
      query(
        ctx,
        `SELECT id, code, name, phone, customer_type, price_kind
           FROM customers
          WHERE organization_id = $1 AND is_active AND customer_type <> 'walk_in'
          ORDER BY lower(name) ASC
          LIMIT 1000`,
        [ctx.organizationId],
      ),
    ]);

    return {
      snapshot_at: new Date().toISOString(),
      organization: orgRes.rows[0] ?? null,
      branch,
      warehouse,
      products: productsRes.rows,
      customers: customersRes.rows,
    };
  }

  async #loadProductsAndPriceColumn(ctx, event) {
    let priceKind = 'retail';
    if (event.customerId) {
      const cRes = await query(
        ctx,
        `SELECT price_kind FROM customers WHERE organization_id = $1 AND id = $2`,
        [ctx.organizationId, event.customerId],
      );
      if (cRes.rows[0]) priceKind = cRes.rows[0].price_kind;
    }
    const priceColumn = `${priceKind}_price`;
    const productIds = [...new Set(event.items.map((i) => i.productId))];
    const pRes = await query(
      ctx,
      `SELECT id, sku, name, is_active, retail_price, wholesale_price,
              contractor_price, min_sell_price, tax_rate
         FROM products
        WHERE organization_id = $1 AND id = ANY($2::uuid[])`,
      [ctx.organizationId, productIds],
    );
    return {
      priceColumn,
      productById: new Map(pRes.rows.map((p) => [p.id, p])),
    };
  }

  /** Idempotent batch upload of offline POS sales with conflict capture. */
  async push({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const results = [];
    let applied = 0;
    let conflicts = 0;
    let replayed = 0;

    for (const event of input.events) {
      // 1. Idempotency check in sync_events first.
      const existingRes = await query(
        ctx,
        `SELECT * FROM sync_events
          WHERE organization_id = $1 AND idempotency_key = $2`,
        [ctx.organizationId, event.idempotencyKey],
      );
      const existing = existingRes.rows[0];
      if (existing) {
        replayed += 1;
        results.push({
          idempotency_key: event.idempotencyKey,
          local_receipt_no: event.localReceiptNo,
          status: existing.status,
          replayed: true,
          sync_event_id: existing.id,
          invoice_id: existing.applied_invoice_id,
          invoice_no: existing.applied_invoice_no,
          conflict_code: existing.conflict_code,
          conflict_details: existing.conflict_details,
        });
        continue;
      }

      // 2. Price-drift check before executing sale.
      const { priceColumn, productById } = await this.#loadProductsAndPriceColumn(ctx, event);
      const drifts = findPriceDrifts(event.items, productById, priceColumn);
      if (drifts.length > 0) {
        const currentTotal = computeCurrentBillTotal(
          event.items, productById, priceColumn, event.invoiceDiscount, event.deliveryCharge,
        );
        const conflictDetails = {
          message: 'Product price changed while terminal was offline',
          offlineTotal: event.offlineTotal,
          currentServerTotal: currentTotal,
          drifts,
        };
        const ins = await query(
          ctx,
          `INSERT INTO sync_events
             (organization_id, branch_id, device_key, batch_id, event_kind, idempotency_key,
              local_receipt_no, occurred_at, payload, status, conflict_code, conflict_details, created_by)
           VALUES ($1,$2,$3,$4,'offline_sale',$5,$6,$7,$8::jsonb,'conflict','PRICE_DRIFT',$9::jsonb,$10)
           RETURNING id`,
          [
            ctx.organizationId, event.branchId, input.deviceKey, input.batchId,
            event.idempotencyKey, event.localReceiptNo, event.occurredAt,
            JSON.stringify(event), JSON.stringify(conflictDetails), ctx.userId,
          ],
        );
        conflicts += 1;
        results.push({
          idempotency_key: event.idempotencyKey,
          local_receipt_no: event.localReceiptNo,
          status: 'conflict',
          replayed: false,
          sync_event_id: ins.rows[0].id,
          conflict_code: 'PRICE_DRIFT',
          conflict_details: conflictDetails,
        });
        continue;
      }

      // 3. Execute atomic sale through SalesService (locks stock, posts movements + Phase 3 GL).
      const saleInput = {
        branchId: event.branchId,
        customerId: event.customerId ?? null,
        items: event.items.map((i) => ({
          productId: i.productId,
          qty: i.qty,
          discountPct: i.discountPct ?? 0,
        })),
        invoiceDiscount: event.invoiceDiscount,
        deliveryCharge: event.deliveryCharge,
        payments: event.payments,
      };

      try {
        const saleRes = await this.sales.createSale({
          auth,
          input: saleInput,
          idempotencyKey: event.idempotencyKey,
          requestId,
          ip,
        });
        const invoice = saleRes.data;
        const ins = await query(
          ctx,
          `INSERT INTO sync_events
             (organization_id, branch_id, device_key, batch_id, event_kind, idempotency_key,
              local_receipt_no, occurred_at, payload, status, applied_invoice_id, applied_invoice_no, created_by)
           VALUES ($1,$2,$3,$4,'offline_sale',$5,$6,$7,$8::jsonb,'applied',$9,$10,$11)
           RETURNING id`,
          [
            ctx.organizationId, event.branchId, input.deviceKey, input.batchId,
            event.idempotencyKey, event.localReceiptNo, event.occurredAt,
            JSON.stringify(event), invoice.id, invoice.invoice_no, ctx.userId,
          ],
        );
        applied += 1;
        results.push({
          idempotency_key: event.idempotencyKey,
          local_receipt_no: event.localReceiptNo,
          status: 'applied',
          replayed: saleRes.replayed,
          sync_event_id: ins.rows[0].id,
          invoice_id: invoice.id,
          invoice_no: invoice.invoice_no,
        });
      } catch (err) {
        const code = err?.code || 'SYNC_ERROR';
        const conflictDetails = {
          message: err?.message || 'Offline sale could not be applied automatically',
          details: err?.details ?? null,
        };
        const ins = await query(
          ctx,
          `INSERT INTO sync_events
             (organization_id, branch_id, device_key, batch_id, event_kind, idempotency_key,
              local_receipt_no, occurred_at, payload, status, conflict_code, conflict_details, created_by)
           VALUES ($1,$2,$3,$4,'offline_sale',$5,$6,$7,$8::jsonb,'conflict',$9,$10::jsonb,$11)
           RETURNING id`,
          [
            ctx.organizationId, event.branchId, input.deviceKey, input.batchId,
            event.idempotencyKey, event.localReceiptNo, event.occurredAt,
            JSON.stringify(event), code, JSON.stringify(conflictDetails), ctx.userId,
          ],
        );
        conflicts += 1;
        results.push({
          idempotency_key: event.idempotencyKey,
          local_receipt_no: event.localReceiptNo,
          status: 'conflict',
          replayed: false,
          sync_event_id: ins.rows[0].id,
          conflict_code: code,
          conflict_details: conflictDetails,
        });
      }
    }

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'sync.batch_pushed', entityType: 'sync_batch',
      requestId, ip,
      after: { deviceKey: input.deviceKey, batchId: input.batchId, applied, conflicts, replayed },
    });

    return {
      batch_id: input.batchId,
      summary: { applied, conflicts, replayed },
      results,
    };
  }

  async summary({ auth }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT
         COUNT(*) FILTER (WHERE status = 'applied')::int AS applied_count,
         COUNT(*) FILTER (WHERE status = 'conflict')::int AS conflict_count,
         COUNT(*) FILTER (WHERE status = 'resolved')::int AS resolved_count,
         COUNT(*) FILTER (WHERE status = 'discarded')::int AS discarded_count,
         MAX(created_at) AS last_sync_at
         FROM sync_events
        WHERE organization_id = $1`,
      [ctx.organizationId],
    );
    return rows[0];
  }

  async listEvents({ auth, status, deviceKey, search, page, pageSize }) {
    const ctx = this.#ctx(auth);
    const params = [ctx.organizationId];
    let where = `WHERE se.organization_id = $1`;
    if (status) { params.push(status); where += ` AND se.status = $${params.length}`; }
    if (deviceKey) { params.push(deviceKey); where += ` AND se.device_key = $${params.length}`; }
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      where += ` AND (lower(se.local_receipt_no) LIKE $${params.length}
                     OR lower(COALESCE(se.applied_invoice_no, '')) LIKE $${params.length}
                     OR lower(se.device_key) LIKE $${params.length})`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);

    const { rows } = await query(
      ctx,
      `SELECT se.*, b.code AS branch_code, b.name AS branch_name,
              u.full_name AS created_by_name, ru.full_name AS resolved_by_name,
              COUNT(*) OVER() AS _total
         FROM sync_events se
         JOIN branches b ON b.id = se.branch_id
         LEFT JOIN users u ON u.id = se.created_by
         LEFT JOIN users ru ON ru.id = se.resolved_by
        ${where}
        ORDER BY (se.status = 'conflict') DESC, se.created_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const total = rows.length > 0 ? Number(rows[0]._total) : 0;
    for (const r of rows) delete r._total;
    return {
      rows,
      pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
    };
  }

  /** Administrative conflict resolution: apply_current_price, apply_allow_negative_stock, or discard. */
  async resolve({ auth, eventId, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const existingRes = await query(
      ctx,
      `SELECT * FROM sync_events WHERE organization_id = $1 AND id = $2`,
      [ctx.organizationId, eventId],
    );
    const ev = existingRes.rows[0];
    if (!ev) throw notFound('Sync event not found');
    if (ev.status !== 'conflict') {
      throw conflict(`Sync event is already in state "${ev.status}"`);
    }

    if (input.action === 'discard') {
      const { rows } = await query(
        ctx,
        `UPDATE sync_events
            SET status = 'discarded', resolved_by = $2, resolved_at = now(),
                resolution_note = $3, updated_at = now()
          WHERE id = $1
         RETURNING *`,
        [eventId, ctx.userId, input.note],
      );
      await recordAudit({
        organizationId: ctx.organizationId, userId: ctx.userId,
        action: 'sync.conflict_discarded', entityType: 'sync_event', entityId: eventId,
        requestId, ip, after: { localReceiptNo: ev.local_receipt_no, note: input.note },
      });
      return rows[0];
    }

    const payload = ev.payload;

    // For oversold stock, post an explicit reconciliation cover adjustment so the
    // physical sale (goods already handed over offline) can post cleanly while
    // flagging the exact discrepancy in the immutable stock ledger.
    if (input.action === 'apply_allow_negative_stock') {
      await tx(ctx, async (client) => {
        const whRes = await client.query(
          `SELECT id FROM warehouses
            WHERE organization_id = $1 AND branch_id = $2 AND is_active
            ORDER BY code ASC LIMIT 1`,
          [ctx.organizationId, payload.branchId],
        );
        const warehouseId = whRes.rows[0]?.id;
        if (!warehouseId) throw notFound('Branch warehouse not found');

        for (const item of payload.items) {
          await client.query(
            `INSERT INTO inventory_balances (organization_id, warehouse_id, product_id, qty_on_hand, avg_cost)
             VALUES ($1, $2, $3, 0, 0)
             ON CONFLICT (warehouse_id, product_id) DO NOTHING`,
            [ctx.organizationId, warehouseId, item.productId],
          );
          const bRes = await client.query(
            `SELECT id, qty_on_hand, qty_reserved, avg_cost
               FROM inventory_balances
              WHERE warehouse_id = $1 AND product_id = $2
              FOR UPDATE`,
            [warehouseId, item.productId],
          );
          const b = bRes.rows[0];
          const available = Number(b.qty_on_hand) - Number(b.qty_reserved);
          const needed = Number(item.qty);
          if (available < needed) {
            const cover = needed - available;
            const newQty = Number(b.qty_on_hand) + cover;
            await client.query(
              `UPDATE inventory_balances SET qty_on_hand = $2, updated_at = now() WHERE id = $1`,
              [b.id, String(newQty)],
            );
            await client.query(
              `INSERT INTO stock_movements
                 (organization_id, product_id, warehouse_id, movement_type, qty_delta,
                  unit_cost, ref_type, ref_id, balance_after, performed_by, note)
               VALUES ($1,$2,$3,'adjustment',$4,$5,'sync_reconcile',$6,$7,$8,$9)`,
              [
                ctx.organizationId, item.productId, warehouseId, String(cover),
                b.avg_cost, ev.id, String(newQty), ctx.userId,
                `Offline sync stock cover (${ev.local_receipt_no}): ${input.note}`,
              ],
            );
          }
        }
      });
    }

    // Recompute exact current server total so cash payment matches live prices cleanly.
    const { priceColumn, productById } = await this.#loadProductsAndPriceColumn(ctx, payload);
    const serverTotal = computeCurrentBillTotal(
      payload.items, productById, priceColumn, payload.invoiceDiscount, payload.deliveryCharge,
    );

    const saleRes = await this.sales.createSale({
      auth,
      input: {
        branchId: payload.branchId,
        customerId: payload.customerId ?? null,
        items: payload.items.map((i) => ({
          productId: i.productId,
          qty: i.qty,
          discountPct: i.discountPct ?? 0,
        })),
        invoiceDiscount: payload.invoiceDiscount,
        deliveryCharge: payload.deliveryCharge,
        payments: [{ method: 'cash', amount: serverTotal, reference: `Offline ${ev.local_receipt_no}` }],
      },
      idempotencyKey: `${ev.idempotency_key}:resolved`,
      requestId,
      ip,
    });
    const invoice = saleRes.data;

    const { rows } = await query(
      ctx,
      `UPDATE sync_events
          SET status = 'resolved',
              applied_invoice_id = $2,
              applied_invoice_no = $3,
              resolved_by = $4,
              resolved_at = now(),
              resolution_note = $5,
              updated_at = now()
        WHERE id = $1
       RETURNING *`,
      [eventId, invoice.id, invoice.invoice_no, ctx.userId, `${input.action}: ${input.note}`],
    );

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'sync.conflict_resolved', entityType: 'sync_event', entityId: eventId,
      requestId, ip,
      after: {
        action: input.action,
        localReceiptNo: ev.local_receipt_no,
        invoiceNo: invoice.invoice_no,
        note: input.note,
      },
    });
    return rows[0];
  }
}

export function buildSyncRouter() {
  const service = new SyncService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/snapshot',
    requirePermission('sales.write'),
    validate('query', syncSnapshotQuerySchema),
    async (req, res, next) => {
      try {
        res.json({ data: await service.snapshot({ auth: req.auth, branchId: req.query.branchId }) });
      } catch (err) { next(err); }
    },
  );

  router.post(
    '/push',
    requirePermission('sales.write'),
    validate('body', syncPushSchema),
    async (req, res, next) => {
      try {
        const result = await service.push({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.json({ data: result });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/summary',
    requirePermission('sales.read'),
    async (req, res, next) => {
      try {
        res.json({ data: await service.summary({ auth: req.auth }) });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/events',
    requirePermission('sync.manage'),
    validate('query', syncEventQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.listEvents({
          auth: req.auth,
          status: req.query.status,
          deviceKey: req.query.deviceKey,
          search: req.query.search,
          page: req.query.page,
          pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );

  router.post(
    '/events/:id/resolve',
    requirePermission('sync.manage'),
    validate('params', idParamSchema),
    validate('body', resolveSyncConflictSchema),
    async (req, res, next) => {
      try {
        const resolved = await service.resolve({
          auth: req.auth, eventId: req.params.id, input: req.body,
          requestId: req.requestId, ip: req.ip,
        });
        res.json({ data: resolved });
      } catch (err) { next(err); }
    },
  );

  return router;
}

export { SyncService };
