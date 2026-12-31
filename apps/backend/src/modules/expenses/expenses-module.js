/**
 * Expenses module — Phase 3.4:
 * Expense categories (mapped to GL expense accounts), approval workflow
 * (pending → approved → paid | rejected), recurring schedules, receipt links,
 * and automatic double-entry journal + bank ledger postings on payment.
 */
import { Router } from 'express';
import {
  createExpenseCategorySchema,
  createExpenseSchema,
  expenseQuerySchema,
  idParamSchema,
  payExpenseSchema,
  rejectExpenseSchema,
} from '@hinton/validation';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query, tx } from '../../database/pool.js';
import { conflict, notFound } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';
import { ensureFinancialDefaults } from '../accounting/coa-defaults.js';
import {
  colomboToday,
  insertBankTransactionTx,
  postJournalEntryTx,
  resolveBankAccountTx,
} from '../accounting/journal-poster.js';

function computeNextDueDate(dateStr, recurrence) {
  if (!recurrence || recurrence === 'none') return null;
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (recurrence === 'weekly') d.setUTCDate(d.getUTCDate() + 7);
  else if (recurrence === 'monthly') d.setUTCMonth(d.getUTCMonth() + 1);
  else if (recurrence === 'quarterly') d.setUTCMonth(d.getUTCMonth() + 3);
  else if (recurrence === 'yearly') d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

class ExpenseService {
  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  async #nextExpenseNo(client, organizationId, branchId) {
    const { rows } = await client.query(
      `INSERT INTO document_sequences (organization_id, branch_id, kind, next_val)
       VALUES ($1, $2, 'expense', 2)
       ON CONFLICT (organization_id, branch_id, kind)
         DO UPDATE SET next_val = document_sequences.next_val + 1
       RETURNING next_val - 1 AS current_val`,
      [organizationId, branchId],
    );
    return `EXP-${String(Number(rows[0].current_val)).padStart(6, '0')}`;
  }

  async #postExpensePaymentTx(client, { ctx, expense, categoryAccountId, method, bankAccountId, reference }) {
    const isBank = method === 'bank_transfer' || method === 'card';
    const bank = (isBank || bankAccountId)
      ? await resolveBankAccountTx(client, ctx.organizationId, bankAccountId ?? null)
      : null;
    if (bankAccountId && !bank) throw notFound('Bank account not found');

    const dateStr = expense.expense_date instanceof Date
      ? expense.expense_date.toISOString().slice(0, 10)
      : String(expense.expense_date).slice(0, 10);

    if (isBank && bank) {
      await insertBankTransactionTx(client, {
        organizationId: ctx.organizationId,
        bankAccountId: bank.id,
        branchId: expense.branch_id,
        occurredOn: dateStr,
        direction: 'out',
        amount: expense.amount,
        description: `Expense ${expense.expense_no}: ${expense.description}`,
        reference: reference ?? expense.reference ?? expense.expense_no,
        sourceType: 'expense',
        sourceId: expense.id,
        recordedBy: ctx.userId,
      });
    }

    const debitLeg = categoryAccountId
      ? { accountId: categoryAccountId, debit: expense.amount, credit: '0.00' }
      : { systemKey: 'operating_expenses', debit: expense.amount, credit: '0.00' };

    const creditLeg =
      method === 'cash'
        ? { systemKey: 'cash_on_hand', debit: '0.00', credit: expense.amount }
        : method === 'cheque'
          ? { systemKey: 'pdc_payable', debit: '0.00', credit: expense.amount }
          : bank?.account_id
            ? { accountId: bank.account_id, debit: '0.00', credit: expense.amount }
            : { systemKey: 'bank_default', debit: '0.00', credit: expense.amount };

    await postJournalEntryTx(client, {
      organizationId: ctx.organizationId,
      branchId: expense.branch_id,
      entryDate: dateStr,
      memo: `Expense ${expense.expense_no}: ${expense.description}`,
      sourceType: 'expense',
      sourceId: expense.id,
      postedBy: ctx.userId,
      lines: [debitLeg, creditLeg],
    });

    return bank?.id ?? null;
  }

  async listCategories({ auth }) {
    const ctx = this.#ctx(auth);
    let { rows } = await query(
      ctx,
      `SELECT ec.*, a.code AS account_code, a.name AS account_name
         FROM expense_categories ec
         LEFT JOIN accounts a ON a.id = ec.account_id
        WHERE ec.organization_id = $1 AND ec.is_active
        ORDER BY ec.name ASC`,
      [ctx.organizationId],
    );
    if (rows.length === 0) {
      await tx(ctx, (client) => ensureFinancialDefaults(client, ctx.organizationId));
      ({ rows } = await query(
        ctx,
        `SELECT ec.*, a.code AS account_code, a.name AS account_name
           FROM expense_categories ec
           LEFT JOIN accounts a ON a.id = ec.account_id
          WHERE ec.organization_id = $1 AND ec.is_active
          ORDER BY ec.name ASC`,
        [ctx.organizationId],
      ));
    }
    return rows;
  }

  async createCategory({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const cat = await tx(ctx, async (client) => {
      const defaults = await ensureFinancialDefaults(client, ctx.organizationId);
      const accountId = input.accountId ?? defaults.get('operating_expenses') ?? null;
      try {
        const { rows } = await client.query(
          `INSERT INTO expense_categories (organization_id, code, name, account_id)
           VALUES ($1,$2,$3,$4)
           RETURNING *`,
          [ctx.organizationId, input.code, input.name, accountId],
        );
        return rows[0];
      } catch (err) {
        if (err && err.code === '23505') throw conflict('Expense category code or name already exists');
        throw err;
      }
    });
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'expense.category_created', entityType: 'expense_category', entityId: cat.id,
      requestId, ip, after: { code: cat.code, name: cat.name },
    });
    return cat;
  }

  async list({ auth, status, categoryId, branchId, from, to, search, page, pageSize }) {
    const ctx = this.#ctx(auth);
    const params = [ctx.organizationId];
    let where = `WHERE e.organization_id = $1`;
    if (status) { params.push(status); where += ` AND e.status = $${params.length}`; }
    if (categoryId) { params.push(categoryId); where += ` AND e.category_id = $${params.length}`; }
    if (branchId) { params.push(branchId); where += ` AND e.branch_id = $${params.length}`; }
    if (from) { params.push(from); where += ` AND e.expense_date >= $${params.length}::date`; }
    if (to) { params.push(to); where += ` AND e.expense_date <= $${params.length}::date`; }
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      where += ` AND (lower(e.expense_no) LIKE $${params.length}
                     OR lower(e.description) LIKE $${params.length}
                     OR lower(COALESCE(e.vendor_name, '')) LIKE $${params.length})`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);

    const { rows } = await query(
      ctx,
      `SELECT e.*, ec.name AS category_name, ec.code AS category_code,
              b.code AS branch_code, b.name AS branch_name,
              u.full_name AS created_by_name, au.full_name AS approved_by_name,
              COUNT(*) OVER() AS _total
         FROM expenses e
         JOIN expense_categories ec ON ec.id = e.category_id
         JOIN branches b ON b.id = e.branch_id
         LEFT JOIN users u ON u.id = e.created_by
         LEFT JOIN users au ON au.id = e.approved_by
        ${where}
        ORDER BY e.expense_date DESC, e.created_at DESC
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

  async create({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const canApprove = auth.permissions.has('expenses.approve');
    const instantPay = Boolean(input.payImmediately && canApprove);
    const expenseDate = input.expenseDate ?? colomboToday();
    const nextDueDate = computeNextDueDate(expenseDate, input.recurrence);

    const expense = await tx(ctx, async (client) => {
      const catRes = await client.query(
        `SELECT id, name, account_id FROM expense_categories
          WHERE organization_id = $1 AND id = $2 AND is_active`,
        [ctx.organizationId, input.categoryId],
      );
      const category = catRes.rows[0];
      if (!category) throw notFound('Expense category not found');

      const expenseNo = await this.#nextExpenseNo(client, ctx.organizationId, input.branchId);
      const initialStatus = instantPay ? 'paid' : 'pending';

      const { rows } = await client.query(
        `INSERT INTO expenses
           (organization_id, branch_id, category_id, expense_no, expense_date, amount,
            payment_method, bank_account_id, vendor_name, description, reference,
            receipt_url, recurrence, next_due_date, status, created_by,
            approved_by, approved_at, paid_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
         RETURNING *`,
        [
          ctx.organizationId, input.branchId, input.categoryId, expenseNo, expenseDate,
          input.amount, input.paymentMethod, input.bankAccountId ?? null,
          input.vendorName ?? null, input.description, input.reference ?? null,
          input.receiptUrl ?? null, input.recurrence, nextDueDate, initialStatus, ctx.userId,
          instantPay ? ctx.userId : null,
          instantPay ? new Date() : null,
          instantPay ? new Date() : null,
        ],
      );
      const created = rows[0];

      if (instantPay) {
        const usedBankId = await this.#postExpensePaymentTx(client, {
          ctx,
          expense: created,
          categoryAccountId: category.account_id,
          method: input.paymentMethod,
          bankAccountId: input.bankAccountId ?? null,
          reference: input.reference ?? null,
        });
        if (usedBankId && !created.bank_account_id) {
          await client.query(`UPDATE expenses SET bank_account_id = $2 WHERE id = $1`, [created.id, usedBankId]);
          created.bank_account_id = usedBankId;
        }
      }

      return { ...created, category_name: category.name };
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: instantPay ? 'expense.created_and_paid' : 'expense.created',
      entityType: 'expense', entityId: expense.id, requestId, ip,
      after: { expenseNo: expense.expense_no, amount: expense.amount, status: expense.status },
    });
    return expense;
  }

  async approve({ auth, expenseId, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const updated = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM expenses WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, expenseId],
      );
      if (!rows[0]) throw notFound('Expense not found');
      if (rows[0].status !== 'pending') {
        throw conflict(`Only pending expenses can be approved (current: ${rows[0].status})`);
      }
      const res = await client.query(
        `UPDATE expenses
            SET status = 'approved', approved_by = $2, approved_at = now(), updated_at = now()
          WHERE id = $1
         RETURNING *`,
        [expenseId, ctx.userId],
      );
      return res.rows[0];
    });
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'expense.approved', entityType: 'expense', entityId: expenseId,
      requestId, ip, after: { expenseNo: updated.expense_no },
    });
    return updated;
  }

  async reject({ auth, expenseId, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const updated = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM expenses WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, expenseId],
      );
      if (!rows[0]) throw notFound('Expense not found');
      if (rows[0].status !== 'pending') {
        throw conflict(`Only pending expenses can be rejected (current: ${rows[0].status})`);
      }
      const res = await client.query(
        `UPDATE expenses
            SET status = 'rejected', approved_by = $2, approved_at = now(),
                description = CASE WHEN $3::text IS NOT NULL THEN description || ' [Rejected: ' || $3 || ']' ELSE description END,
                updated_at = now()
          WHERE id = $1
         RETURNING *`,
        [expenseId, ctx.userId, input.reason ?? null],
      );
      return res.rows[0];
    });
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'expense.rejected', entityType: 'expense', entityId: expenseId,
      requestId, ip, after: { expenseNo: updated.expense_no, reason: input.reason },
    });
    return updated;
  }

  async pay({ auth, expenseId, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const updated = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT e.*, ec.account_id AS category_account_id
           FROM expenses e
           JOIN expense_categories ec ON ec.id = e.category_id
          WHERE e.organization_id = $1 AND e.id = $2
          FOR UPDATE OF e`,
        [ctx.organizationId, expenseId],
      );
      const exp = rows[0];
      if (!exp) throw notFound('Expense not found');
      if (exp.status !== 'approved') {
        throw conflict(`Expense must be approved before payment (current: ${exp.status})`);
      }
      const method = input.paymentMethod ?? exp.payment_method;
      const bankAccountId = input.bankAccountId ?? exp.bank_account_id ?? null;

      const usedBankId = await this.#postExpensePaymentTx(client, {
        ctx,
        expense: exp,
        categoryAccountId: exp.category_account_id,
        method,
        bankAccountId,
        reference: input.reference ?? exp.reference,
      });

      const res = await client.query(
        `UPDATE expenses
            SET status = 'paid',
                payment_method = $2,
                bank_account_id = COALESCE($3, bank_account_id),
                reference = COALESCE($4, reference),
                paid_at = now(),
                updated_at = now()
          WHERE id = $1
         RETURNING *`,
        [expenseId, method, usedBankId, input.reference ?? null],
      );
      return res.rows[0];
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'expense.paid', entityType: 'expense', entityId: expenseId,
      requestId, ip, after: { expenseNo: updated.expense_no, amount: updated.amount, method: updated.payment_method },
    });
    return updated;
  }
}

