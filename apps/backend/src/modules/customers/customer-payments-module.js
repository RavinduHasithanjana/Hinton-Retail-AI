/**
 * Customer credit collections — Phase 3.2.
 *
 * Collects repayments against open customer credit invoices (FIFO by due_date
 * or explicit per-invoice allocations), updates sales_invoices.paid_amount /
 * due_amount, records bank transactions / received PDC cheques when applicable,
 * and posts balanced double-entry journals (DR Cash/Bank/PDC Receivable, CR AR).
 */
import { Router } from 'express';
import {
  createCustomerPaymentSchema,
  customerPaymentQuerySchema,
  idParamSchema,
} from '@hinton/validation';
import { addMoney, compareMoney, subtractMoney } from '@hinton/shared-utils';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query, tx } from '../../database/pool.js';
import { ApiError, conflict, notFound } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';
import {
  colomboToday,
  insertBankTransactionTx,
  nextOrgDocumentNo,
  postJournalEntryTx,
  resolveBankAccountTx,
} from '../accounting/journal-poster.js';

const domainError = (status, code, message, details) =>
  new ApiError(status, code, message, details);

class CustomerPaymentService {
  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  async list({ auth, customerId, from, to, search, page, pageSize }) {
    const ctx = this.#ctx(auth);
    const params = [ctx.organizationId];
    let where = `WHERE p.organization_id = $1 AND p.direction = 'in' AND p.customer_id IS NOT NULL AND p.invoice_id IS NULL`;
    if (customerId) {
      params.push(customerId);
      where += ` AND p.customer_id = $${params.length}`;
    }
    if (from) {
      params.push(`${from}T00:00:00+05:30`);
      where += ` AND p.received_at >= $${params.length}`;
    }
    if (to) {
      params.push(`${to}T23:59:59+05:30`);
      where += ` AND p.received_at <= $${params.length}`;
    }
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      where += ` AND (lower(c.name) LIKE $${params.length} OR lower(COALESCE(p.reference, '')) LIKE $${params.length})`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);

