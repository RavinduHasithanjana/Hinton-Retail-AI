/**
 * Inventory module — Phase 2 complete:
 *   - Warehouse balances (1-RTT COUNT(*) OVER()) + low-stock filters
 *   - Immutable stock movement ledger
 *   - Manual adjustments (with Phase 3 GL shrinkage/adjustment posting)
 *   - Inter-branch stock transfers (draft → dispatch [transfer_out] → receive [transfer_in + weighted avg])
 *   - Physical stock counts (snapshot → record counts → complete [count_correct + GL adjustment])
 *
 * avg_cost and stock_value are stripped unless the caller holds products.cost.view.
 */
import { Router } from 'express';
import {
  createStockCountSchema,
  createStockTransferSchema,
  idParamSchema,
  inventoryBalanceQuerySchema,
  stockAdjustmentSchema,
  stockCountQuerySchema,
  stockMovementQuerySchema,
  stockTransferQuerySchema,
  updateStockCountItemsSchema,
} from '@hinton/validation';
import { addMoney, compareMoney } from '@hinton/shared-utils';
import { assertInventoryBranch, authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query, tx } from '../../database/pool.js';
import { add4, mul4, sub4, weightedAverageCost } from '../../utils/decimal4.js';
import { ApiError, conflict, notFound } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';
import {
  colomboToday,
  nextOrgDocumentNo,
  postJournalEntryTx,
  roundCostToMoney2,
} from '../accounting/journal-poster.js';

const domainError = (status, code, message, details) =>
  new ApiError(status, code, message, details);

class InventoryRepository {
  async listWarehouses(ctx) {
    const { rows } = await query(
      ctx,
      `SELECT w.id, w.code, w.name, w.branch_id, b.code AS branch_code, b.name AS branch_name
         FROM warehouses w
         LEFT JOIN branches b ON b.id = w.branch_id
        WHERE w.organization_id = $1 AND w.is_active
        ORDER BY w.code ASC`,
      [ctx.organizationId],
    );
    return rows;
  }