export function buildExpensesRouter() {
  const service = new ExpenseService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/categories',
    requirePermission('expenses.read'),
    async (req, res, next) => {
      try {
        res.json({ data: await service.listCategories({ auth: req.auth }) });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/categories',
    requirePermission('expenses.manage'),
    validate('body', createExpenseCategorySchema),
    async (req, res, next) => {
      try {
        const cat = await service.createCategory({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: cat });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/',
    requirePermission('expenses.read'),
    validate('query', expenseQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.list({
          auth: req.auth,
          status: req.query.status,
          categoryId: req.query.categoryId,
          branchId: req.query.branchId,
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
  router.post(
    '/',
    requirePermission('expenses.manage'),
    validate('body', createExpenseSchema),
    async (req, res, next) => {
      try {
        const exp = await service.create({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: exp });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/:id/approve',
    requirePermission('expenses.approve'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.approve({
            auth: req.auth, expenseId: req.params.id, requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/:id/reject',
    requirePermission('expenses.approve'),
    validate('params', idParamSchema),
    validate('body', rejectExpenseSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.reject({
            auth: req.auth, expenseId: req.params.id, input: req.body,
            requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/:id/pay',
    requirePermission('expenses.manage'),
    validate('params', idParamSchema),
    validate('body', payExpenseSchema),
    async (req, res, next) => {
      try {
        res.json({
          data: await service.pay({
            auth: req.auth, expenseId: req.params.id, input: req.body,
            requestId: req.requestId, ip: req.ip,
          }),
        });
      } catch (err) { next(err); }
    },
  );

  return router;
}

export { ExpenseService };
