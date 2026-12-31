/**
 * Cheques & Post-Dated Cheques (PDC) module — Phase 3.3.
 *
 * Full Sri Lankan hardware trade lifecycle:
 *   Received: received → deposited → cleared | returned (→ replaced) | cancelled
 *   Issued:   issued   → cleared   | returned (→ replaced) | cancelled
 *
 * Clearing posts bank_transactions + DR Bank / CR PDC Receivable (or DR PDC Payable / CR Bank).
 * Bouncing reverses PDC back into Customer AR or Supplier AP and restores open invoice balances.
 */
import { Router } from 'express';
import {
  bounceChequeSchema,
  cancelChequeSchema,
  chequeQuerySchema,
  clearChequeSchema,
  createChequeSchema,
  depositChequeSchema,
  idParamSchema,
  replaceChequeSchema,
} from '@hinton/validation';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query, tx } from '../../database/pool.js';
import { ApiError, conflict, notFound } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';
import {
  colomboToday,
  insertBankTransactionTx,
  postJournalEntryTx,
  resolveBankAccountTx,
} from '../accounting/journal-poster.js';

const domainError = (status, code, message, details) =>
  new ApiError(status, code, message, details);

class ChequeService {
  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  async list({ auth, direction, status, fromDue, toDue, customerId, supplierId, search, page, pageSize }) {
    const ctx = this.#ctx(auth);
    const params = [ctx.organizationId];
    let where = `WHERE ch.organization_id = $1`;
    if (direction) {
      params.push(direction);
      where += ` AND ch.direction = $${params.length}`;
    }
    if (status) {
      params.push(status);
      where += ` AND ch.status = $${params.length}`;
    }
    if (fromDue) {
      params.push(fromDue);
      where += ` AND ch.due_date >= $${params.length}::date`;
    }
    if (toDue) {
      params.push(toDue);
      where += ` AND ch.due_date <= $${params.length}::date`;
    }
    if (customerId) {
      params.push(customerId);
      where += ` AND ch.customer_id = $${params.length}`;
    }
    if (supplierId) {
      params.push(supplierId);
      where += ` AND ch.supplier_id = $${params.length}`;
    }
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      where += ` AND (lower(ch.cheque_no) LIKE $${params.length}
                     OR lower(ch.payee_payer_name) LIKE $${params.length}
                     OR lower(ch.cheque_bank_name) LIKE $${params.length})`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);

