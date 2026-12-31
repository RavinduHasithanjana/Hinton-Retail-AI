/**
 * Sales repository — every query is tenant-scoped (RLS + explicit WHERE).
 * Billing writes run inside a single transaction provided by the service;
 * the row-locking queries here take FOR UPDATE locks on balances and the
 * document sequence to serialize concurrent POS sales.
 */
import { query } from '../../database/pool.js';

export class SalesRepository {
  async defaultWarehouseForBranch(client, organizationId, branchId) {
    const { rows } = await client.query(
      `SELECT id, code, name FROM warehouses
        WHERE organization_id = $1 AND branch_id = $2 AND is_active
        ORDER BY code LIMIT 1`,
      [organizationId, branchId],
    );
    return rows[0] ?? null;
  }

  async findBranch(client, organizationId, branchId) {
    const { rows } = await client.query(
      `SELECT b.id, b.code, b.name, s.value = 'true'::jsonb AS allow_negative_stock
         FROM branches b
         LEFT JOIN application_settings s ON s.organization_id = b.organization_id
          AND s.key = 'sales.allow_negative_stock'
        WHERE b.organization_id = $1 AND b.id = $2`,
      [organizationId, branchId],
    );
    return rows[0] ?? null;
  }

  async findCustomer(client, organizationId, customerId) {
    const { rows } = await client.query(
      `SELECT id, code, name, customer_type, price_kind, credit_limit, credit_days
         FROM customers
        WHERE organization_id = $1 AND id = $2 AND is_active`,
      [organizationId, customerId],
    );
    return rows[0] ?? null;
  }

  async findWalkInCustomer(client, organizationId) {
    const { rows } = await client.query(
      `SELECT id, code, name, price_kind, credit_limit FROM customers
        WHERE organization_id = $1 AND customer_type = 'walk_in' AND is_active
        LIMIT 1`,
      [organizationId],
    );
    return rows[0] ?? null;
  }

  /**
   * Loads products and their branch-warehouse stock for billing, taking
   * row locks so concurrent POS sales serialize on the same stock.
   * PG cannot FOR UPDATE the nullable side of a LEFT JOIN, so balances and
   * products are locked separately and merged here.
   */
  async loadProductsForUpdate(client, organizationId, productIds, warehouseId, createMissing = false) {
    if (createMissing) {
      // A first sale can precede the first receipt. Concurrent sales must lock the same row.
      await client.query(
        `INSERT INTO inventory_balances (organization_id, warehouse_id, product_id)
         SELECT p.organization_id, $1, p.id FROM products p
          WHERE p.organization_id = $3 AND p.id = ANY($2::uuid[])
          ORDER BY p.id
         ON CONFLICT (warehouse_id, product_id) DO NOTHING`,
        [warehouseId, productIds, organizationId],
      );
    }
    const balancesRes = await client.query(
      `SELECT id AS balance_id, product_id, qty_on_hand, qty_reserved, avg_cost
         FROM inventory_balances
        WHERE warehouse_id = $1 AND product_id = ANY($2::uuid[]) AND organization_id = $3
        ORDER BY product_id
        FOR UPDATE`,
      [warehouseId, productIds, organizationId],
    );
    const balanceByProduct = new Map(balancesRes.rows.map((b) => [b.product_id, b]));

    const productsRes = await client.query(
      `SELECT p.id, p.sku, p.name, p.is_active, p.retail_price, p.wholesale_price,
              p.contractor_price, p.min_sell_price, p.tax_rate, p.purchase_price,
              p.landed_cost, u.abbreviation AS unit_abbr, u.decimals AS unit_decimals
         FROM products p
         JOIN units u ON u.id = p.unit_id
        WHERE p.organization_id = $1 AND p.id = ANY($2::uuid[])
        ORDER BY p.id`,
      [organizationId, productIds],
    );

    return productsRes.rows.map((p) => {
      const b = balanceByProduct.get(p.id) ?? null;
      return {
        ...p,
        balance_id: b?.balance_id ?? null,
        qty_on_hand: b?.qty_on_hand ?? null,
        qty_reserved: b?.qty_reserved ?? null,
        avg_cost: b?.avg_cost ?? null,
      };
    });
  }

