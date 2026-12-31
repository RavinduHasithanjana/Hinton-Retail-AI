/**
 * Phase 4 — Notifications engine (in-app).
 * Generates real alerts from live data: low stock, cheques due, credit overdue
 * and offline sync conflicts. Desktop/email/WhatsApp fan-out arrive with the
 * Phase 4+ job queue; the in-app store is the source of truth.
 */
import { Router } from 'express';
import {
  markNotificationsSchema,
  notificationQuerySchema,
} from '@hinton/validation';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query } from '../../database/pool.js';

/** Insert helper deduplicated per (org, kind, data->>'refId') per day. */
async function insertIfNew(ctx, rows) {
  for (const n of rows) {
    await query(
      ctx,
      `INSERT INTO notifications (organization_id, user_id, kind, title, body, data)
       SELECT $1, $2, $3, $4, $5, $6::jsonb
        WHERE NOT EXISTS (
          SELECT 1 FROM notifications
           WHERE organization_id = $1 AND kind = $3
             AND data->>'refId' = $7
             AND created_at::date = CURRENT_DATE
        )`,
      [
        n.organizationId, n.userId ?? null, n.kind, n.title, n.body,
        JSON.stringify({ ...n.data, refId: n.refId }), n.refId,
      ],
    );
  }
}