    const { rows } = await query(
      ctx,
      `SELECT ch.*, ba.bank_name AS deposit_bank_name, ba.account_no AS deposit_account_no,
              c.name AS customer_name, s.name AS supplier_name,
              (ch.status IN ('received','deposited','issued') AND ch.due_date <= CURRENT_DATE) AS is_mature,
              (ch.status IN ('received','deposited','issued') AND ch.due_date < CURRENT_DATE) AS is_overdue,
              COUNT(*) OVER() AS _total
         FROM cheques ch
         LEFT JOIN bank_accounts ba ON ba.id = ch.bank_account_id
         LEFT JOIN customers c ON c.id = ch.customer_id
         LEFT JOIN suppliers s ON s.id = ch.supplier_id
        ${where}
        ORDER BY ch.due_date ASC, ch.created_at DESC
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

  /** Summary metrics + 7/14/30-day maturity projections (single SQL round trip). */
  async summary({ auth }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT
         COALESCE(SUM(amount) FILTER (WHERE direction = 'received' AND status IN ('received','deposited')), 0)::numeric(15,2) AS pending_received_total,
         COUNT(*) FILTER (WHERE direction = 'received' AND status IN ('received','deposited'))::int AS pending_received_count,
         COALESCE(SUM(amount) FILTER (WHERE direction = 'issued' AND status = 'issued'), 0)::numeric(15,2) AS pending_issued_total,
         COUNT(*) FILTER (WHERE direction = 'issued' AND status = 'issued')::int AS pending_issued_count,
         COALESCE(SUM(amount) FILTER (WHERE direction = 'received' AND status IN ('received','deposited') AND due_date <= CURRENT_DATE + 7), 0)::numeric(15,2) AS due_week_received,
         COALESCE(SUM(amount) FILTER (WHERE direction = 'issued' AND status = 'issued' AND due_date <= CURRENT_DATE + 7), 0)::numeric(15,2) AS due_week_issued,
         COALESCE(SUM(amount) FILTER (WHERE direction = 'received' AND status IN ('received','deposited') AND due_date <= CURRENT_DATE + 30), 0)::numeric(15,2) AS due_month_received,
         COALESCE(SUM(amount) FILTER (WHERE direction = 'issued' AND status = 'issued' AND due_date <= CURRENT_DATE + 30), 0)::numeric(15,2) AS due_month_issued,
         COUNT(*) FILTER (WHERE status IN ('received','deposited','issued') AND due_date < CURRENT_DATE)::int AS overdue_count,
         COALESCE(SUM(amount) FILTER (WHERE status IN ('received','deposited','issued') AND due_date < CURRENT_DATE), 0)::numeric(15,2) AS overdue_total,
         COUNT(*) FILTER (WHERE status = 'returned')::int AS returned_count,
         COALESCE(SUM(amount) FILTER (WHERE status = 'returned'), 0)::numeric(15,2) AS returned_total
       FROM cheques
      WHERE organization_id = $1`,
      [ctx.organizationId],
    );
    return rows[0];
  }

  async get({ auth, chequeId }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT ch.*, ba.bank_name AS deposit_bank_name, ba.account_no AS deposit_account_no,
              c.name AS customer_name, s.name AS supplier_name
         FROM cheques ch
         LEFT JOIN bank_accounts ba ON ba.id = ch.bank_account_id
         LEFT JOIN customers c ON c.id = ch.customer_id
         LEFT JOIN suppliers s ON s.id = ch.supplier_id
        WHERE ch.organization_id = $1 AND ch.id = $2`,
      [ctx.organizationId, chequeId],
    );
    if (!rows[0]) throw notFound('Cheque not found');
    return rows[0];
  }

  async create({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const initialStatus = input.direction === 'received' ? 'received' : 'issued';
    const chequeDate = input.chequeDate ?? colomboToday();

    const cheque = await tx(ctx, async (client) => {
      if (input.bankAccountId) {
        const bank = await resolveBankAccountTx(client, ctx.organizationId, input.bankAccountId);
        if (!bank) throw notFound('Bank account not found');
      }
      try {
        const { rows } = await client.query(
          `INSERT INTO cheques
             (organization_id, branch_id, direction, bank_account_id, cheque_bank_name,
              cheque_no, cheque_date, due_date, payee_payer_name, customer_id, supplier_id,
              amount, status, notes, recorded_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
           RETURNING *`,
          [
            ctx.organizationId, input.branchId ?? null, input.direction,
            input.bankAccountId ?? null, input.chequeBankName, input.chequeNo,
            chequeDate, input.dueDate, input.payeePayerName,
            input.customerId ?? null, input.supplierId ?? null,
            input.amount, initialStatus, input.notes ?? null, ctx.userId,
          ],
        );
        return rows[0];
      } catch (err) {
        if (err && err.code === '23505') {
          throw conflict(`Cheque ${input.chequeNo} (${input.chequeBankName}) is already registered`);
        }
        throw err;
      }
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'cheque.created', entityType: 'cheque', entityId: cheque.id,
      requestId, ip,
      after: { direction: cheque.direction, chequeNo: cheque.cheque_no, amount: cheque.amount, dueDate: cheque.due_date },
    });
    return cheque;
  }

  async deposit({ auth, chequeId, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const updated = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM cheques WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, chequeId],
      );
      const ch = rows[0];
      if (!ch) throw notFound('Cheque not found');
      if (ch.direction !== 'received') {
        throw domainError(422, 'INVALID_CHEQUE_ACTION', 'Only received cheques can be deposited');
      }
      if (ch.status !== 'received') {
        throw conflict(`Cheque must be in "received" state to deposit (current: ${ch.status})`);
      }
      const bank = await resolveBankAccountTx(client, ctx.organizationId, input.bankAccountId);
      if (!bank) throw notFound('Deposit bank account not found');

      const res = await client.query(
        `UPDATE cheques
            SET status = 'deposited',
                bank_account_id = $2,
                deposit_date = $3,
                notes = COALESCE($4, notes),
                updated_at = now()
          WHERE id = $1
         RETURNING *`,
        [chequeId, bank.id, input.depositDate ?? colomboToday(), input.notes ?? null],
      );
      return res.rows[0];
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'cheque.deposited', entityType: 'cheque', entityId: chequeId,
      requestId, ip, after: { chequeNo: updated.cheque_no, bankAccountId: updated.bank_account_id },
    });
    return updated;
  }

  async clear({ auth, chequeId, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const clearedDate = input.clearedDate ?? colomboToday();

    const updated = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM cheques WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, chequeId],
      );
      const ch = rows[0];
      if (!ch) throw notFound('Cheque not found');

      const allowed = ch.direction === 'received' ? ['received', 'deposited'] : ['issued'];
      if (!allowed.includes(ch.status)) {
        throw conflict(`Cannot clear cheque in state "${ch.status}"`);
      }

      const bankId = input.bankAccountId ?? ch.bank_account_id ?? null;
      const bank = await resolveBankAccountTx(client, ctx.organizationId, bankId);
      if (input.bankAccountId && !bank) throw notFound('Bank account not found');

      const res = await client.query(
        `UPDATE cheques
            SET status = 'cleared',
                bank_account_id = COALESCE($2, bank_account_id),
                cleared_date = $3,
                notes = COALESCE($4, notes),
                updated_at = now()
          WHERE id = $1
         RETURNING *`,
        [chequeId, bank?.id ?? null, clearedDate, input.notes ?? null],
      );
      const cleared = res.rows[0];

      // Post bank transaction + double-entry journal.
      const bankGlLeg = (isDebit) =>
        bank?.account_id
          ? { accountId: bank.account_id, debit: isDebit ? ch.amount : '0.00', credit: isDebit ? '0.00' : ch.amount }
          : { systemKey: 'bank_default', debit: isDebit ? ch.amount : '0.00', credit: isDebit ? '0.00' : ch.amount };

      if (ch.direction === 'received') {
        if (bank) {
          await insertBankTransactionTx(client, {
            organizationId: ctx.organizationId,
            bankAccountId: bank.id,
            branchId: ch.branch_id,
            occurredOn: clearedDate,
            direction: 'in',
            amount: ch.amount,
            description: `Cheque cleared #${ch.cheque_no} (${ch.payee_payer_name})`,
            reference: ch.cheque_no,
            sourceType: 'cheque',
            sourceId: ch.id,
            recordedBy: ctx.userId,
          });
        }
        await postJournalEntryTx(client, {
          organizationId: ctx.organizationId,
          branchId: ch.branch_id,
          entryDate: clearedDate,
          memo: `Received cheque cleared #${ch.cheque_no} — ${ch.payee_payer_name}`,
          sourceType: 'cheque_clear',
          sourceId: ch.id,
          postedBy: ctx.userId,
          lines: [
            bankGlLeg(true),
            { systemKey: 'pdc_receivable', debit: '0.00', credit: ch.amount, customerId: ch.customer_id },
          ],
        });
      } else {
        if (bank) {
          await insertBankTransactionTx(client, {
            organizationId: ctx.organizationId,
            bankAccountId: bank.id,
            branchId: ch.branch_id,
            occurredOn: clearedDate,
            direction: 'out',
            amount: ch.amount,
            description: `Issued cheque cleared #${ch.cheque_no} (${ch.payee_payer_name})`,
            reference: ch.cheque_no,
            sourceType: 'cheque',
            sourceId: ch.id,
            recordedBy: ctx.userId,
          });
        }
        await postJournalEntryTx(client, {
          organizationId: ctx.organizationId,
          branchId: ch.branch_id,
          entryDate: clearedDate,
          memo: `Issued cheque cleared #${ch.cheque_no} — ${ch.payee_payer_name}`,
          sourceType: 'cheque_clear',
          sourceId: ch.id,
          postedBy: ctx.userId,
          lines: [
            { systemKey: 'pdc_payable', debit: ch.amount, credit: '0.00', supplierId: ch.supplier_id },
            bankGlLeg(false),
          ],
        });
      }

      return cleared;
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'cheque.cleared', entityType: 'cheque', entityId: chequeId,
      requestId, ip, after: { chequeNo: updated.cheque_no, amount: updated.amount, clearedDate },
    });
    return updated;
  }

  async bounce({ auth, chequeId, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const returnedDate = input.returnedDate ?? colomboToday();

    const updated = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM cheques WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, chequeId],
      );
      const ch = rows[0];
      if (!ch) throw notFound('Cheque not found');
      if (!['received', 'deposited', 'issued'].includes(ch.status)) {
        throw conflict(`Cannot mark cheque returned from state "${ch.status}"`);
      }

      const res = await client.query(
        `UPDATE cheques
            SET status = 'returned',
                returned_date = $2,
                returned_reason = $3,
                updated_at = now()
          WHERE id = $1
         RETURNING *`,
        [chequeId, returnedDate, input.reason],
      );

      // Reverse PDC back into AR / AP and reopen linked invoice due amounts.
      if (ch.direction === 'received') {
        if (ch.payment_id) {
          const allocs = await client.query(
            `SELECT invoice_id, allocated_amount FROM payment_allocations WHERE payment_id = $1`,
            [ch.payment_id],
          );
          for (const a of allocs.rows) {
            await client.query(
              `UPDATE sales_invoices
                  SET paid_amount = GREATEST(0, paid_amount - $2),
                      due_amount = due_amount + $2,
                      updated_at = now()
                WHERE id = $1`,
              [a.invoice_id, a.allocated_amount],
            );
          }
        }
        await postJournalEntryTx(client, {
          organizationId: ctx.organizationId,
          branchId: ch.branch_id,
          entryDate: returnedDate,
          memo: `Bounced received cheque #${ch.cheque_no} (${ch.payee_payer_name}): ${input.reason}`,
          sourceType: 'cheque_bounce',
          sourceId: ch.id,
          postedBy: ctx.userId,
          lines: [
            { systemKey: 'accounts_receivable', debit: ch.amount, credit: '0.00', customerId: ch.customer_id },
            { systemKey: 'pdc_receivable', debit: '0.00', credit: ch.amount, customerId: ch.customer_id },
          ],
        });
      } else {
        if (ch.supplier_payment_id) {
          const allocs = await client.query(
            `SELECT purchase_invoice_id, allocated_amount
               FROM supplier_payment_allocations
              WHERE payment_id = $1`,
            [ch.supplier_payment_id],
          );
          for (const a of allocs.rows) {
            await client.query(
              `UPDATE purchase_invoices
                  SET paid_amount = GREATEST(0, paid_amount - $2),
                      due_amount = due_amount + $2,
                      status = CASE
                        WHEN GREATEST(0, paid_amount - $2) <= 0 THEN 'unpaid'
                        ELSE 'partial'
                      END,
                      updated_at = now()
                WHERE id = $1`,
              [a.purchase_invoice_id, a.allocated_amount],
            );
          }
        }
        await postJournalEntryTx(client, {
          organizationId: ctx.organizationId,
          branchId: ch.branch_id,
          entryDate: returnedDate,
          memo: `Returned issued cheque #${ch.cheque_no} (${ch.payee_payer_name}): ${input.reason}`,
          sourceType: 'cheque_bounce',
          sourceId: ch.id,
          postedBy: ctx.userId,
          lines: [
            { systemKey: 'pdc_payable', debit: ch.amount, credit: '0.00', supplierId: ch.supplier_id },
            { systemKey: 'accounts_payable', debit: '0.00', credit: ch.amount, supplierId: ch.supplier_id },
          ],
        });
      }

      return res.rows[0];
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'cheque.returned', entityType: 'cheque', entityId: chequeId,
      requestId, ip, after: { chequeNo: updated.cheque_no, reason: input.reason },
    });
    return updated;
  }

  async replace({ auth, chequeId, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const out = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM cheques WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, chequeId],
      );
      const old = rows[0];
      if (!old) throw notFound('Cheque not found');
      if (old.status !== 'returned') {
        throw conflict('Only returned/bounced cheques can be replaced');
      }

      const nextStatus = old.direction === 'received' ? 'received' : 'issued';
      let replacement;
      try {
        const ins = await client.query(
          `INSERT INTO cheques
             (organization_id, branch_id, direction, bank_account_id, cheque_bank_name,
              cheque_no, cheque_date, due_date, payee_payer_name, customer_id, supplier_id,
              amount, status, notes, recorded_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
           RETURNING *`,
          [
            ctx.organizationId, old.branch_id, old.direction, old.bank_account_id,
            input.chequeBankName, input.chequeNo, input.chequeDate ?? colomboToday(),
            input.dueDate, old.payee_payer_name, old.customer_id, old.supplier_id,
            input.amount ?? old.amount, nextStatus,
            input.notes ?? `Replacement for returned cheque #${old.cheque_no}`, ctx.userId,
          ],
        );
        replacement = ins.rows[0];
      } catch (err) {
        if (err && err.code === '23505') {
          throw conflict(`Replacement cheque ${input.chequeNo} (${input.chequeBankName}) already exists`);
        }
        throw err;
      }

      await client.query(
        `UPDATE cheques SET status = 'replaced', replaced_by_id = $2, updated_at = now()
          WHERE id = $1`,
        [old.id, replacement.id],
      );

      // Re-establish PDC balance against AR/AP for the replacement cheque.
      const amt = replacement.amount;
      await postJournalEntryTx(client, {
        organizationId: ctx.organizationId,
        branchId: old.branch_id,
        entryDate: colomboToday(),
        memo: `Replacement cheque #${replacement.cheque_no} for #${old.cheque_no}`,
        sourceType: 'manual',
        sourceId: replacement.id,
        postedBy: ctx.userId,
        lines:
          old.direction === 'received'
            ? [
                { systemKey: 'pdc_receivable', debit: amt, credit: '0.00', customerId: old.customer_id },
                { systemKey: 'accounts_receivable', debit: '0.00', credit: amt, customerId: old.customer_id },
              ]
            : [
                { systemKey: 'accounts_payable', debit: amt, credit: '0.00', supplierId: old.supplier_id },
                { systemKey: 'pdc_payable', debit: '0.00', credit: amt, supplierId: old.supplier_id },
              ],
      });

      return replacement;
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'cheque.replaced', entityType: 'cheque', entityId: chequeId,
      requestId, ip, after: { replacementId: out.id, replacementNo: out.cheque_no },
    });
    return out;
  }

  async cancel({ auth, chequeId, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const updated = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM cheques WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, chequeId],
      );
      const ch = rows[0];
      if (!ch) throw notFound('Cheque not found');
      if (!['draft', 'received', 'issued'].includes(ch.status)) {
        throw conflict(`Cannot cancel cheque in state "${ch.status}"`);
      }
      const res = await client.query(
        `UPDATE cheques
            SET status = 'cancelled',
                notes = COALESCE($2, notes),
                updated_at = now()
          WHERE id = $1
         RETURNING *`,
        [chequeId, input.reason ?? null],
      );
      return res.rows[0];
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'cheque.cancelled', entityType: 'cheque', entityId: chequeId,
      requestId, ip, after: { chequeNo: updated.cheque_no, reason: input.reason },
    });
    return updated;
  }
}