    const { rows } = await query(
      ctx,
      `SELECT p.id, p.customer_id, c.name AS customer_name, c.code AS customer_code,
              p.branch_id, p.method, p.amount, p.reference, p.received_at,
              p.recorded_by, u.full_name AS recorded_by_name,
              COALESCE(a.alloc_count, 0)::int AS invoice_count,
              COUNT(*) OVER() AS _total
         FROM payments p
         JOIN customers c ON c.id = p.customer_id
         LEFT JOIN users u ON u.id = p.recorded_by
         LEFT JOIN (
           SELECT payment_id, COUNT(*) AS alloc_count
             FROM payment_allocations
            WHERE organization_id = $1
            GROUP BY payment_id
         ) a ON a.payment_id = p.id
        ${where}
        ORDER BY p.received_at DESC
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

  async openInvoices({ auth, customerId }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT id, invoice_no, created_at,
              COALESCE(due_date, (created_at AT TIME ZONE 'Asia/Colombo')::date) AS due_date,
              total, paid_amount, due_amount,
              (CURRENT_DATE > COALESCE(due_date, (created_at AT TIME ZONE 'Asia/Colombo')::date)) AS is_overdue
         FROM sales_invoices
        WHERE organization_id = $1 AND customer_id = $2
          AND status = 'completed' AND due_amount > 0
        ORDER BY COALESCE(due_date, (created_at AT TIME ZONE 'Asia/Colombo')::date) ASC, created_at ASC`,
      [ctx.organizationId, customerId],
    );
    return rows;
  }

  async recordCollection({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const result = await tx(ctx, async (client) => {
      const custRes = await client.query(
        `SELECT id, code, name, customer_type, is_active
           FROM customers
          WHERE organization_id = $1 AND id = $2
          FOR UPDATE`,
        [ctx.organizationId, input.customerId],
      );
      const customer = custRes.rows[0];
      if (!customer || !customer.is_active) throw notFound('Customer not found');
      if (customer.customer_type === 'walk_in') {
        throw domainError(422, 'WALK_IN_NO_CREDIT', 'Walk-in customers do not carry credit accounts');
      }

      // Resolve allocations: explicit or FIFO by due_date.
      const allocations = [];
      if (input.allocations && input.allocations.length > 0) {
        const ids = input.allocations.map((a) => a.invoiceId);
        const { rows: invoices } = await client.query(
          `SELECT id, invoice_no, customer_id, status, total, paid_amount, due_amount
             FROM sales_invoices
            WHERE organization_id = $1 AND id = ANY($2::uuid[])
            FOR UPDATE`,
          [ctx.organizationId, ids],
        );
        const byId = new Map(invoices.map((i) => [i.id, i]));
        let sum = '0.00';
        for (const alloc of input.allocations) {
          const inv = byId.get(alloc.invoiceId);
          if (!inv) throw notFound('One of the invoices does not exist');
          if (inv.customer_id !== input.customerId) {
            throw domainError(422, 'INVOICE_CUSTOMER_MISMATCH', 'Allocated invoice belongs to another customer');
          }
          if (inv.status !== 'completed') {
            throw domainError(422, 'INVOICE_NOT_OPEN', `Invoice ${inv.invoice_no} is not open`);
          }
          if (compareMoney(alloc.amount, inv.due_amount) > 0) {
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
        const { rows: open } = await client.query(
          `SELECT id, invoice_no, total, paid_amount, due_amount
             FROM sales_invoices
            WHERE organization_id = $1 AND customer_id = $2
              AND status = 'completed' AND due_amount > 0
            ORDER BY COALESCE(due_date, (created_at AT TIME ZONE 'Asia/Colombo')::date) ASC, created_at ASC
            FOR UPDATE`,
          [ctx.organizationId, input.customerId],
        );
        let remaining = input.amount;
        for (const inv of open) {
          if (compareMoney(remaining, '0.00') <= 0) break;
          const take = compareMoney(inv.due_amount, remaining) <= 0 ? inv.due_amount : remaining;
          allocations.push({ invoiceId: inv.id, invoiceNo: inv.invoice_no, amount: take });
          remaining = subtractMoney(remaining, take);
        }
      }

      const receiptNo = await nextOrgDocumentNo(client, ctx.organizationId, 'cpay', 'RCPT-');
      const isBankMethod = input.method === 'bank_transfer' || input.method === 'card';
      const bank = (isBankMethod || input.bankAccountId)
        ? await resolveBankAccountTx(client, ctx.organizationId, input.bankAccountId ?? null)
        : null;
      if (input.bankAccountId && !bank) throw notFound('Bank account not found');

      const payRes = await client.query(
        `INSERT INTO payments
           (organization_id, branch_id, customer_id, bank_account_id, direction, method,
            amount, reference, invoice_id, recorded_by)
         VALUES ($1,$2,$3,$4,'in',$5,$6,$7,NULL,$8)
         RETURNING *`,
        [
          ctx.organizationId, input.branchId, input.customerId, bank?.id ?? null,
          input.method, input.amount, input.reference ?? receiptNo, ctx.userId,
        ],
      );
      const payment = payRes.rows[0];

      for (const alloc of allocations) {
        await client.query(
          `INSERT INTO payment_allocations (organization_id, payment_id, invoice_id, allocated_amount)
           VALUES ($1,$2,$3,$4)`,
          [ctx.organizationId, payment.id, alloc.invoiceId, alloc.amount],
        );
        await client.query(
          `UPDATE sales_invoices
              SET paid_amount = paid_amount + $2,
                  due_amount = GREATEST(0, due_amount - $2),
                  updated_at = now()
            WHERE id = $1`,
          [alloc.invoiceId, alloc.amount],
        );
      }

      const todayStr = colomboToday();
      let chequeRow = null;
      if (input.method === 'cheque' && input.cheque) {
        try {
          const chqRes = await client.query(
            `INSERT INTO cheques
               (organization_id, branch_id, direction, bank_account_id, cheque_bank_name,
                cheque_no, cheque_date, due_date, payee_payer_name, customer_id, amount,
                status, payment_id, recorded_by)
             VALUES ($1,$2,'received',$3,$4,$5,$6,$7,$8,$9,$10,'received',$11,$12)
             RETURNING *`,
            [
              ctx.organizationId, input.branchId, bank?.id ?? null,
              input.cheque.chequeBankName, input.cheque.chequeNo,
              input.cheque.chequeDate ?? todayStr, input.cheque.dueDate,
              customer.name, input.customerId, input.amount, payment.id, ctx.userId,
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

      if (isBankMethod && bank) {
        await insertBankTransactionTx(client, {
          organizationId: ctx.organizationId,
          bankAccountId: bank.id,
          branchId: input.branchId,
          occurredOn: todayStr,
          direction: 'in',
          amount: input.amount,
          description: `Customer receipt ${receiptNo} from ${customer.name}`,
          reference: input.reference ?? receiptNo,
          sourceType: 'customer_payment',
          sourceId: payment.id,
          recordedBy: ctx.userId,
        });
      }

      const debitLeg =
        input.method === 'cash'
          ? { systemKey: 'cash_on_hand', debit: input.amount, credit: '0.00' }
          : input.method === 'cheque'
            ? { systemKey: 'pdc_receivable', debit: input.amount, credit: '0.00', customerId: input.customerId }
            : bank?.account_id
              ? { accountId: bank.account_id, debit: input.amount, credit: '0.00' }
              : { systemKey: 'bank_default', debit: input.amount, credit: '0.00' };

      await postJournalEntryTx(client, {
        organizationId: ctx.organizationId,
        branchId: input.branchId,
        entryDate: todayStr,
        memo: `Customer receipt ${receiptNo} from ${customer.name} (${input.method})`,
        sourceType: 'customer_payment',
        sourceId: payment.id,
        postedBy: ctx.userId,
        lines: [
          debitLeg,
          { systemKey: 'accounts_receivable', debit: '0.00', credit: input.amount, customerId: input.customerId },
        ],
      });

      return {
        receiptNo,
        payment: { ...payment, customer_name: customer.name },
        allocations,
        cheque: chequeRow,
      };
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'customer.payment_recorded', entityType: 'payment',
      entityId: result.payment.id, requestId, ip,
      after: {
        receiptNo: result.receiptNo,
        amount: result.payment.amount,
        method: result.payment.method,
        invoices: result.allocations.map((a) => a.invoiceNo),
      },
    });
    return result;
  }
}

export function buildCustomerPaymentRouter() {
  const service = new CustomerPaymentService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/',
    requirePermission('payments.read'),
    validate('query', customerPaymentQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.list({
          auth: req.auth,
          customerId: req.query.customerId,
          from: req.query.from,
          to: req.query.to,
          search: req.query.search,
          page: req.query.page,
          pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/open-invoices/:id',
    requirePermission('customers.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        const rows = await service.openInvoices({ auth: req.auth, customerId: req.params.id });
        res.json({ data: rows });
      } catch (err) { next(err); }
    },
  );

  router.post(
    '/',
    requirePermission('payments.manage'),
    validate('body', createCustomerPaymentSchema),
    async (req, res, next) => {
      try {
        const result = await service.recordCollection({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({
          data: {
            ...result.payment,
            receiptNo: result.receiptNo,
            allocations: result.allocations,
            cheque: result.cheque,
          },
        });
      } catch (err) { next(err); }
    },
  );

  return router;
}

export { CustomerPaymentService };