class NotificationsService {
  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  async list({ auth, unreadOnly, limit }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT * FROM notifications
        WHERE organization_id = $1
          AND (user_id IS NULL OR user_id = $2)
          ${unreadOnly ? 'AND read_at IS NULL' : ''}
        ORDER BY created_at DESC
        LIMIT $3`,
      [ctx.organizationId, ctx.userId, limit],
    );
    const unreadRes = await query(
      ctx,
      `SELECT count(*)::int AS n FROM notifications
        WHERE organization_id = $1
          AND (user_id IS NULL OR user_id = $2)
          AND read_at IS NULL`,
      [ctx.organizationId, ctx.userId],
    );
    return { rows, unreadCount: unreadRes.rows[0].n };
  }

  async markRead({ auth, ids }) {
    const ctx = this.#ctx(auth);
    if (ids && ids.length > 0) {
      await query(
        ctx,
        `UPDATE notifications
            SET read_at = now()
          WHERE organization_id = $1
            AND (user_id IS NULL OR user_id = $2)
            AND id = ANY($3::uuid[])
            AND read_at IS NULL`,
        [ctx.organizationId, ctx.userId, ids],
      );
    } else {
      await query(
        ctx,
        `UPDATE notifications
            SET read_at = now()
          WHERE organization_id = $1
            AND (user_id IS NULL OR user_id = $2)
            AND read_at IS NULL`,
        [ctx.organizationId, ctx.userId],
      );
    }
    return { marked: true };
  }

  /** Scan live data and materialize fresh alerts (idempotent per refId/day). */
  async generate({ auth }) {
    const ctx = this.#ctx(auth);
    const toInsert = [];

    // 1. Low stock (at or below min level, positive min only).
    const lowStock = await query(
      ctx,
      `SELECT p.id, p.sku, p.name, p.min_stock_level, ib.qty_on_hand, ib.qty_reserved
         FROM products p
         JOIN inventory_balances ib ON ib.product_id = p.id
        WHERE p.organization_id = $1 AND p.is_active AND p.min_stock_level > 0
          AND (ib.qty_on_hand - ib.qty_reserved) <= p.min_stock_level
        ORDER BY (ib.qty_on_hand - ib.qty_reserved) ASC
        LIMIT 20`,
      [ctx.organizationId],
    );
    for (const r of lowStock.rows) {
      toInsert.push({
        organizationId: ctx.organizationId,
        kind: 'low_stock',
        title: `Low stock: ${r.name}`,
        body: `Only ${Number(r.qty_on_hand) - Number(r.qty_reserved)} left (min level ${r.min_stock_level}). Reorder soon.`,
        refId: `low-stock:${r.id}`,
        data: { productId: r.id, sku: r.sku },
      });
    }

    // 2. Cheques due within 3 days or already overdue.
    const cheques = await query(
      ctx,
      `SELECT id, cheque_no, cheque_bank_name, direction, due_date, amount,
              (due_date - CURRENT_DATE) AS days_left
         FROM cheques
        WHERE organization_id = $1
          AND status IN ('received', 'deposited', 'issued')
          AND due_date <= CURRENT_DATE + 3
        ORDER BY due_date ASC`,
      [ctx.organizationId],
    );
    for (const r of cheques.rows) {
      const overdue = Number(r.days_left) < 0;
      toInsert.push({
        organizationId: ctx.organizationId,
        kind: 'cheque_due',
        title: overdue
          ? `Cheque overdue: #${r.cheque_no}`
          : `Cheque due ${r.days_left === '0' ? 'today' : `in ${r.days_left} day(s)`}: #${r.cheque_no}`,
        body: `${r.direction === 'received' ? 'Customer' : 'Supplier'} cheque ${r.cheque_bank_name} Rs ${r.amount} · ${r.due_date}`,
        refId: `cheque:${r.id}`,
        data: { chequeId: r.id, direction: r.direction },
      });
    }

    // 3. Customer credit overdue (open credit bills past due date).
    const credit = await query(
      ctx,
      `SELECT si.id, si.invoice_no, si.due_amount, c.name AS customer_name,
              COALESCE(si.due_date, (si.created_at AT TIME ZONE 'Asia/Colombo')::date) AS due_date
         FROM sales_invoices si
         JOIN customers c ON c.id = si.customer_id
        WHERE si.organization_id = $1 AND si.status = 'completed'
          AND si.due_amount > 0
          AND COALESCE(si.due_date, (si.created_at AT TIME ZONE 'Asia/Colombo')::date) < CURRENT_DATE
        ORDER BY due_date ASC
        LIMIT 20`,
      [ctx.organizationId],
    );
    for (const r of credit.rows) {
      toInsert.push({
        organizationId: ctx.organizationId,
        kind: 'credit_overdue',
        title: `Credit overdue: ${r.customer_name}`,
        body: `Invoice ${r.invoice_no} — Rs ${r.due_amount} unpaid since ${r.due_date}. Follow up for collection.`,
        refId: `credit:${r.id}`,
        data: { invoiceId: r.id, invoiceNo: r.invoice_no },
      });
    }

    // 4. Offline sync conflicts awaiting admin reconciliation.
    const conflicts = await query(
      ctx,
      `SELECT id, local_receipt_no, conflict_code
         FROM sync_events
        WHERE organization_id = $1 AND status = 'conflict'
        ORDER BY created_at DESC
        LIMIT 10`,
      [ctx.organizationId],
    );
    for (const r of conflicts.rows) {
      toInsert.push({
        organizationId: ctx.organizationId,
        kind: 'sync_conflict',
        title: `Offline sale needs review: ${r.local_receipt_no}`,
        body: `Conflict ${r.conflict_code} — open Offline Sync → Server Reconciliation Queue.`,
        refId: `sync:${r.id}`,
        data: { syncEventId: r.id },
      });
    }

    await insertIfNew(ctx, toInsert);
    return { generated: toInsert.length };
  }
}

export function buildNotificationsRouter() {
  const service = new NotificationsService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/',
    requirePermission('notifications.read'),
    validate('query', notificationQuerySchema),
    async (req, res, next) => {
      try {
        const result = await service.list({
          auth: req.auth, unreadOnly: req.query.unreadOnly, limit: req.query.limit,
        });
        res.json({ data: result.rows, meta: { unreadCount: result.unreadCount } });
      } catch (err) { next(err); }
    },
  );

  router.post(
    '/generate',
    requirePermission('notifications.read'),
    async (req, res, next) => {
      try {
        res.json({ data: await service.generate({ auth: req.auth }) });
      } catch (err) { next(err); }
    },
  );

  router.post(
    '/read',
    requirePermission('notifications.read'),
    validate('body', markNotificationsSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.markRead({ auth: req.auth, ids: req.body.ids }),
        });
      } catch (err) { next(err); }
    },
  );

  return router;
}

export { NotificationsService };