  /** Active users holding sales.discount.approve — manager-PIN approvers. */
  async managerCandidates(client, organizationId) {
    const { rows } = await client.query(
      `SELECT DISTINCT u.id, u.full_name, u.pin_hash
         FROM users u
         JOIN user_role_branches urb ON urb.user_id = u.id
         JOIN role_permissions rp ON rp.role_id = urb.role_id
        WHERE urb.organization_id = $1
          AND rp.permission_key = 'sales.discount.approve'
          AND u.is_active
          AND u.pin_hash IS NOT NULL`,
      [organizationId],
    );
    return rows;
  }

  async customerOutstanding(client, organizationId, customerId) {
    const { rows } = await client.query(
      `SELECT COALESCE(SUM(due_amount), 0) AS outstanding
         FROM sales_invoices
        WHERE organization_id = $1 AND customer_id = $2
          AND status = 'completed' AND due_amount > 0`,
      [organizationId, customerId],
    );
    return rows[0].outstanding;
  }

  /** Gap-free document number for (org, branch, kind). Locks the sequence row. */
  async nextDocumentNo(client, organizationId, branchId, kind, prefix) {
    const { rows } = await client.query(
      `INSERT INTO document_sequences (organization_id, branch_id, kind, next_val)
       VALUES ($1, $2, $3, 2)
       ON CONFLICT (organization_id, branch_id, kind)
         DO UPDATE SET next_val = document_sequences.next_val + 1
       RETURNING next_val - 1 AS current_val`,
      [organizationId, branchId, kind],
    );
    const val = Number(rows[0].current_val);
    return `${prefix}${String(val).padStart(6, '0')}`;
  }

  async insertInvoice(client, inv) {
    const { rows } = await client.query(
      `INSERT INTO sales_invoices
         (organization_id, branch_id, invoice_no, customer_id, cashier_user_id, status,
          price_kind, subtotal, item_discount_total, invoice_discount, delivery_charge,
          tax_total, total, cost_total, paid_amount, due_amount, due_date)
       VALUES ($1,$2,$3,$4,$5,'completed',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       RETURNING *`,
      [inv.organizationId, inv.branchId, inv.invoiceNo, inv.customerId, inv.cashierUserId,
        inv.priceKind, inv.subtotal, inv.itemDiscountTotal, inv.invoiceDiscount,
        inv.deliveryCharge, inv.taxTotal, inv.total, inv.costTotal, inv.paidAmount, inv.dueAmount,
        inv.dueDate ?? null],
    );
    return rows[0];
  }

  async insertInvoiceItem(client, item) {
    const { rows } = await client.query(
      `INSERT INTO sales_invoice_items
         (organization_id, invoice_id, product_id, product_name, sku, unit, qty,
          unit_price, discount_pct, discount_amount, tax_rate, tax_amount, line_total,
          unit_cost, cost_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       RETURNING id`,
      [item.organizationId, item.invoiceId, item.productId, item.productName, item.sku,
        item.unit, item.qty, item.unitPrice, item.discountPct, item.discountAmount,
        item.taxRate, item.taxAmount, item.lineTotal, item.unitCost, item.costAmount],
    );
    return rows[0];
  }