  async listBalances(ctx, { productId, branchId, warehouseId, lowStock, search, page, pageSize }) {
    const params = [ctx.organizationId];
    let where = `WHERE p.organization_id = $1`;
    if (productId) {
      params.push(productId);
      where += ` AND ib.product_id = $${params.length}`;
    }
    if (branchId) {
      params.push(branchId);
      where += ` AND w.branch_id = $${params.length}`;
    }
    if (warehouseId) {
      params.push(warehouseId);
      where += ` AND ib.warehouse_id = $${params.length}`;
    }
    if (lowStock) {
      where += ` AND (ib.qty_on_hand - ib.qty_reserved) <= p.min_stock_level`;
    }
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      where += ` AND (lower(p.name) LIKE $${params.length} OR lower(p.sku) LIKE $${params.length})`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);
    const { rows } = await query(
      ctx,
      `SELECT ib.id, ib.warehouse_id, w.code AS warehouse_code, w.name AS warehouse_name,
              w.branch_id, b.name AS branch_name,
              ib.product_id, p.sku AS product_sku, p.name AS product_name, p.min_stock_level, p.reorder_qty,
              ib.qty_on_hand, ib.qty_reserved,
              (ib.qty_on_hand - ib.qty_reserved) AS qty_available,
              (ib.qty_on_hand * ib.avg_cost)::numeric(15,2) AS stock_value, ib.avg_cost,
              u.abbreviation AS unit_abbr,
              COUNT(*) OVER() AS _total
         FROM inventory_balances ib
         JOIN products p ON p.id = ib.product_id
         JOIN warehouses w ON w.id = ib.warehouse_id
         LEFT JOIN branches b ON b.id = w.branch_id
         JOIN units u ON u.id = p.unit_id
        ${where}
        ORDER BY p.name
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

  async listMovements(ctx, { productId, warehouseId, from, to, page, pageSize }) {
    const params = [ctx.organizationId];
    let where = `WHERE m.organization_id = $1`;
    if (productId) {
      params.push(productId);
      where += ` AND m.product_id = $${params.length}`;
    }
    if (warehouseId) {
      params.push(warehouseId);
      where += ` AND m.warehouse_id = $${params.length}`;
    }
    if (from) {
      params.push(`${from}T00:00:00+05:30`);
      where += ` AND m.performed_at >= $${params.length}`;
    }
    if (to) {
      params.push(`${to}T23:59:59+05:30`);
      where += ` AND m.performed_at <= $${params.length}`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);
    const { rows } = await query(
      ctx,
      `SELECT m.id, m.product_id, p.sku, p.name AS product_name,
              m.warehouse_id, w.code AS warehouse_code,
              m.movement_type, m.qty_delta, m.unit_cost, m.ref_type, m.ref_id,
              m.balance_after, m.note, m.performed_at, u.full_name AS performed_by_name,
              COUNT(*) OVER() AS _total
         FROM stock_movements m
         JOIN products p ON p.id = m.product_id
         JOIN warehouses w ON w.id = m.warehouse_id
         LEFT JOIN users u ON u.id = m.performed_by
        ${where}
        ORDER BY m.performed_at DESC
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

  async findBalanceForUpdate(client, { organizationId, productId, warehouseId }) {
    const { rows } = await client.query(
      `SELECT ib.*, p.name AS product_name, w.branch_id
         FROM inventory_balances ib
         JOIN products p ON p.id = ib.product_id
         JOIN warehouses w ON w.id = ib.warehouse_id
        WHERE ib.organization_id = $1 AND ib.product_id = $2 AND ib.warehouse_id = $3
        FOR UPDATE OF ib`,
      [organizationId, productId, warehouseId],
    );
    return rows[0] ?? null;
  }

  async ensureAndLockBalances(client, organizationId, warehouseId, productIds) {
    await client.query(
      `INSERT INTO inventory_balances (organization_id, warehouse_id, product_id, qty_on_hand, avg_cost)
       SELECT $1, $2, pid, 0, 0 FROM unnest($3::uuid[]) AS pid
       ON CONFLICT (warehouse_id, product_id) DO NOTHING`,
      [organizationId, warehouseId, productIds],
    );
    const { rows } = await client.query(
      `SELECT id, product_id, qty_on_hand, qty_reserved, avg_cost
         FROM inventory_balances
        WHERE warehouse_id = $1 AND product_id = ANY($2::uuid[])
        FOR UPDATE`,
      [warehouseId, productIds],
    );
    return rows;
  }
}

class InventoryService {
  constructor({ repository = new InventoryRepository() } = {}) {
    this.repo = repository;
  }

  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  async warehouses({ auth }) {
    return this.repo.listWarehouses(this.#ctx(auth));
  }

  async balances({ auth, ...filters }) {
    return this.repo.listBalances(this.#ctx(auth), filters);
  }

  async movements({ auth, ...filters }) {
    return this.repo.listMovements(this.#ctx(auth), filters);
  }

  /** Manual stock correction: sets absolute qty, logs movement, posts GL variance. */
  async adjust({ auth, expectedQty, productId, warehouseId, newQty, reason, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const result = await tx(ctx, async (client) => {
      // Newly imported products may have no stock row at the first physical count.
      await client.query(
        `INSERT INTO inventory_balances (organization_id, warehouse_id, product_id, avg_cost)
         SELECT p.organization_id, w.id, p.id, p.landed_cost FROM products p
         JOIN warehouses w ON w.organization_id = p.organization_id
         WHERE p.organization_id=$1 AND p.id=$2 AND w.id=$3 AND w.is_active AND p.is_active
         ON CONFLICT (warehouse_id, product_id) DO NOTHING`,
        [ctx.organizationId, productId, warehouseId],
      );
      const balance = await this.repo.findBalanceForUpdate(client, {
        organizationId: ctx.organizationId, productId, warehouseId,
      });
      if (!balance) throw notFound('No stock record for this product in that warehouse');

      assertInventoryBranch(auth, 'inventory.adjust', balance.branch_id);
      if (expectedQty !== undefined && Number(expectedQty) !== Number(balance.qty_on_hand)) {
        throw conflict('Stock has changed. Reopen this product and check the count.');
      }
      const delta4 = sub4(String(newQty), String(balance.qty_on_hand));
      if (Number(delta4) === 0) {
        return { adjusted: true, qtyBefore: balance.qty_on_hand, qtyAfter: balance.qty_on_hand, delta: '0.0000' };
      }

      await client.query(
        `UPDATE inventory_balances SET qty_on_hand = $1, updated_at = now() WHERE id = $2`,
        [newQty, balance.id],
      );
      await client.query(
        `INSERT INTO stock_movements
           (organization_id, product_id, warehouse_id, movement_type, qty_delta,
            unit_cost, ref_type, balance_after, performed_by, note)
         VALUES ($1, $2, $3, 'adjustment', $4, $5, 'manual_adjustment', $6, $7, $8)`,
        [ctx.organizationId, productId, warehouseId, delta4, balance.avg_cost, newQty, ctx.userId, reason],
      );

      // Post inventory shrinkage / surplus adjustment to the general ledger.
      const absDelta4 = delta4.startsWith('-') ? delta4.slice(1) : delta4;
      const value2 = roundCostToMoney2(mul4(absDelta4, String(balance.avg_cost ?? '0')));
      if (compareMoney(value2, '0.00') > 0) {
        const isIncrease = !delta4.startsWith('-');
        await postJournalEntryTx(client, {
          organizationId: ctx.organizationId,
          branchId: balance.branch_id ?? null,
          entryDate: colomboToday(),
          memo: `Stock adjustment (${balance.product_name}): ${reason}`,
          sourceType: 'manual',
          sourceId: productId,
          postedBy: ctx.userId,
          lines: isIncrease
            ? [
                { systemKey: 'inventory', debit: value2, credit: '0.00' },
                { systemKey: 'inventory_adjustment', debit: '0.00', credit: value2 },
              ]
            : [
                { systemKey: 'inventory_adjustment', debit: value2, credit: '0.00' },
                { systemKey: 'inventory', debit: '0.00', credit: value2 },
              ],
        });
      }

      return { adjusted: true, qtyBefore: balance.qty_on_hand, qtyAfter: newQty, delta: delta4 };
    });

    await recordAudit({
      organizationId: auth.organizationId, userId: auth.userId,
      action: 'inventory.adjusted', entityType: 'product', entityId: productId,
      requestId, ip,
      before: { qty: result.qtyBefore },
      after: { qty: result.qtyAfter, reason },
    });
    return result;
  }

  // ---------------- Inter-Branch Stock Transfers ----------------
  async listTransfers({ auth, status, page, pageSize }) {
    const ctx = this.#ctx(auth);
    const params = [ctx.organizationId];
    let where = `WHERE t.organization_id = $1`;
    if (status) { params.push(status); where += ` AND t.status = $${params.length}`; }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);

    const { rows } = await query(
      ctx,
      `SELECT t.*, fw.code AS from_warehouse_code, fw.name AS from_warehouse_name,
              tw.code AS to_warehouse_code, tw.name AS to_warehouse_name,
              u.full_name AS created_by_name,
              COALESCE(i.item_count, 0)::int AS item_count,
              COUNT(*) OVER() AS _total
         FROM stock_transfers t
         JOIN warehouses fw ON fw.id = t.from_warehouse_id
         JOIN warehouses tw ON tw.id = t.to_warehouse_id
         LEFT JOIN users u ON u.id = t.created_by
         LEFT JOIN (SELECT transfer_id, COUNT(*) AS item_count FROM stock_transfer_items GROUP BY transfer_id) i
                ON i.transfer_id = t.id
        ${where}
        ORDER BY t.created_at DESC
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

  async getTransfer({ auth, transferId }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT t.*, fw.code AS from_warehouse_code, fw.name AS from_warehouse_name,
              tw.code AS to_warehouse_code, tw.name AS to_warehouse_name
         FROM stock_transfers t
         JOIN warehouses fw ON fw.id = t.from_warehouse_id
         JOIN warehouses tw ON tw.id = t.to_warehouse_id
        WHERE t.organization_id = $1 AND t.id = $2`,
      [ctx.organizationId, transferId],
    );
    if (!rows[0]) throw notFound('Stock transfer not found');
    const items = await query(
      ctx,
      `SELECT * FROM stock_transfer_items WHERE transfer_id = $1 ORDER BY product_name`,
      [transferId],
    );
    return { ...rows[0], items: items.rows };
  }

  async createTransfer({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const transfer = await tx(ctx, async (client) => {
      const whRes = await client.query(
        `SELECT id, name FROM warehouses WHERE organization_id = $1 AND id = ANY($2::uuid[]) AND is_active`,
        [ctx.organizationId, [input.fromWarehouseId, input.toWarehouseId]],
      );
      if (whRes.rows.length !== 2) throw notFound('Source or destination warehouse not found');

      const productIds = [...new Set(input.items.map((i) => i.productId))];
      const prodRes = await client.query(
        `SELECT id, name FROM products WHERE organization_id = $1 AND id = ANY($2::uuid[]) AND is_active`,
        [ctx.organizationId, productIds],
      );
      const prodMap = new Map(prodRes.rows.map((p) => [p.id, p]));
      if (prodMap.size !== productIds.length) throw notFound('One or more products not found');

      const transferNo = await nextOrgDocumentNo(client, ctx.organizationId, 'transfer', 'TRF-');
      const { rows } = await client.query(
        `INSERT INTO stock_transfers
           (organization_id, transfer_no, from_warehouse_id, to_warehouse_id, status, notes, created_by)
         VALUES ($1,$2,$3,$4,'draft',$5,$6)
         RETURNING *`,
        [ctx.organizationId, transferNo, input.fromWarehouseId, input.toWarehouseId, input.notes ?? null, ctx.userId],
      );
      const created = rows[0];

      for (const item of input.items) {
        const p = prodMap.get(item.productId);
        await client.query(
          `INSERT INTO stock_transfer_items (organization_id, transfer_id, product_id, product_name, qty)
           VALUES ($1,$2,$3,$4,$5)`,
          [ctx.organizationId, created.id, item.productId, p.name, item.qty],
        );
      }
      return created;
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'inventory.transfer_created', entityType: 'stock_transfer', entityId: transfer.id,
      requestId, ip, after: { transferNo: transfer.transfer_no },
    });
    return this.getTransfer({ auth, transferId: transfer.id });
  }

  async dispatchTransfer({ auth, transferId, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const updated = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM stock_transfers WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, transferId],
      );
      const tr = rows[0];
      if (!tr) throw notFound('Stock transfer not found');
      if (tr.status !== 'draft') throw conflict(`Only draft transfers can be dispatched (current: ${tr.status})`);

      const itemsRes = await client.query(
        `SELECT * FROM stock_transfer_items WHERE transfer_id = $1 ORDER BY id FOR UPDATE`,
        [transferId],
      );
      const items = itemsRes.rows;
      const balances = await this.repo.ensureAndLockBalances(
        client, ctx.organizationId, tr.from_warehouse_id, items.map((i) => i.product_id),
      );
      const balMap = new Map(balances.map((b) => [b.product_id, b]));

      for (const item of items) {
        const b = balMap.get(item.product_id);
        const available = Number(b.qty_on_hand) - Number(b.qty_reserved);
        if (available < Number(item.qty)) {
          throw domainError(
            422,
            'INSUFFICIENT_STOCK',
            `Insufficient stock to transfer ${item.product_name}`,
            [{ product: item.product_name, available: String(available), requested: item.qty }],
          );
        }
        const newQty = sub4(String(b.qty_on_hand), String(item.qty));
        await client.query(
          `UPDATE inventory_balances SET qty_on_hand = $2, updated_at = now() WHERE id = $1`,
          [b.id, newQty],
        );
        await client.query(
          `UPDATE stock_transfer_items SET unit_cost = $2 WHERE id = $1`,
          [item.id, b.avg_cost],
        );
        await client.query(
          `INSERT INTO stock_movements
             (organization_id, product_id, warehouse_id, movement_type, qty_delta,
              unit_cost, ref_type, ref_id, balance_after, performed_by, note)
           VALUES ($1,$2,$3,'transfer_out',$4,$5,'stock_transfer',$6,$7,$8,$9)`,
          [
            ctx.organizationId, item.product_id, tr.from_warehouse_id, `-${item.qty}`,
            b.avg_cost, tr.id, newQty, ctx.userId, `Dispatch ${tr.transfer_no}`,
          ],
        );
      }

      const res = await client.query(
        `UPDATE stock_transfers
            SET status = 'in_transit', dispatched_by = $2, dispatched_at = now(), updated_at = now()
          WHERE id = $1
         RETURNING *`,
        [transferId, ctx.userId],
      );
      return res.rows[0];
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'inventory.transfer_dispatched', entityType: 'stock_transfer', entityId: transferId,
      requestId, ip, after: { transferNo: updated.transfer_no },
    });
    return this.getTransfer({ auth, transferId });
  }

  async receiveTransfer({ auth, transferId, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const updated = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM stock_transfers WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, transferId],
      );
      const tr = rows[0];
      if (!tr) throw notFound('Stock transfer not found');
      if (tr.status !== 'in_transit') throw conflict(`Only in-transit transfers can be received (current: ${tr.status})`);

      const itemsRes = await client.query(
        `SELECT * FROM stock_transfer_items WHERE transfer_id = $1 ORDER BY id`,
        [transferId],
      );
      const items = itemsRes.rows;
      const balances = await this.repo.ensureAndLockBalances(
        client, ctx.organizationId, tr.to_warehouse_id, items.map((i) => i.product_id),
      );
      const balMap = new Map(balances.map((b) => [b.product_id, b]));

      for (const item of items) {
        const b = balMap.get(item.product_id);
        const newQty = add4(String(b.qty_on_hand), String(item.qty));
        const newAvg = weightedAverageCost(
          String(b.qty_on_hand), String(b.avg_cost), String(item.qty), String(item.unit_cost),
        );
        await client.query(
          `UPDATE inventory_balances SET qty_on_hand = $2, avg_cost = $3, updated_at = now() WHERE id = $1`,
          [b.id, newQty, newAvg],
        );
        await client.query(
          `INSERT INTO stock_movements
             (organization_id, product_id, warehouse_id, movement_type, qty_delta,
              unit_cost, ref_type, ref_id, balance_after, performed_by, note)
           VALUES ($1,$2,$3,'transfer_in',$4,$5,'stock_transfer',$6,$7,$8,$9)`,
          [
            ctx.organizationId, item.product_id, tr.to_warehouse_id, item.qty,
            item.unit_cost, tr.id, newQty, ctx.userId, `Receive ${tr.transfer_no}`,
          ],
        );
      }

      const res = await client.query(
        `UPDATE stock_transfers
            SET status = 'received', received_by = $2, received_at = now(), updated_at = now()
          WHERE id = $1
         RETURNING *`,
        [transferId, ctx.userId],
      );
      return res.rows[0];
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'inventory.transfer_received', entityType: 'stock_transfer', entityId: transferId,
      requestId, ip, after: { transferNo: updated.transfer_no },
    });
    return this.getTransfer({ auth, transferId });
  }

  async cancelTransfer({ auth, transferId, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const updated = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM stock_transfers WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, transferId],
      );
      if (!rows[0]) throw notFound('Stock transfer not found');
      if (rows[0].status !== 'draft') throw conflict('Only draft transfers can be cancelled');
      const res = await client.query(
        `UPDATE stock_transfers SET status = 'cancelled', updated_at = now() WHERE id = $1 RETURNING *`,
        [transferId],
      );
      return res.rows[0];
    });
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'inventory.transfer_cancelled', entityType: 'stock_transfer', entityId: transferId,
      requestId, ip, after: { transferNo: updated.transfer_no },
    });
    return updated;
  }

  // ---------------- Physical Stock Counts ----------------
  async listCounts({ auth, status, warehouseId, page, pageSize }) {
    const ctx = this.#ctx(auth);
    const params = [ctx.organizationId];
    let where = `WHERE sc.organization_id = $1`;
    if (status) { params.push(status); where += ` AND sc.status = $${params.length}`; }
    if (warehouseId) { params.push(warehouseId); where += ` AND sc.warehouse_id = $${params.length}`; }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);

    const { rows } = await query(
      ctx,
      `SELECT sc.*, w.code AS warehouse_code, w.name AS warehouse_name,
              u.full_name AS created_by_name,
              COALESCE(i.total_items, 0)::int AS total_items,
              COALESCE(i.counted_items, 0)::int AS counted_items,
              COUNT(*) OVER() AS _total
         FROM stock_counts sc
         JOIN warehouses w ON w.id = sc.warehouse_id
         LEFT JOIN users u ON u.id = sc.created_by
         LEFT JOIN (
           SELECT count_id, COUNT(*) AS total_items, COUNT(counted_qty) AS counted_items
             FROM stock_count_items GROUP BY count_id
         ) i ON i.count_id = sc.id
        ${where}
        ORDER BY sc.created_at DESC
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

  async getCount({ auth, countId }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT sc.*, w.code AS warehouse_code, w.name AS warehouse_name
         FROM stock_counts sc JOIN warehouses w ON w.id = sc.warehouse_id
        WHERE sc.organization_id = $1 AND sc.id = $2`,
      [ctx.organizationId, countId],
    );
    if (!rows[0]) throw notFound('Stock count not found');
    const items = await query(
      ctx,
      `SELECT * FROM stock_count_items WHERE count_id = $1 ORDER BY product_name`,
      [countId],
    );
    return { ...rows[0], items: items.rows };
  }

  async createCount({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const count = await tx(ctx, async (client) => {
      const whRes = await client.query(
        `SELECT id, name FROM warehouses WHERE organization_id = $1 AND id = $2 AND is_active`,
        [ctx.organizationId, input.warehouseId],
      );
      if (!whRes.rows[0]) throw notFound('Warehouse not found');

      const countNo = await nextOrgDocumentNo(client, ctx.organizationId, 'count', 'CNT-');
      const { rows } = await client.query(
        `INSERT INTO stock_counts (organization_id, warehouse_id, count_no, status, notes, created_by)
         VALUES ($1,$2,$3,'in_progress',$4,$5)
         RETURNING *`,
        [ctx.organizationId, input.warehouseId, countNo, input.notes ?? null, ctx.userId],
      );
      const created = rows[0];

      // Snapshot every active product's system balance in this warehouse.
      await client.query(
        `INSERT INTO stock_count_items
           (organization_id, count_id, product_id, product_name, sku, system_qty, unit_cost)
         SELECT $1, $2, p.id, p.name, p.sku, COALESCE(ib.qty_on_hand, 0), COALESCE(ib.avg_cost, p.landed_cost)
           FROM products p
           LEFT JOIN inventory_balances ib
                  ON ib.product_id = p.id AND ib.warehouse_id = $3
          WHERE p.organization_id = $1 AND p.is_active`,
        [ctx.organizationId, created.id, input.warehouseId],
      );
      return created;
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'inventory.count_started', entityType: 'stock_count', entityId: count.id,
      requestId, ip, after: { countNo: count.count_no },
    });
    return this.getCount({ auth, countId: count.id });
  }

  async updateCountItems({ auth, countId, input }) {
    const ctx = this.#ctx(auth);
    await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM stock_counts WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, countId],
      );
      if (!rows[0]) throw notFound('Stock count not found');
      if (rows[0].status !== 'in_progress') {
        throw conflict(`Cannot update a stock count in state "${rows[0].status}"`);
      }
      for (const item of input.items) {
        await client.query(
          `UPDATE stock_count_items
              SET counted_qty = $3,
                  variance_qty = $3::numeric - system_qty
            WHERE count_id = $1 AND product_id = $2`,
          [countId, item.productId, item.countedQty],
        );
      }
    });
    return this.getCount({ auth, countId });
  }

  async completeCount({ auth, countId, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const summary = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT sc.*, w.branch_id
           FROM stock_counts sc
           JOIN warehouses w ON w.id = sc.warehouse_id
          WHERE sc.organization_id = $1 AND sc.id = $2
          FOR UPDATE OF sc`,
        [ctx.organizationId, countId],
      );
      const sc = rows[0];
      if (!sc) throw notFound('Stock count not found');
      if (sc.status !== 'in_progress') throw conflict('Stock count is already finalized');

      const itemsRes = await client.query(
        `SELECT * FROM stock_count_items WHERE count_id = $1 AND counted_qty IS NOT NULL`,
        [countId],
      );
      const counted = itemsRes.rows;
      let surplusValue = '0.00';
      let shrinkageValue = '0.00';
      let adjustedCount = 0;

      if (counted.length > 0) {
        const balances = await this.repo.ensureAndLockBalances(
          client, ctx.organizationId, sc.warehouse_id, counted.map((c) => c.product_id),
        );
        const balMap = new Map(balances.map((b) => [b.product_id, b]));

        for (const item of counted) {
          const b = balMap.get(item.product_id);
          const delta4 = sub4(String(item.counted_qty), String(b.qty_on_hand));
          await client.query(
            `UPDATE inventory_balances
                SET qty_on_hand = $2, last_counted_at = now(), updated_at = now()
              WHERE id = $1`,
            [b.id, item.counted_qty],
          );
          if (Number(delta4) !== 0) {
            adjustedCount += 1;
            const unitCost = Number(b.avg_cost) > 0 ? String(b.avg_cost) : String(item.unit_cost);
            await client.query(
              `INSERT INTO stock_movements
                 (organization_id, product_id, warehouse_id, movement_type, qty_delta,
                  unit_cost, ref_type, ref_id, balance_after, performed_by, note)
               VALUES ($1,$2,$3,'count_correct',$4,$5,'stock_count',$6,$7,$8,$9)`,
              [
                ctx.organizationId, item.product_id, sc.warehouse_id, delta4,
                unitCost, sc.id, item.counted_qty, ctx.userId, `Physical count ${sc.count_no}`,
              ],
            );
            const absDelta4 = delta4.startsWith('-') ? delta4.slice(1) : delta4;
            const val2 = roundCostToMoney2(mul4(absDelta4, unitCost));
            if (delta4.startsWith('-')) shrinkageValue = addMoney(shrinkageValue, val2);
            else surplusValue = addMoney(surplusValue, val2);
          }
        }
      }

      // Post GL entries for net stock count variances.
      const lines = [];
      if (compareMoney(surplusValue, '0.00') > 0) {
        lines.push({ systemKey: 'inventory', debit: surplusValue, credit: '0.00' });
        lines.push({ systemKey: 'inventory_adjustment', debit: '0.00', credit: surplusValue });
      }
      if (compareMoney(shrinkageValue, '0.00') > 0) {
        lines.push({ systemKey: 'inventory_adjustment', debit: shrinkageValue, credit: '0.00' });
        lines.push({ systemKey: 'inventory', debit: '0.00', credit: shrinkageValue });
      }
      if (lines.length > 0) {
        await postJournalEntryTx(client, {
          organizationId: ctx.organizationId,
          branchId: sc.branch_id ?? null,
          entryDate: colomboToday(),
          memo: `Physical stock count reconciliation ${sc.count_no}`,
          sourceType: 'manual',
          sourceId: sc.id,
          postedBy: ctx.userId,
          lines,
        });
      }

      await client.query(
        `UPDATE stock_counts
            SET status = 'completed', completed_by = $2, completed_at = now(), updated_at = now()
          WHERE id = $1`,
        [countId, ctx.userId],
      );
      return { countNo: sc.count_no, adjustedCount, surplusValue, shrinkageValue };
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'inventory.count_completed', entityType: 'stock_count', entityId: countId,
      requestId, ip, after: summary,
    });
    return { ...(await this.getCount({ auth, countId })), summary };
  }
}

export function buildInventoryRouter() {
  const service = new InventoryService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/warehouses',
    requirePermission('inventory.read'),
    async (req, res, next) => {
      try {
        res.json({ data: await service.warehouses({ auth: req.auth }) });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/balances',
    requirePermission('inventory.read'),
    validate('query', inventoryBalanceQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.balances({
          auth: req.auth,
          branchId: req.query.branchId,
          warehouseId: req.query.warehouseId,
          productId: req.query.productId,
          lowStock: req.query.lowStock,
          search: req.query.search,
          page: req.query.page,
          pageSize: req.query.pageSize,
        });
        const canSeeCosts = req.auth.permissions.has('products.cost.view');
        const data = rows.map((r) => {
          if (canSeeCosts) return r;
          const safe = { ...r };
          delete safe.avg_cost;
          delete safe.stock_value;
          return safe;
        });
        res.json({ data, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/movements',
    requirePermission('inventory.read'),
    validate('query', stockMovementQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.movements({
          auth: req.auth,
          productId: req.query.productId,
          warehouseId: req.query.warehouseId,
          from: req.query.from,
          to: req.query.to,
          page: req.query.page,
          pageSize: req.query.pageSize,
        });
        const canSeeCosts = req.auth.permissions.has('products.cost.view');
        const data = rows.map((r) => {
          if (canSeeCosts) return r;
          const safe = { ...r };
          delete safe.unit_cost;
          return safe;
        });
        res.json({ data, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );

  router.post(
    '/adjustments',
    requirePermission('inventory.adjust'),
    validate('body', stockAdjustmentSchema),
    async (req, res, next) => {
      try {
        const result = await service.adjust({
          auth: req.auth,
          productId: req.body.productId,
          warehouseId: req.body.warehouseId,
          expectedQty: req.body.expectedQty,
          newQty: req.body.newQty,
          reason: req.body.reason,
          requestId: req.requestId,
          ip: req.ip,
        });
        res.json({ data: result });
      } catch (err) { next(err); }
    },
  );

  // ---- Transfers ----
  router.get(
    '/transfers',
    requirePermission('inventory.read'),
    validate('query', stockTransferQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.listTransfers({
          auth: req.auth, status: req.query.status, page: req.query.page, pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );
  router.get(
    '/transfers/:id',
    requirePermission('inventory.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({ data: await service.getTransfer({ auth: req.auth, transferId: req.params.id }) });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/transfers',
    requirePermission('inventory.transfer'),
    validate('body', createStockTransferSchema),
    async (req, res, next) => {
      try {
        const tr = await service.createTransfer({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: tr });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/transfers/:id/dispatch',
    requirePermission('inventory.transfer'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.dispatchTransfer({
            auth: req.auth, transferId: req.params.id, requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/transfers/:id/receive',
    requirePermission('inventory.transfer'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.receiveTransfer({
            auth: req.auth, transferId: req.params.id, requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/transfers/:id/cancel',
    requirePermission('inventory.transfer'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.cancelTransfer({
            auth: req.auth, transferId: req.params.id, requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );

  // ---- Physical Stock Counts ----
  router.get(
    '/counts',
    requirePermission('inventory.read'),
    validate('query', stockCountQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.listCounts({
          auth: req.auth, status: req.query.status, warehouseId: req.query.warehouseId,
          page: req.query.page, pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );
  router.get(
    '/counts/:id',
    requirePermission('inventory.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({ data: await service.getCount({ auth: req.auth, countId: req.params.id }) });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/counts',
    requirePermission('inventory.count'),
    validate('body', createStockCountSchema),
    async (req, res, next) => {
      try {
        const c = await service.createCount({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: c });
      } catch (err) { next(err); }
    },
  );
  router.patch(
    '/counts/:id/items',
    requirePermission('inventory.count'),
    validate('params', idParamSchema),
    validate('body', updateStockCountItemsSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.updateCountItems({
            auth: req.auth, countId: req.params.id, input: req.body,
          }),
        });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/counts/:id/complete',
    requirePermission('inventory.count'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.completeCount({
            auth: req.auth, countId: req.params.id, requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );

  return router;
}

export { InventoryRepository, InventoryService };