export function buildChequesRouter() {
  const service = new ChequeService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/summary',
    requirePermission('cheques.read'),
    async (req, res, next) => {
      try {
        res.json({ data: await service.summary({ auth: req.auth }) });
      } catch (err) { next(err); }
    },
  );
  router.get(
    '/',
    requirePermission('cheques.read'),
    validate('query', chequeQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.list({
          auth: req.auth,
          direction: req.query.direction,
          status: req.query.status,
          fromDue: req.query.fromDue,
          toDue: req.query.toDue,
          customerId: req.query.customerId,
          supplierId: req.query.supplierId,
          search: req.query.search,
          page: req.query.page,
          pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );
  router.get(
    '/:id',
    requirePermission('cheques.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({ data: await service.get({ auth: req.auth, chequeId: req.params.id }) });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/',
    requirePermission('cheques.manage'),
    validate('body', createChequeSchema),
    async (req, res, next) => {
      try {
        const ch = await service.create({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: ch });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/:id/deposit',
    requirePermission('cheques.manage'),
    validate('params', idParamSchema),
    validate('body', depositChequeSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.deposit({
            auth: req.auth, chequeId: req.params.id, input: req.body,
            requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/:id/clear',
    requirePermission('cheques.manage'),
    validate('params', idParamSchema),
    validate('body', clearChequeSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.clear({
            auth: req.auth, chequeId: req.params.id, input: req.body,
            requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/:id/bounce',
    requirePermission('cheques.manage'),
    validate('params', idParamSchema),
    validate('body', bounceChequeSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.bounce({
            auth: req.auth, chequeId: req.params.id, input: req.body,
            requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/:id/replace',
    requirePermission('cheques.manage'),
    validate('params', idParamSchema),
    validate('body', replaceChequeSchema),
    async (req, res, next) => {
      try {
        const ch = await service.replace({
          auth: req.auth, chequeId: req.params.id, input: req.body,
          requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: ch });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/:id/cancel',
    requirePermission('cheques.manage'),
    validate('params', idParamSchema),
    validate('body', cancelChequeSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.cancel({
            auth: req.auth, chequeId: req.params.id, input: req.body,
            requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );

  return router;
}

export { ChequeService };
