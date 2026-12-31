/**
 * POS Operations module — Phase 2 completion:
 *   - Held / parked carts (save, list, resume, discard)
 *   - Cashier shifts & cash-drawer reconciliation (open, live summary, close)
 */
import { Router } from 'express';
import {
  closeShiftSchema,
  createHeldSaleSchema,
  heldSaleQuerySchema,
  idParamSchema,
  openShiftSchema,
  shiftQuerySchema,
} from '@hinton/validation';
import { addMoney, subtractMoney } from '@hinton/shared-utils';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query, tx } from '../../database/pool.js';
import { conflict, notFound } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';

class PosOpsService {
  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  // ---------------- Held / Parked Bills ----------------
  async listHeld({ auth, branchId }) {
    const ctx = this.#ctx(auth);
    const params = [ctx.organizationId];
    let where = `WHERE h.organization_id = $1`;
    if (branchId) {
      params.push(branchId);
      where += ` AND h.branch_id = $${params.length}`;
    }
    const { rows } = await query(
      ctx,
      `SELECT h.*, c.name AS customer_name, c.code AS customer_code, c.price_kind AS customer_price_kind,
              u.full_name AS held_by_name
         FROM held_sales h
         LEFT JOIN customers c ON c.id = h.customer_id
         LEFT JOIN users u ON u.id = h.held_by
        ${where}
        ORDER BY h.created_at DESC
        LIMIT 50`,
      params,
    );
    return rows;
  }

  async createHeld({ auth, input }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `INSERT INTO held_sales
         (organization_id, branch_id, label, customer_id, items, invoice_discount, notes, held_by)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8)
       RETURNING *`,
      [
        ctx.organizationId, input.branchId, input.label, input.customerId ?? null,
        JSON.stringify(input.items), input.invoiceDiscount, input.notes ?? null, ctx.userId,
      ],
    );
    return rows[0];
  }

  async deleteHeld({ auth, heldId }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `DELETE FROM held_sales WHERE organization_id = $1 AND id = $2 RETURNING id`,
      [ctx.organizationId, heldId],
    );
    if (!rows[0]) throw notFound('Held bill not found');
    return { deleted: true };
  }

  // ---------------- Cashier Shifts & Drawer Reconciliation ----------------
  async #computeShiftCash(client, { organizationId, branchId, cashierUserId, openedAt }) {
    const { rows } = await client.query(
      `SELECT
         COALESCE(SUM(amount) FILTER (WHERE direction = 'in' AND method = 'cash'), 0)::numeric(15,2) AS cash_in,
         COALESCE(SUM(amount) FILTER (WHERE direction = 'out' AND method = 'cash'), 0)::numeric(15,2) AS cash_out
         FROM payments
        WHERE organization_id = $1
          AND branch_id = $2
          AND recorded_by = $3
          AND created_at >= $4`,
      [organizationId, branchId, cashierUserId, openedAt],
    );
    return rows[0] ?? { cash_in: '0.00', cash_out: '0.00' };
  }

  async currentShift({ auth }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT s.*, b.code AS branch_code, b.name AS branch_name
         FROM cashier_shifts s
         JOIN branches b ON b.id = s.branch_id
        WHERE s.organization_id = $1 AND s.cashier_user_id = $2 AND s.status = 'open'
        LIMIT 1`,
      [ctx.organizationId, ctx.userId],
    );
    const shift = rows[0];
    if (!shift) return null;

    const cashRes = await query(
      ctx,
      `SELECT
         COALESCE(SUM(amount) FILTER (WHERE direction = 'in' AND method = 'cash'), 0)::numeric(15,2) AS cash_in,
         COALESCE(SUM(amount) FILTER (WHERE direction = 'out' AND method = 'cash'), 0)::numeric(15,2) AS cash_out
         FROM payments
        WHERE organization_id = $1
          AND branch_id = $2
          AND recorded_by = $3
          AND created_at >= $4`,
      [ctx.organizationId, shift.branch_id, shift.cashier_user_id, shift.opened_at],
    );
    const cash = cashRes.rows[0] ?? { cash_in: '0.00', cash_out: '0.00' };
    const expectedCash = subtractMoney(addMoney(shift.opening_float, cash.cash_in), cash.cash_out);

    return {
      ...shift,
      cash_sales_total: cash.cash_in,
      cash_refunds_total: cash.cash_out,
      expected_cash: expectedCash,
    };
  }

  async listShifts({ auth, status, branchId, page, pageSize }) {
    const ctx = this.#ctx(auth);
    const params = [ctx.organizationId];
    let where = `WHERE s.organization_id = $1`;
    if (status) { params.push(status); where += ` AND s.status = $${params.length}`; }
    if (branchId) { params.push(branchId); where += ` AND s.branch_id = $${params.length}`; }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);

    const { rows } = await query(
      ctx,
      `SELECT s.*, b.code AS branch_code, b.name AS branch_name,
              u.full_name AS cashier_name,
              COUNT(*) OVER() AS _total
         FROM cashier_shifts s
         JOIN branches b ON b.id = s.branch_id
         LEFT JOIN users u ON u.id = s.cashier_user_id
        ${where}
        ORDER BY s.opened_at DESC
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

  async openShift({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    let shift;
    try {
      const { rows } = await query(
        ctx,
        `INSERT INTO cashier_shifts
           (organization_id, branch_id, cashier_user_id, status, opening_float, notes)
         VALUES ($1,$2,$3,'open',$4,$5)
         RETURNING *`,
        [ctx.organizationId, input.branchId, ctx.userId, input.openingFloat, input.notes ?? null],
      );
      shift = rows[0];
    } catch (err) {
      if (err && err.code === '23505') {
        throw conflict('You already have an open cashier shift — close it before opening a new one');
      }
      throw err;
    }

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'pos.shift_opened', entityType: 'cashier_shift', entityId: shift.id,
      requestId, ip, after: { branchId: shift.branch_id, openingFloat: shift.opening_float },
    });
    return { ...shift, cash_sales_total: '0.00', cash_refunds_total: '0.00', expected_cash: shift.opening_float };
  }

  async closeShift({ auth, shiftId, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const closed = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM cashier_shifts WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, shiftId],
      );
      const shift = rows[0];
      if (!shift) throw notFound('Cashier shift not found');
      if (shift.status !== 'open') throw conflict('This shift is already closed');

      const cash = await this.#computeShiftCash(client, {
        organizationId: ctx.organizationId,
        branchId: shift.branch_id,
        cashierUserId: shift.cashier_user_id,
        openedAt: shift.opened_at,
      });
      const expectedCash = subtractMoney(addMoney(shift.opening_float, cash.cash_in), cash.cash_out);
      const variance = subtractMoney(input.countedCash, expectedCash);

      const res = await client.query(
        `UPDATE cashier_shifts
            SET status = 'closed',
                closed_at = now(),
                cash_sales_total = $2,
                cash_refunds_total = $3,
                expected_cash = $4,
                counted_cash = $5,
                variance = $6,
                notes = COALESCE($7, notes),
                closed_by = $8
          WHERE id = $1
         RETURNING *`,
        [
          shiftId, cash.cash_in, cash.cash_out, expectedCash,
          input.countedCash, variance, input.notes ?? null, ctx.userId,
        ],
      );
      return res.rows[0];
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'pos.shift_closed', entityType: 'cashier_shift', entityId: shiftId,
      requestId, ip,
      after: {
        expectedCash: closed.expected_cash,
        countedCash: closed.counted_cash,
        variance: closed.variance,
      },
    });
    return closed;
  }
}

