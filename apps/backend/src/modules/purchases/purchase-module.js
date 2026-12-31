/**
 * Purchasing module — purchase orders, goods received notes, supplier
 * invoices (bills with credit periods) and supplier payments.
 *
 * Receiving stock (GRN) is the inventory cost engine:
 *   - landed costs (transport, unloading) are allocated across lines by
 *     value or by quantity, producing an effective unit cost per line;
 *   - inventory balances are locked FOR UPDATE, updated, and the immutable
 *     'grn' movements are posted in the same transaction;
 *   - avg_cost is recomputed as a weighted average.
 */
import { registerInvoiceScan } from './scan-invoice.js';
import { Router } from 'express';
import {
  createGrnSchema,
  createPurchaseInvoiceSchema,
  createPurchaseOrderSchema,
  createSupplierPaymentSchema,
  grnQuerySchema,
  idParamSchema,
  poQuerySchema,
  purchaseInvoiceQuerySchema,
  supplierPaymentQuerySchema,
} from '@hinton/validation';
import { assertInventoryBranch, authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query, tx } from '../../database/pool.js';
import { addMoney, compareMoney, subtractMoney } from '@hinton/shared-utils';
import { add4, div4, mul4, weightedAverageCost } from '../../utils/decimal4.js';
import { conflict, notFound, validationFailed } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';
import { SupplierRepository } from '../suppliers/supplier-module.js';
import {
  colomboToday,
  insertBankTransactionTx,
  postJournalEntryTx,
  resolveBankAccountTx,
} from '../accounting/journal-poster.js';

const domainError = (status, code, message, details) =>
  Object.assign(new Error(message), { status, code, details });

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------
class PurchaseRepository {
  // ---------- shared lookups ----------
  async findBranchWarehouse(client, organizationId, branchId) {
    const { rows } = await client.query(
      `SELECT w.id, w.code, w.name FROM warehouses w
        WHERE w.organization_id = $1 AND w.branch_id = $2 AND w.is_active
        ORDER BY w.code LIMIT 1`,
      [organizationId, branchId],
    );
    return rows[0] ?? null;
  }

  async findProducts(client, organizationId, productIds) {
    const { rows } = await client.query(
      `SELECT id, sku, name, is_active FROM products
        WHERE organization_id = $1 AND id = ANY($2::uuid[])`,
      [organizationId, productIds],
    );
    return rows;
  }

  async nextDocumentNo(client, organizationId, branchId, kind, prefix) {
    const { rows } = await client.query(
      `INSERT INTO document_sequences (organization_id, branch_id, kind, next_val)
       VALUES ($1, $2, $3, 2)
       ON CONFLICT (organization_id, branch_id, kind)
         DO UPDATE SET next_val = document_sequences.next_val + 1
       RETURNING next_val - 1 AS current_val`,
      [organizationId, branchId, kind],
    );
    return `${prefix}${String(Number(rows[0].current_val)).padStart(6, '0')}`;
  }