  async insertMovement(client, m) {
    await client.query(
      `INSERT INTO stock_movements
         (organization_id, product_id, warehouse_id, movement_type, qty_delta,
          unit_cost, ref_type, ref_id, balance_after, performed_by, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [m.organizationId, m.productId, m.warehouseId, m.movementType, m.qtyDelta,
        m.unitCost, m.refType, m.refId, m.balanceAfter, m.performedBy, m.note ?? null],
    );
  }

  async setBalanceQty(client, balanceId, newQty) {
    await client.query(
      `UPDATE inventory_balances SET qty_on_hand = $2, updated_at = now() WHERE id = $1`,
      [balanceId, newQty],
    );
  }

  async insertPayment(client, p) {
    const { rows } = await client.query(
      `INSERT INTO payments
         (organization_id, branch_id, customer_id, bank_account_id, direction, method, amount, reference,
          invoice_id, return_id, recorded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [p.organizationId, p.branchId, p.customerId ?? null, p.bankAccountId ?? null,
        p.direction, p.method, p.amount, p.reference ?? null,
        p.invoiceId ?? null, p.returnId ?? null, p.recordedBy],
    );
    return rows[0];
  }

  async insertAllocation(client, a) {
    await client.query(
      `INSERT INTO payment_allocations (organization_id, payment_id, invoice_id, allocated_amount)
       VALUES ($1,$2,$3,$4)`,
      [a.organizationId, a.paymentId, a.invoiceId, a.allocatedAmount],
    );
  }

  async updateInvoiceTotals(client, invoiceId, { paidAmount, dueAmount }) {
    await client.query(
      `UPDATE sales_invoices SET paid_amount = $2, due_amount = $3, updated_at = now()
        WHERE id = $1`,
      [invoiceId, paidAmount, dueAmount],
    );
  }

  // ---------- idempotency ----------

  /** Claims the key before the sale runs; returns null when already claimed. */
  async claimIdempotency(ctx, key, endpoint, requestHash) {
    const { rows } = await query(
      ctx,
      `INSERT INTO idempotency_keys (organization_id, key, endpoint, request_hash,
                                      response_status, response_body)
       VALUES ($1, $2, $3, $4, 0, '{}'::jsonb)
       ON CONFLICT (organization_id, key) DO NOTHING
       RETURNING key`,
      [ctx.organizationId, key, endpoint, requestHash],
    );
    return rows[0] !== undefined;
  }

  async findIdempotency(ctx, key) {
    const { rows } = await query(
      ctx,
      `SELECT request_hash, response_status, response_body
         FROM idempotency_keys WHERE organization_id = $1 AND key = $2`,
      [ctx.organizationId, key],
    );
    return rows[0] ?? null;
  }

  async storeIdempotencyResponse(ctx, key, status, body) {
    await query(
      ctx,
      `UPDATE idempotency_keys
          SET response_status = $3, response_body = $4
        WHERE organization_id = $1 AND key = $2`,
      [ctx.organizationId, key, status, JSON.stringify(body)],
    );
  }

  async releaseIdempotency(ctx, key) {
    await query(
      ctx,
      `DELETE FROM idempotency_keys WHERE organization_id = $1 AND key = $2 AND response_status = 0`,
      [ctx.organizationId, key],
    );
  }

  // ---------- reads ----------

  async list(ctx, { status, customerId, billType, from, to, search, page, pageSize }) {
    const params = [ctx.organizationId];
    let where = `WHERE si.organization_id = $1`;
    if (status) {
      params.push(status);
      where += ` AND si.status = $${params.length}`;
    }
    if (customerId) {
      params.push(customerId);
      where += ` AND si.customer_id = $${params.length}`;
    }
    // A credit invoice remains a credit invoice after collection, including split sales.
    const credit = `EXISTS (SELECT 1 FROM payments p
      WHERE p.organization_id = si.organization_id AND p.invoice_id = si.id
        AND p.direction = 'in' AND p.method = 'credit')`;
    if (billType === 'credit') where += ` AND ${credit}`;
    if (billType === 'unpaid') where += " AND si.status = 'completed' AND si.due_amount > 0";
    if (from) {
      params.push(`${from}T00:00:00+05:30`);
      where += ` AND si.created_at >= $${params.length}`;
    }
    if (to) {
      params.push(`${to}T23:59:59+05:30`);
      where += ` AND si.created_at <= $${params.length}`;
    }
    if (search) {
      const like = `%${search.toLowerCase()}%`;
      params.push(like);
      where += ` AND (lower(si.invoice_no) LIKE $${params.length}
                     OR lower(COALESCE(c.name, '')) LIKE $${params.length})`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);
    const { rows } = await query(
      ctx,
      `SELECT si.id, si.invoice_no, si.branch_id, si.customer_id, c.name AS customer_name,
              si.cashier_user_id, u.full_name AS cashier_name, si.status, si.price_kind,
              si.subtotal, si.item_discount_total, si.invoice_discount, si.delivery_charge,
              si.tax_total, si.total, si.paid_amount, si.due_amount,
              si.voided_at, si.void_reason, si.created_at, ${credit} AS is_credit,
              COUNT(*) OVER() AS _total
         FROM sales_invoices si
         LEFT JOIN customers c ON c.id = si.customer_id
         LEFT JOIN users u ON u.id = si.cashier_user_id
        ${where}
        ORDER BY si.created_at DESC, si.id DESC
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
      `SELECT si.*, c.name AS customer_name, c.code AS customer_code, c.phone AS customer_phone,
              u.full_name AS cashier_name, b.code AS branch_code, b.name AS branch_name
         FROM sales_invoices si
         LEFT JOIN customers c ON c.id = si.customer_id
         LEFT JOIN users u ON u.id = si.cashier_user_id
         LEFT JOIN branches b ON b.id = si.branch_id
        WHERE si.organization_id = $1 AND si.id = $2`,
      [ctx.organizationId, id],
    );
    return rows[0] ?? null;
  }

  async invoiceItems(ctx, invoiceId) {
    const { rows } = await query(
      ctx,
      `SELECT * FROM sales_invoice_items WHERE invoice_id = $1 ORDER BY product_name`,
      [invoiceId],
    );
    return rows;
  }

  async invoicePayments(ctx, invoiceId) {
    const { rows } = await query(
      ctx,
      `SELECT * FROM payments WHERE invoice_id = $1 ORDER BY created_at`,
      [invoiceId],
    );
    return rows;
  }

  /** Same as invoicePayments but inside a transaction (uncommitted data). */
  async invoicePaymentsTx(client, invoiceId) {
    const { rows } = await client.query(
      `SELECT * FROM payments WHERE invoice_id = $1 ORDER BY created_at`,
      [invoiceId],
    );
    return rows;
  }

  async invoiceReturns(ctx, invoiceId) {
    const { rows } = await query(
      ctx,
      `SELECT sr.*, u.full_name AS received_by_name
         FROM sales_returns sr LEFT JOIN users u ON u.id = sr.received_by
        WHERE sr.organization_id = $1 AND sr.invoice_id = $2
        ORDER BY sr.created_at DESC`,
      [ctx.organizationId, invoiceId],
    );
    return rows;
  }

  // ---------- void & returns (inside tx) ----------

  async loadInvoiceForUpdate(client, organizationId, invoiceId) {
    const { rows } = await client.query(
      `SELECT * FROM sales_invoices
        WHERE organization_id = $1 AND id = $2
        FOR UPDATE`,
      [organizationId, invoiceId],
    );
    return rows[0] ?? null;
  }

  async invoiceItemsForUpdate(client, invoiceId) {
    const { rows } = await client.query(
      `SELECT * FROM sales_invoice_items WHERE invoice_id = $1 ORDER BY id FOR UPDATE`,
      [invoiceId],
    );
    return rows;
  }

  async markVoided(client, invoiceId, userId, reason) {
    await client.query(
      `UPDATE sales_invoices
          SET status = 'voided', voided_at = now(), voided_by = $2, void_reason = $3,
              paid_amount = 0, due_amount = 0, updated_at = now()
        WHERE id = $1`,
      [invoiceId, userId, reason],
    );
  }

  async insertReturn(client, ret) {
    const { rows } = await client.query(
      `INSERT INTO sales_returns
         (organization_id, branch_id, return_no, invoice_id, reason, restock,
          refund_method, refund_amount, received_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING *`,
      [ret.organizationId, ret.branchId, ret.returnNo, ret.invoiceId, ret.reason,
        ret.restock, ret.refundMethod, ret.refundAmount, ret.receivedBy],
    );
    return rows[0];
  }

  async insertReturnItem(client, item) {
    await client.query(
      `INSERT INTO sales_return_items
         (organization_id, return_id, product_id, product_name, qty, unit_price,
          line_total, restocked)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [item.organizationId, item.returnId, item.productId, item.productName,
        item.qty, item.unitPrice, item.lineTotal, item.restocked],
    );
  }

  async addReturnedQty(client, invoiceItemId, qty) {
    await client.query(
      `UPDATE sales_invoice_items SET returned_qty = returned_qty + $2 WHERE id = $1`,
      [invoiceItemId, qty],
    );
  }
}