export function buildPosOpsRouter() {
  const service = new PosOpsService();
  const router = Router();
  router.use(authenticate);

  // Held bills
  router.get(
    '/held',
    requirePermission('sales.read'),
    validate('query', heldSaleQuerySchema),
    async (req, res, next) => {
      try {
        res.json({ data: await service.listHeld({ auth: req.auth, branchId: req.query.branchId }) });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/held',
    requirePermission('sales.write'),
    validate('body', createHeldSaleSchema),
    async (req, res, next) => {
      try {
        const held = await service.createHeld({ auth: req.auth, input: req.body });
        res.status(201).json({ data: held });
      } catch (err) { next(err); }
    },
  );
  router.delete(
    '/held/:id',
    requirePermission('sales.write'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({ data: await service.deleteHeld({ auth: req.auth, heldId: req.params.id }) });
      } catch (err) { next(err); }
    },
  );

  // Cashier shifts
  router.get(
    '/shifts/current',
    requirePermission('sales.read'),
    async (req, res, next) => {
      try {
        res.json({ data: await service.currentShift({ auth: req.auth }) });
      } catch (err) { next(err); }
    },
  );
  router.get(
    '/shifts',
    requirePermission('sales.read'),
    validate('query', shiftQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.listShifts({
          auth: req.auth, status: req.query.status, branchId: req.query.branchId,
          page: req.query.page, pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/shifts/open',
    requirePermission('sales.write'),
    validate('body', openShiftSchema),
    async (req, res, next) => {
      try {
        const shift = await service.openShift({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: shift });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/shifts/:id/close',
    requirePermission('sales.write'),
    validate('params', idParamSchema),
    validate('body', closeShiftSchema),
    async (req, res, next) => {
      try {
        const shift = await service.closeShift({
          auth: req.auth, shiftId: req.params.id, input: req.body,
          requestId: req.requestId, ip: req.ip,
        });
        res.json({ data: shift });
      } catch (err) { next(err); }
    },
  );

  return router;
}

export { PosOpsService };