  // ---------- purchase orders ----------
  async listPos(ctx, { status, supplierId, search, page, pageSize }) {
    const params = [ctx.organizationId];
    let where = `WHERE po.organization_id = $1`;
    if (status) {
      params.push(status);
      where += ` AND po.status = $${params.length}`;
    }
    if (supplierId) {
      params.push(supplierId);
      where += ` AND po.supplier_id = $${params.length}`;
    }
    if (search) {
      const like = `%${search.toLowerCase()}%`;
      params.push(like);
      where += ` AND (lower(po.po_no) LIKE $${params.length} OR lower(s.name) LIKE $${params.length})`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);
    const { rows } = await query(
      ctx,
      `SELECT po.id, po.po_no, po.status, po.supplier_id, s.name AS supplier_name,
              po.branch_id, po.warehouse_id, po.expected_date,
              po.subtotal, po.tax_total, po.total, po.notes,
              po.created_by, po.approved_by, po.approved_at, po.created_at,
              COUNT(*) OVER() AS _total
         FROM purchase_orders po
         JOIN suppliers s ON s.id = po.supplier_id
        ${where}
        ORDER BY po.created_at DESC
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

  async findPo(ctx, id) {
    const { rows } = await query(
      ctx,
      `SELECT po.*, s.name AS supplier_name, s.code AS supplier_code
         FROM purchase_orders po JOIN suppliers s ON s.id = po.supplier_id
        WHERE po.organization_id = $1 AND po.id = $2`,
      [ctx.organizationId, id],
    );
    return rows[0] ?? null;
  }

  async poItems(ctx, poId) {
    const { rows } = await query(
      ctx,
      `SELECT * FROM purchase_order_items WHERE po_id = $1 ORDER BY product_name`,
      [poId],
    );
    return rows;
  }

  async findPoForUpdate(client, organizationId, poId) {
    const { rows } = await client.query(
      `SELECT * FROM purchase_orders
        WHERE organization_id = $1 AND id = $2
        FOR UPDATE`,
      [organizationId, poId],
    );
    return rows[0] ?? null;
  }

  async poItemsForUpdate(client, poId) {
    const { rows } = await client.query(
      `SELECT * FROM purchase_order_items WHERE po_id = $1 ORDER BY id FOR UPDATE`,
      [poId],
    );
    return rows;
  }

  // ---------- GRNs ----------
  async listGrns(ctx, { branchId, supplierId, poId, search, page, pageSize }) {
    const params = [ctx.organizationId];
    let where = `WHERE g.organization_id = $1`;
    if (branchId) {
      params.push(branchId);
      where += ` AND g.branch_id = $${params.length}`;
    }
    if (supplierId) {
      params.push(supplierId);
      where += ` AND g.supplier_id = $${params.length}`;
    }
    if (poId) {
      params.push(poId);
      where += ` AND g.po_id = $${params.length}`;
    }
    if (search) {
      const like = `%${search.toLowerCase()}%`;
      params.push(like);
      where += ` AND (lower(g.notes) LIKE $${params.length} OR lower(g.grn_no) LIKE $${params.length} OR lower(s.name) LIKE $${params.length})`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);
    const { rows } = await query(
      ctx,
      `SELECT g.id, g.grn_no, g.status, g.supplier_id, s.name AS supplier_name,
              g.po_id, po.po_no, g.branch_id, g.warehouse_id,
              g.landed_cost_total, g.landed_cost_method, g.notes,
              g.received_by, g.received_at,
              COALESCE(i.line_total_sum, 0) AS items_total,
              COUNT(*) OVER() AS _total
         FROM goods_received_notes g
         JOIN suppliers s ON s.id = g.supplier_id
         LEFT JOIN purchase_orders po ON po.id = g.po_id
         LEFT JOIN (SELECT grn_id, SUM(line_total) AS line_total_sum
                      FROM goods_received_items GROUP BY grn_id) i ON i.grn_id = g.id
        ${where}
        ORDER BY g.received_at DESC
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

  async findGrn(ctx, id) {
    const { rows } = await query(
      ctx,
      `SELECT g.*, s.name AS supplier_name, s.code AS supplier_code, po.po_no
         FROM goods_received_notes g
         JOIN suppliers s ON s.id = g.supplier_id
         LEFT JOIN purchase_orders po ON po.id = g.po_id
        WHERE g.organization_id = $1 AND g.id = $2`,
      [ctx.organizationId, id],
    );
    return rows[0] ?? null;
  }

  async grnItems(ctx, grnId) {
    const { rows } = await query(
      ctx,
      `SELECT * FROM goods_received_items WHERE grn_id = $1 ORDER BY product_name`,
      [grnId],
    );
    return rows;
  }

  /** Locks the balance rows (creating zero rows for new products first). */
  async lockBalances(client, organizationId, warehouseId, productIds) {
    await client.query(
      `INSERT INTO inventory_balances (organization_id, warehouse_id, product_id, qty_on_hand, avg_cost)
       SELECT $1, $2, pid, 0, 0 FROM unnest($3::uuid[]) AS pid
       ON CONFLICT (warehouse_id, product_id) DO NOTHING`,
      [organizationId, warehouseId, productIds],
    );
    const { rows } = await client.query(
      `SELECT id AS balance_id, product_id, qty_on_hand, avg_cost
         FROM inventory_balances
        WHERE warehouse_id = $1 AND product_id = ANY($2::uuid[])
        FOR UPDATE`,
      [warehouseId, productIds],
    );
    return rows;
  }

  async setBalance(client, balanceId, qty, avgCost) {
    await client.query(
      `UPDATE inventory_balances SET qty_on_hand = $2, avg_cost = $3, updated_at = now()
        WHERE id = $1`,
      [balanceId, qty, avgCost],
    );
  }

  async insertMovement(client, m) {
    await client.query(
      `INSERT INTO stock_movements
         (organization_id, product_id, warehouse_id, movement_type, qty_delta,
          unit_cost, ref_type, ref_id, balance_after, performed_by, note)
       VALUES ($1,$2,$3,'grn',$4,$5,$6,$7,$8,$9,$10)`,
      [m.organizationId, m.productId, m.warehouseId, m.qtyDelta, m.unitCost,
        m.refType, m.refId, m.balanceAfter, m.performedBy, m.note ?? null],
    );
  }

  // ---------- supplier invoices ----------
  async listInvoices(ctx, { status, supplierId, search, page, pageSize }) {
    const params = [ctx.organizationId];
    let where = `WHERE pi.organization_id = $1 AND pi.status <> 'void'`;
    if (status === 'overdue') {
      where += ` AND pi.due_amount > 0 AND CURRENT_DATE > pi.due_date`;
    } else if (status) {
      params.push(status);
      where += ` AND pi.status = $${params.length}`;
    }
    if (supplierId) {
      params.push(supplierId);
      where += ` AND pi.supplier_id = $${params.length}`;
    }
    if (search) {
      const like = `%${search.toLowerCase()}%`;
      params.push(like);
      where += ` AND (lower(pi.invoice_no) LIKE $${params.length}
                     OR lower(COALESCE(pi.supplier_invoice_no, '')) LIKE $${params.length}
                     OR lower(s.name) LIKE $${params.length})`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);
    const { rows } = await query(
      ctx,
      `SELECT pi.id, pi.invoice_no, pi.supplier_invoice_no, pi.status,
              CASE WHEN pi.due_amount > 0 AND CURRENT_DATE > pi.due_date AND pi.status <> 'void'
                   THEN 'overdue' ELSE pi.status END AS effective_status,
              pi.supplier_id, s.name AS supplier_name,
              pi.branch_id, pi.grn_id, pi.invoice_date, pi.credit_days, pi.due_date,
              pi.subtotal, pi.discount_total, pi.tax_total, pi.total,
              pi.paid_amount, pi.due_amount, pi.notes, pi.created_at,
              COUNT(*) OVER() AS _total
         FROM purchase_invoices pi
         JOIN suppliers s ON s.id = pi.supplier_id
        ${where}
        ORDER BY pi.due_date ASC, pi.created_at DESC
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

  async findInvoice(ctx, id) {
    const { rows } = await query(
      ctx,
      `SELECT pi.*, s.name AS supplier_name, s.code AS supplier_code, g.grn_no,
              CASE WHEN pi.due_amount > 0 AND CURRENT_DATE > pi.due_date AND pi.status <> 'void'
                   THEN 'overdue' ELSE pi.status END AS effective_status
         FROM purchase_invoices pi
         JOIN suppliers s ON s.id = pi.supplier_id
         LEFT JOIN goods_received_notes g ON g.id = pi.grn_id
        WHERE pi.organization_id = $1 AND pi.id = $2`,
      [ctx.organizationId, id],
    );
    return rows[0] ?? null;
  }

  async invoiceItems(ctx, invoiceId) {
    const { rows } = await query(
      ctx,
      `SELECT * FROM purchase_invoice_items WHERE invoice_id = $1 ORDER BY product_name`,
      [invoiceId],
    );
    return rows;
  }

  async findGrnForUpdate(client, organizationId, grnId) {
    const { rows } = await client.query(
      `SELECT * FROM goods_received_notes
        WHERE organization_id = $1 AND id = $2
        FOR UPDATE`,
      [organizationId, grnId],
    );
    return rows[0] ?? null;
  }

  // ---------- supplier payments ----------
  async listPayments(ctx, { supplierId, page, pageSize }) {
    const params = [ctx.organizationId];
    let where = `WHERE p.organization_id = $1`;
    if (supplierId) {
      params.push(supplierId);
      where += ` AND p.supplier_id = $${params.length}`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);
    const { rows } = await query(
      ctx,
      `SELECT p.id, p.supplier_id, s.name AS supplier_name, p.direction, p.method,
              p.amount, p.reference, p.paid_at, p.recorded_by, u.full_name AS recorded_by_name,
              p.created_at,
              COUNT(*) OVER() AS _total
         FROM supplier_payments p
         JOIN suppliers s ON s.id = p.supplier_id
         LEFT JOIN users u ON u.id = p.recorded_by
        ${where}
        ORDER BY p.paid_at DESC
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

  async openInvoicesForUpdate(client, organizationId, supplierId) {
    const { rows } = await client.query(
      `SELECT id, invoice_no, total, paid_amount, due_amount, due_date
         FROM purchase_invoices
        WHERE organization_id = $1 AND supplier_id = $2
          AND status IN ('unpaid', 'partial')
        ORDER BY due_date, created_at
        FOR UPDATE`,
      [organizationId, supplierId],
    );
    return rows;
  }

  async findInvoicesForUpdate(client, organizationId, invoiceIds) {
    const { rows } = await client.query(
      `SELECT id, supplier_id, invoice_no, total, paid_amount, due_amount
         FROM purchase_invoices
        WHERE organization_id = $1 AND id = ANY($2::uuid[])
        FOR UPDATE`,
      [organizationId, invoiceIds],
    );
    return rows;
  }

  async applyPaymentToInvoice(client, invoiceId, allocated) {
    const { rows } = await client.query(
      `UPDATE purchase_invoices
          SET paid_amount = paid_amount + $2,
              due_amount = total - (paid_amount + $2),
              status = CASE
                WHEN total - (paid_amount + $2) <= 0 THEN 'paid'
                WHEN paid_amount + $2 > 0 THEN 'partial'
                ELSE status
              END,
              updated_at = now()
        WHERE id = $1
       RETURNING id, paid_amount, due_amount, status`,
      [invoiceId, allocated],
    );
    return rows[0];
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------
class PurchaseService {
  constructor({
    repository = new PurchaseRepository(),
    suppliers = new SupplierRepository(),
  } = {}) {
    this.repo = repository;
    this.suppliers = suppliers;
  }

  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  // ---------------- purchase orders ----------------
  async listPos({ auth, ...filters }) {
    return this.repo.listPos(this.#ctx(auth), filters);
  }

  async getPo({ auth, poId }) {
    const ctx = this.#ctx(auth);
    const po = await this.repo.findPo(ctx, poId);
    if (!po) throw notFound('Purchase order not found');
    const items = await this.repo.poItems(ctx, poId);
    return { ...po, items };
  }

  async createPo({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const result = await tx(ctx, async (client) => {
      const warehouse = await this.repo.findBranchWarehouse(client, ctx.organizationId, input.branchId);
      if (!warehouse) throw domainError(422, 'NO_WAREHOUSE', 'This branch has no active warehouse');

      const supplier = await this.suppliers.findSupplierForUpdate(
        client, ctx.organizationId, input.supplierId,
      );
      if (!supplier || !supplier.is_active) throw notFound('Supplier not found');

      const productIds = input.items.map((i) => i.productId);
      const products = await this.repo.findProducts(client, ctx.organizationId, productIds);
      const productById = new Map(products.map((p) => [p.id, p]));
      for (const item of input.items) {
        const p = productById.get(item.productId);
        if (!p) throw validationFailed([{ path: 'items', message: `Unknown product ${item.productId}` }]);
        if (!p.is_active) throw domainError(422, 'PRODUCT_INACTIVE', `Product ${p.name} is inactive`);
      }

      let subtotal = '0.00';
      const lines = input.items.map((item) => {
        const p = productById.get(item.productId);
        const lt = mul4(item.qty, item.unitCost); // 4dp exact
        const ltParts = lt.split('.');
        const money = `${ltParts[0]}.${(ltParts[1] ?? '0000').slice(0, 2)}`; // 2dp
        subtotal = addMoney(subtotal, money);
        return { ...item, product: p, lineTotal: money };
      });

      const total = addMoney(subtotal, input.taxTotal);
      const poNo = await this.repo.nextDocumentNo(
        client, ctx.organizationId, input.branchId, 'po', 'PO-',
      );

      const { rows } = await client.query(
        `INSERT INTO purchase_orders
           (organization_id, branch_id, warehouse_id, supplier_id, po_no, status,
            expected_date, subtotal, tax_total, total, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,'pending_approval',$6,$7,$8,$9,$10,$11)
         RETURNING *`,
        [ctx.organizationId, input.branchId, warehouse.id, input.supplierId, poNo,
          input.expectedDate ?? null, subtotal, input.taxTotal, total,
          input.notes ?? null, ctx.userId],
      );
      const po = rows[0];

      for (const line of lines) {
        await client.query(
          `INSERT INTO purchase_order_items
             (organization_id, po_id, product_id, product_name, qty, unit_cost, line_total)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [ctx.organizationId, po.id, line.productId, line.product.name,
            line.qty, line.unitCost, line.lineTotal],
        );
      }
      return { po, warehouse, supplierName: supplier.name };
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'purchase.order_created', entityType: 'purchase_order', entityId: result.po.id,
      requestId, ip,
      after: { poNo: result.po.po_no, total: result.po.total, supplier: result.supplierName },
    });
    return this.getPo({ auth, poId: result.po.id });
  }

  async approvePo({ auth, poId, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const result = await tx(ctx, async (client) => {
      const po = await this.repo.findPoForUpdate(client, ctx.organizationId, poId);
      if (!po) throw notFound('Purchase order not found');
      if (po.status !== 'pending_approval') {
        throw conflict(`Only pending orders can be approved (current: ${po.status})`);
      }
      const { rows } = await client.query(
        `UPDATE purchase_orders
            SET status = 'approved', approved_by = $2, approved_at = now(), updated_at = now()
          WHERE id = $1
         RETURNING *`,
        [poId, ctx.userId],
      );
      return rows[0];
    });
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'purchase.order_approved', entityType: 'purchase_order', entityId: poId,
      requestId, ip, after: { poNo: result.po_no },
    });
    return result;
  }

  async cancelPo({ auth, poId, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const result = await tx(ctx, async (client) => {
      const po = await this.repo.findPoForUpdate(client, ctx.organizationId, poId);
      if (!po) throw notFound('Purchase order not found');
      if (!['pending_approval', 'approved'].includes(po.status)) {
        throw conflict(`Cannot cancel an order in state ${po.status}`);
      }
      const { rows } = await client.query(
        `UPDATE purchase_orders SET status = 'cancelled', updated_at = now()
          WHERE id = $1 RETURNING *`,
        [poId],
      );
      return rows[0];
    });
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'purchase.order_cancelled', entityType: 'purchase_order', entityId: poId,
      requestId, ip, after: { poNo: result.po_no },
    });
    return result;
  }

  // ---------------- GRN (receive stock) ----------------
  async listGrns({ auth, ...filters }) {
    return this.repo.listGrns(this.#ctx(auth), filters);
  }

  async getGrn({ auth, grnId }) {
    const ctx = this.#ctx(auth);
    const grn = await this.repo.findGrn(ctx, grnId);
    if (!grn) throw notFound('GRN not found');
    const items = await this.repo.grnItems(ctx, grnId);
    return { ...grn, items };
  }

  async receiveGoods({ auth, input, requestId, ip }) {
    assertInventoryBranch(auth, 'purchases.write', input.branchId);
    const ctx = this.#ctx(auth);
    const result = await tx(ctx, async (client) => {
      const warehouse = await this.repo.findBranchWarehouse(client, ctx.organizationId, input.branchId);
      if (!warehouse) throw domainError(422, 'NO_WAREHOUSE', 'This branch has no active warehouse');

      const supplier = await this.suppliers.findSupplierForUpdate(
        client, ctx.organizationId, input.supplierId,
      );
      if (!supplier || !supplier.is_active) throw notFound('Supplier not found');

      // Serialize reference checks even when two phones confirm at the same time.
      let notes = input.notes ?? null;
      if (input.supplierReference) {
        const reference = 'Invoice ' + input.supplierReference.trim();
        await client.query('SELECT id FROM suppliers WHERE organization_id=$1 AND id=$2 FOR UPDATE',
          [ctx.organizationId, supplier.id]);
        const prior = await client.query(
          `SELECT grn_no FROM goods_received_notes WHERE organization_id=$1 AND supplier_id=$2
           AND lower(split_part(notes, chr(10), 1)) = lower($3) LIMIT 1`,
          [ctx.organizationId, supplier.id, reference]);
        if (prior.rows.length) throw conflict('Already received on ' + prior.rows[0].grn_no);
        notes = [reference, notes].filter(Boolean).join('\n');
      }
      if (input.items.some(item => Number(item.qty) <= 0) ||
          new Set(input.items.map(item => item.productId)).size !== input.items.length) {
        throw validationFailed([], 'Enter positive quantities and combine duplicate products.');
      }

      // Optional PO link: validate and lock.
      let po = null;
      let poItems = [];
      if (input.poId) {
        po = await this.repo.findPoForUpdate(client, ctx.organizationId, input.poId);
        if (!po) throw notFound('Purchase order not found');
        if (!['approved', 'partially_received'].includes(po.status)) {
          throw domainError(422, 'PO_NOT_RECEIVABLE',
            `Purchase order ${po.po_no} is not receivable (status: ${po.status})`);
        }
        if (po.supplier_id !== input.supplierId) {
          throw domainError(422, 'PO_SUPPLIER_MISMATCH', 'GRN supplier differs from the order');
        }
        poItems = await this.repo.poItemsForUpdate(client, input.poId);
      }
      const poItemByProduct = new Map(poItems.map((i) => [i.product_id, i]));

      // Products.
      const productIds = input.items.map((i) => i.productId);
      const products = await this.repo.findProducts(client, ctx.organizationId, productIds);
      const productById = new Map(products.map((p) => [p.id, p]));

      // ---- line math: base values first (4dp) ----
      const lines = [];
      let baseTotal = '0.0000';
      let totalQty = '0.0000';
      for (const item of input.items) {
        const p = productById.get(item.productId);
        if (!p) throw validationFailed([{ path: 'items', message: `Unknown product ${item.productId}` }]);
        if (!p.is_active) throw domainError(422, 'PRODUCT_INACTIVE', `Product ${p.name} is inactive`);

        const lineBase = mul4(item.qty, item.unitCost); // 4dp
        baseTotal = add4(baseTotal, lineBase);
        totalQty = add4(totalQty, item.qty);
        lines.push({ product: p, qty: item.qty, unitCost: item.unitCost, lineBase });
      }

      // ---- landed cost allocation ----
      const landedTotal = input.landedCostTotal;
      const toMoney2 = (val4) => {
        const neg = val4.startsWith('-');
        const abs = neg ? val4.slice(1) : val4;
        const [w, f = ''] = abs.split('.');
        const scaled = BigInt(w) * 10000n + BigInt(f.padEnd(4, '0').slice(0, 4));
        const minor = (scaled + 50n) / 100n; // half-up from 4dp to 2dp
        const out = `${minor / 100n}.${(minor % 100n).toString().padStart(2, '0')}`;
        return neg && minor > 0n ? `-${out}` : out;
      };
      for (const line of lines) {
        if (Number(landedTotal) === 0) {
          line.landedShare = '0.0000';
        } else if (input.landedCostMethod === 'by_qty') {
          const frac = div4(line.qty, totalQty);            // 4dp share of qty
          line.landedShare = mul4(frac, landedTotal);       // 4dp
        } else {
          // by value (default): share ∝ line base value.
          const frac = Number(baseTotal) === 0 ? '1.0000' : div4(line.lineBase, baseTotal);
          line.landedShare = mul4(frac, landedTotal);
        }
        // effective unit cost = (base + landed share) / qty  (4dp)
        const lineEffectiveTotal4 = add4(line.lineBase, line.landedShare);
        line.effectiveCost = div4(lineEffectiveTotal4, line.qty);
        // money totals at 2dp including allocated landed cost
        line.lineTotalMoney = toMoney2(lineEffectiveTotal4);
      }

      // ---- lock balances, update stock, post movements ----
      const balances = await this.repo.lockBalances(
        client, ctx.organizationId, warehouse.id, productIds,
      );
      const balanceByProduct = new Map(balances.map((b) => [b.product_id, b]));

      const grnNo = await this.repo.nextDocumentNo(
        client, ctx.organizationId, input.branchId, 'grn', 'GRN-',
      );
      const { rows } = await client.query(
        `INSERT INTO goods_received_notes
           (organization_id, branch_id, warehouse_id, supplier_id, po_id, grn_no,
            status, landed_cost_total, landed_cost_method, notes, received_by)
         VALUES ($1,$2,$3,$4,$5,$6,'received',$7,$8,$9,$10)
         RETURNING *`,
        [ctx.organizationId, input.branchId, warehouse.id, input.supplierId,
          input.poId ?? null, grnNo, landedTotal, input.landedCostMethod,
          notes, ctx.userId],
      );
      const grn = rows[0];

      for (const line of lines) {
        const balance = balanceByProduct.get(line.product.id);
        const newQty = add4(balance.qty_on_hand, line.qty);
        // Negative stock has no remaining physical units to blend into the receipt.
        const newAvg = Number(balance.qty_on_hand) < 0 ? line.effectiveCost : weightedAverageCost(
          balance.qty_on_hand, balance.avg_cost, line.qty, line.effectiveCost,
        );

        await this.repo.setBalance(client, balance.balance_id, newQty, newAvg);
        await this.repo.insertMovement(client, {
          organizationId: ctx.organizationId,
          productId: line.product.id,
          warehouseId: warehouse.id,
          qtyDelta: line.qty,
          unitCost: line.effectiveCost,
          refType: 'goods_received',
          refId: grn.id,
          balanceAfter: newQty,
          performedBy: ctx.userId,
          note: `${grnNo} from ${supplier.name}`,
        });

        const { rows: itemRows } = await client.query(
          `INSERT INTO goods_received_items
             (organization_id, grn_id, product_id, product_name, qty, unit_cost,
              landed_cost_share, effective_cost, line_total)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           RETURNING id`,
          [ctx.organizationId, grn.id, line.product.id, line.product.name,
            line.qty, line.unitCost, line.landedShare, line.effectiveCost, line.lineTotalMoney],
        );
        line.itemId = itemRows[0].id;

        // PO progress tracking.
        if (po) {
          const poItem = poItemByProduct.get(line.product.id);
          if (!poItem) {
            throw domainError(422, 'PO_ITEM_MISMATCH',
              `Product ${line.product.name} is not on purchase order ${po.po_no}`);
          }
          const ordered = Number(poItem.qty);
          const already = Number(poItem.received_qty);
          const receiving = Number(line.qty);
          if (already + receiving > ordered + 1e-9) {
            throw domainError(422, 'PO_QTY_EXCEEDED',
              `Receipt exceeds the ordered quantity for ${line.product.name}`,
              [{ product: line.product.name, ordered: poItem.qty, receivedSoFar: poItem.received_qty }]);
          }
          await client.query(
            `UPDATE purchase_order_items SET received_qty = received_qty + $2 WHERE id = $1`,
            [poItem.id, line.qty],
          );
        }
      }

      // PO status transition.
      if (po) {
        const refreshed = await this.repo.poItemsForUpdate(client, po.id);
        const fullyReceived = refreshed.every((i) => Number(i.received_qty) >= Number(i.qty) - 1e-9);
        await client.query(
          `UPDATE purchase_orders
              SET status = $2, updated_at = now()
            WHERE id = $1`,
          [po.id, fullyReceived ? 'received' : 'partially_received'],
        );
      }

      // Journal entry: DR Inventory / CR GRN Clearing (unbilled receipts).
      const grnTotal = lines.reduce((acc, l) => addMoney(acc, l.lineTotalMoney), '0.00');
      if (compareMoney(grnTotal, '0.00') > 0) {
        await postJournalEntryTx(client, {
          organizationId: ctx.organizationId,
          branchId: input.branchId,
          entryDate: colomboToday(),
          memo: `Goods received ${grnNo} from ${supplier.name}`,
          sourceType: 'grn',
          sourceId: grn.id,
          postedBy: ctx.userId,
          lines: [
            { systemKey: 'inventory', debit: grnTotal, credit: '0.00' },
            { systemKey: 'grn_clearing', debit: '0.00', credit: grnTotal, supplierId: input.supplierId },
          ],
        });
      }

      return {
        grn: { ...grn, supplier_name: supplier.name, warehouse_code: warehouse.code },
        items: lines.map((l) => ({
          product_id: l.product.id,
          product_name: l.product.name,
          qty: l.qty,
          unit_cost: l.unitCost,
          landed_cost_share: l.landedShare,
          effective_cost: l.effectiveCost,
          line_total: l.lineTotalMoney,
        })),
      };
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'purchase.grn_received', entityType: 'goods_received_note',
      entityId: result.grn.id, requestId, ip,
      after: { grnNo: result.grn.grn_no, items: result.items.length },
    });
    return result;
  }

  // ---------------- supplier invoices (bills + credit periods) ----------------
  async listInvoices({ auth, ...filters }) {
    return this.repo.listInvoices(this.#ctx(auth), filters);
  }

  async getInvoice({ auth, invoiceId }) {
    const ctx = this.#ctx(auth);
    const invoice = await this.repo.findInvoice(ctx, invoiceId);
    if (!invoice) throw notFound('Purchase invoice not found');
    const items = invoice.grn_id
      ? await query(ctx, `SELECT * FROM goods_received_items WHERE grn_id = $1`, [invoice.grn_id])
      : { rows: await this.repo.invoiceItems(ctx, invoiceId) };
    return { ...invoice, items: items.rows ?? items };
  }

  async createInvoice({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const result = await tx(ctx, async (client) => {
      const supplier = await this.suppliers.findSupplierForUpdate(
        client, ctx.organizationId, input.supplierId,
      );
      if (!supplier) throw notFound('Supplier not found');

      let subtotal = '0.00';
      let lines = [];

      if (input.grnId) {
        // Bill against a received GRN: line data comes from the receipt.
        const grn = await this.repo.findGrnForUpdate(client, ctx.organizationId, input.grnId);
        if (!grn) throw notFound('GRN not found');
        if (grn.supplier_id !== input.supplierId) {
          throw domainError(422, 'GRN_SUPPLIER_MISMATCH', 'GRN belongs to a different supplier');
        }
        const grnItems = await client.query(
          `SELECT * FROM goods_received_items WHERE grn_id = $1 ORDER BY product_name`,
          [input.grnId],
        );
        for (const item of grnItems.rows) {
          subtotal = addMoney(subtotal, item.line_total);
          lines.push({
            productId: item.product_id, productName: item.product_name,
            qty: item.qty, unitCost: item.effective_cost, lineTotal: item.line_total,
          });
        }
      } else {
        // Standalone bill: user-supplied lines.
        const productIds = input.items.map((i) => i.productId);
        const products = await this.repo.findProducts(client, ctx.organizationId, productIds);
        const productById = new Map(products.map((p) => [p.id, p]));
        for (const item of input.items) {
          const p = productById.get(item.productId);
          if (!p) throw validationFailed([{ path: 'items', message: `Unknown product ${item.productId}` }]);
          const lt = mul4(item.qty, item.unitCost);
          const money = `${lt.split('.')[0]}.${(lt.split('.')[1] ?? '0000').slice(0, 2)}`;
          subtotal = addMoney(subtotal, money);
          lines.push({
            productId: item.productId, productName: p.name,
            qty: item.qty, unitCost: item.unitCost, lineTotal: money,
          });
        }
      }

      const total = subtractMoney(addMoney(subtotal, input.taxTotal), input.discountTotal);
      if (Number(total) < 0) {
        throw validationFailed([{ path: 'discountTotal', message: 'Discount exceeds the bill' }]);
      }

      // Credit period: explicit value wins, else the supplier's terms.
      const creditDays = input.creditDays ?? supplier.credit_days ?? 0;
      const invoiceDate = input.invoiceDate ?? new Date().toISOString().slice(0, 10);
      const due = new Date(`${invoiceDate}T00:00:00Z`);
      due.setUTCDate(due.getUTCDate() + creditDays);
      const dueDate = due.toISOString().slice(0, 10);

      const invoiceNo = await this.repo.nextDocumentNo(
        client, ctx.organizationId, input.branchId, 'pinv', 'PINV-',
      );

      let invoice;
      try {
        const res = await client.query(
          `INSERT INTO purchase_invoices
             (organization_id, branch_id, supplier_id, grn_id, invoice_no, supplier_invoice_no,
              status, invoice_date, credit_days, due_date, subtotal, discount_total,
              tax_total, total, paid_amount, due_amount, notes, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,'unpaid',$7,$8,$9,$10,$11,$12,$13,0,$13,$14,$15)
           RETURNING *`,
          [ctx.organizationId, input.branchId, input.supplierId, input.grnId ?? null,
            invoiceNo, input.supplierInvoiceNo, invoiceDate, creditDays, dueDate,
            subtotal, input.discountTotal, input.taxTotal, total,
            input.notes ?? null, ctx.userId],
        );
        invoice = res.rows[0];
      } catch (err) {
        if (err && err.code === '23505') {
          throw conflict('This supplier bill number is already recorded');
        }
        throw err;
      }

      // Item snapshot (standalone bills only; GRN bills read from the GRN).
      if (!input.grnId) {
        for (const line of lines) {
          await client.query(
            `INSERT INTO purchase_invoice_items
               (organization_id, invoice_id, product_id, product_name, qty, unit_cost, line_total)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [ctx.organizationId, invoice.id, line.productId, line.productName,
              line.qty, line.unitCost, line.lineTotal],
          );
        }
      }

      // Journal entry: clear GRN accrual (or debit inventory for standalone bills) into AP.
      const invJournalLines = [
        {
          systemKey: input.grnId ? 'grn_clearing' : 'inventory',
          debit: subtotal,
          credit: '0.00',
          supplierId: input.grnId ? input.supplierId : null,
        },
      ];
      if (compareMoney(input.taxTotal, '0.00') > 0) {
        invJournalLines.push({ systemKey: 'tax_payable', debit: input.taxTotal, credit: '0.00' });
      }
      if (compareMoney(input.discountTotal, '0.00') > 0) {
        invJournalLines.push({ systemKey: 'inventory', debit: '0.00', credit: input.discountTotal });
      }
      if (compareMoney(total, '0.00') > 0) {
        invJournalLines.push({
          systemKey: 'accounts_payable',
          debit: '0.00',
          credit: total,
          supplierId: input.supplierId,
        });
      }
      await postJournalEntryTx(client, {
        organizationId: ctx.organizationId,
        branchId: input.branchId,
        entryDate: invoiceDate,
        memo: `Supplier bill ${invoiceNo} (${input.supplierInvoiceNo}) — ${supplier.name}`,
        sourceType: 'purchase_invoice',
        sourceId: invoice.id,
        postedBy: ctx.userId,
        lines: invJournalLines,
      });

      return {
        invoice: { ...invoice, supplier_name: supplier.name, effective_status: 'unpaid' },
        items: lines,
      };
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'purchase.invoice_created', entityType: 'purchase_invoice',
      entityId: result.invoice.id, requestId, ip,
      after: {
        invoiceNo: result.invoice.invoice_no,
        supplierInvoiceNo: result.invoice.supplier_invoice_no,
        creditDays: result.invoice.credit_days,
        dueDate: result.invoice.due_date,
        total: result.invoice.total,
      },
    });
    return result;
  }

  // ---------------- supplier payments ----------------
  async listPayments({ auth, ...filters }) {
    return this.repo.listPayments(this.#ctx(auth), filters);
  }

  async recordPayment({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const result = await tx(ctx, async (client) => {
      const supplier = await this.suppliers.findSupplierForUpdate(
        client, ctx.organizationId, input.supplierId,
      );
      if (!supplier) throw notFound('Supplier not found');

      // Resolve allocations: explicit, or FIFO across open invoices.
      let allocations = [];
      if (input.allocations && input.allocations.length > 0) {
        const invoiceIds = input.allocations.map((a) => a.invoiceId);
        const invoices = await this.repo.findInvoicesForUpdate(
          client, ctx.organizationId, invoiceIds,
        );
        const byId = new Map(invoices.map((i) => [i.id, i]));
        let sum = '0.00';
        for (const alloc of input.allocations) {
          const inv = byId.get(alloc.invoiceId);
          if (!inv) throw notFound('One of the invoices does not exist');
          if (inv.supplier_id !== input.supplierId) {
            throw domainError(422, 'INVOICE_SUPPLIER_MISMATCH', 'Allocated invoice belongs to another supplier');
          }
          if (Number(alloc.amount) > Number(inv.due_amount) + 1e-9) {
            throw domainError(422, 'OVER_ALLOCATION',
              `Allocation exceeds the due amount of ${inv.invoice_no}`,
              [{ invoiceNo: inv.invoice_no, due: inv.due_amount, allocated: alloc.amount }]);
          }
          allocations.push({ invoiceId: inv.id, invoiceNo: inv.invoice_no, amount: alloc.amount });
          sum = addMoney(sum, alloc.amount);
        }
        if (sum !== input.amount) {
          throw domainError(422, 'ALLOCATION_MISMATCH',
            'Allocations must sum exactly to the payment amount',
            [{ payment: input.amount, allocated: sum }]);
        }
      } else {
        // FIFO auto-allocation.
        const open = await this.repo.openInvoicesForUpdate(
          client, ctx.organizationId, input.supplierId,
        );
        let remaining = input.amount;
        for (const inv of open) {
          if (Number(remaining) <= 0) break;
          const due = Number(inv.due_amount);
          const take = Math.min(due, Number(remaining));
          const takeStr = take.toFixed(2);
          allocations.push({ invoiceId: inv.id, invoiceNo: inv.invoice_no, amount: takeStr });
          remaining = (Number(remaining) - take).toFixed(2);
        }
      }

      const paymentNo = await this.repo.nextDocumentNo(
        client, ctx.organizationId, input.branchId, 'spay', 'SPAY-',
      );

      const isBankMethod = input.method === 'bank_transfer' || input.method === 'card';
      const bank = (isBankMethod || input.bankAccountId)
        ? await resolveBankAccountTx(client, ctx.organizationId, input.bankAccountId ?? null)
        : null;
      if (input.bankAccountId && !bank) {
        throw notFound('Bank account not found');
      }

      const { rows } = await client.query(
        `INSERT INTO supplier_payments
           (organization_id, branch_id, supplier_id, bank_account_id, direction, method, amount, reference, recorded_by)
         VALUES ($1,$2,$3,$4,'out',$5,$6,$7,$8)
         RETURNING *`,
        [ctx.organizationId, input.branchId ?? null, input.supplierId, bank?.id ?? null,
          input.method, input.amount, input.reference ?? paymentNo, ctx.userId],
      );
      const payment = rows[0];

      for (const alloc of allocations) {
        await client.query(
          `INSERT INTO supplier_payment_allocations
             (organization_id, payment_id, purchase_invoice_id, allocated_amount)
           VALUES ($1,$2,$3,$4)`,
          [ctx.organizationId, payment.id, alloc.invoiceId, alloc.amount],
        );
        await this.repo.applyPaymentToInvoice(client, alloc.invoiceId, alloc.amount);
      }

      const todayStr = colomboToday();
      // Auto-register issued cheque when cheque metadata is supplied.
      let chequeRow = null;
      if (input.method === 'cheque' && input.cheque) {
        try {
          const chqRes = await client.query(
            `INSERT INTO cheques
               (organization_id, branch_id, direction, bank_account_id, cheque_bank_name,
                cheque_no, cheque_date, due_date, payee_payer_name, supplier_id, amount,
                status, supplier_payment_id, recorded_by)
             VALUES ($1,$2,'issued',$3,$4,$5,$6,$7,$8,$9,$10,'issued',$11,$12)
             RETURNING *`,
            [
              ctx.organizationId, input.branchId ?? null, bank?.id ?? null,
              input.cheque.chequeBankName, input.cheque.chequeNo,
              input.cheque.chequeDate ?? todayStr, input.cheque.dueDate,
              supplier.name, input.supplierId, input.amount, payment.id, ctx.userId,
            ],
          );
          chequeRow = chqRes.rows[0];
        } catch (err) {
          if (err && err.code === '23505') {
            throw conflict(`Cheque ${input.cheque.chequeNo} (${input.cheque.chequeBankName}) is already recorded`);
          }
          throw err;
        }
      }

      // Bank ledger outflow for bank transfer / card payments.
      if (isBankMethod && bank) {
        await insertBankTransactionTx(client, {
          organizationId: ctx.organizationId,
          bankAccountId: bank.id,
          branchId: input.branchId ?? null,
          occurredOn: todayStr,
          direction: 'out',
          amount: input.amount,
          description: `Supplier payment ${paymentNo} to ${supplier.name}`,
          reference: input.reference ?? paymentNo,
          sourceType: 'supplier_payment',
          sourceId: payment.id,
          recordedBy: ctx.userId,
        });
      }

      // Journal entry: DR Accounts Payable / CR Cash, Bank or PDC Payable.
      const creditLeg =
        input.method === 'cash'
          ? { systemKey: 'cash_on_hand', debit: '0.00', credit: input.amount }
          : input.method === 'cheque'
            ? { systemKey: 'pdc_payable', debit: '0.00', credit: input.amount, supplierId: input.supplierId }
            : bank?.account_id
              ? { accountId: bank.account_id, debit: '0.00', credit: input.amount }
              : { systemKey: 'bank_default', debit: '0.00', credit: input.amount };

      await postJournalEntryTx(client, {
        organizationId: ctx.organizationId,
        branchId: input.branchId ?? null,
        entryDate: todayStr,
        memo: `Supplier payment ${paymentNo} to ${supplier.name} (${input.method})`,
        sourceType: 'supplier_payment',
        sourceId: payment.id,
        postedBy: ctx.userId,
        lines: [
          { systemKey: 'accounts_payable', debit: input.amount, credit: '0.00', supplierId: input.supplierId },
          creditLeg,
        ],
      });

      return {
        payment,
        allocations,
        cheque: chequeRow,
        unallocated: allocations.length === 0 ? input.amount : null,
      };
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'purchase.payment_recorded', entityType: 'supplier_payment',
      entityId: result.payment.id, requestId, ip,
      after: {
        amount: result.payment.amount,
        method: result.payment.method,
        invoices: result.allocations.map((a) => a.invoiceNo),
      },
    });
    return result;
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
export function buildPurchasesRouter() {
  const service = new PurchaseService();
  const router = Router();
  router.use(authenticate);
  registerInvoiceScan(router);

  // ---- purchase orders ----
  router.post(
    '/orders',
    requirePermission('purchases.write'),
    validate('body', createPurchaseOrderSchema),
    async (req, res, next) => {
      try {
        const po = await service.createPo({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: po });
      } catch (err) { next(err); }
    },
  );
  router.get(
    '/orders',
    requirePermission('purchases.read'),
    validate('query', poQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.listPos({
          auth: req.auth, status: req.query.status, supplierId: req.query.supplierId,
          search: req.query.search, page: req.query.page, pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );
  router.get(
    '/orders/:id',
    requirePermission('purchases.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({ data: await service.getPo({ auth: req.auth, poId: req.params.id }) });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/orders/:id/approve',
    requirePermission('purchases.approve'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({ data: await service.approvePo({
          auth: req.auth, poId: req.params.id, requestId: req.requestId, ip: req.ip,
        }) });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/orders/:id/cancel',
    requirePermission('purchases.write'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({ data: await service.cancelPo({
          auth: req.auth, poId: req.params.id, requestId: req.requestId, ip: req.ip,
        }) });
      } catch (err) { next(err); }
    },
  );

  // ---- GRNs ----
  router.post(
    '/grns',
    requirePermission('purchases.write'),
    validate('body', createGrnSchema),
    async (req, res, next) => {
      try {
        const result = await service.receiveGoods({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: { ...result.grn, items: result.items } });
      } catch (err) { next(err); }
    },
  );
  router.get(
    '/grns',
    requirePermission('purchases.read'),
    validate('query', grnQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.listGrns({
          auth: req.auth, branchId: req.query.branchId, supplierId: req.query.supplierId, poId: req.query.poId,
          search: req.query.search, page: req.query.page, pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );
  router.get(
    '/grns/:id',
    requirePermission('purchases.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({ data: await service.getGrn({ auth: req.auth, grnId: req.params.id }) });
      } catch (err) { next(err); }
    },
  );

  // ---- supplier invoices ----
  router.post(
    '/invoices',
    requirePermission('purchases.write'),
    validate('body', createPurchaseInvoiceSchema),
    async (req, res, next) => {
      try {
        const result = await service.createInvoice({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: { ...result.invoice, items: result.items } });
      } catch (err) { next(err); }
    },
  );
  router.get(
    '/invoices',
    requirePermission('purchases.read'),
    validate('query', purchaseInvoiceQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.listInvoices({
          auth: req.auth, status: req.query.status, supplierId: req.query.supplierId,
          search: req.query.search, page: req.query.page, pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );
  router.get(
    '/invoices/:id',
    requirePermission('purchases.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({ data: await service.getInvoice({ auth: req.auth, invoiceId: req.params.id }) });
      } catch (err) { next(err); }
    },
  );

  // ---- supplier payments ----
  router.post(
    '/payments',
    requirePermission('payments.manage'),
    validate('body', createSupplierPaymentSchema),
    async (req, res, next) => {
      try {
        const result = await service.recordPayment({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: { ...result.payment, allocations: result.allocations } });
      } catch (err) { next(err); }
    },
  );
  router.get(
    '/payments',
    requirePermission('payments.read'),
    validate('query', supplierPaymentQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.listPayments({
          auth: req.auth, supplierId: req.query.supplierId,
          page: req.query.page, pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );

  return router;
}

export { PurchaseRepository, PurchaseService };
