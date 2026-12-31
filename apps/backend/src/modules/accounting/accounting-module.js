/**
 * Accounting module — Chart of Accounts, Journal Entries (manual + automated
 * ledger inspection + reversals) and Financial Periods (open/close locks).
 */
import { Router } from 'express';
import {
  accountQuerySchema,
  closeFinancialPeriodSchema,
  createAccountSchema,
  createFinancialPeriodSchema,
  createJournalEntrySchema,
  idParamSchema,
  journalQuerySchema,
  reverseJournalSchema,
  updateAccountSchema,
} from '@hinton/validation';
import { authenticate, requirePermission } from '../../middlewares/auth.js';
import { validate } from '../../middlewares/validate.js';
import { query, tx } from '../../database/pool.js';
import { conflict, notFound } from '../../utils/errors.js';
import { recordAudit } from '../audit/audit-service.js';
import { ensureFinancialDefaults } from './coa-defaults.js';
import {
  colomboToday,
  postJournalEntryTx,
  reverseJournalEntryTx,
} from './journal-poster.js';

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------
class AccountingRepository {
  async listAccounts(ctx, { type, activeOnly, search }) {
    const params = [ctx.organizationId];
    let where = `WHERE a.organization_id = $1`;
    if (activeOnly) where += ` AND a.is_active`;
    if (type) {
      params.push(type);
      where += ` AND a.type = $${params.length}`;
    }
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      where += ` AND (lower(a.code) LIKE $${params.length} OR lower(a.name) LIKE $${params.length})`;
    }
    const { rows } = await query(
      ctx,
      `SELECT a.id, a.code, a.name, a.type, a.subtype, a.system_key, a.parent_id,
              a.opening_balance, a.is_system, a.is_active,
              COALESCE(t.total_debit, 0)::numeric(15,2) AS total_debit,
              COALESCE(t.total_credit, 0)::numeric(15,2) AS total_credit,
              CASE
                WHEN a.type IN ('asset', 'expense')
                  THEN (a.opening_balance + COALESCE(t.total_debit, 0) - COALESCE(t.total_credit, 0))::numeric(15,2)
                ELSE (a.opening_balance + COALESCE(t.total_credit, 0) - COALESCE(t.total_debit, 0))::numeric(15,2)
              END AS balance
         FROM accounts a
         LEFT JOIN (
           SELECT jel.account_id,
                  SUM(jel.debit) AS total_debit,
                  SUM(jel.credit) AS total_credit
             FROM journal_entry_lines jel
             JOIN journal_entries je ON je.id = jel.entry_id
            WHERE jel.organization_id = $1
            GROUP BY jel.account_id
         ) t ON t.account_id = a.id
        ${where}
        ORDER BY a.code ASC`,
      params,
    );
    return rows;
  }

  async findAccount(ctx, id) {
    const { rows } = await query(
      ctx,
      `SELECT * FROM accounts WHERE organization_id = $1 AND id = $2`,
      [ctx.organizationId, id],
    );
    return rows[0] ?? null;
  }

  async listJournals(ctx, { from, to, sourceType, accountId, status, search, page, pageSize }) {
    const params = [ctx.organizationId];
    let where = `WHERE je.organization_id = $1`;
    if (from) {
      params.push(from);
      where += ` AND je.entry_date >= $${params.length}::date`;
    }
    if (to) {
      params.push(to);
      where += ` AND je.entry_date <= $${params.length}::date`;
    }
    if (sourceType) {
      params.push(sourceType);
      where += ` AND je.source_type = $${params.length}`;
    }
    if (status) {
      params.push(status);
      where += ` AND je.status = $${params.length}`;
    }
    if (accountId) {
      params.push(accountId);
      where += ` AND EXISTS (SELECT 1 FROM journal_entry_lines l WHERE l.entry_id = je.id AND l.account_id = $${params.length})`;
    }
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      where += ` AND (lower(je.entry_no) LIKE $${params.length} OR lower(je.memo) LIKE $${params.length})`;
    }
    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);

    const { rows } = await query(
      ctx,
      `SELECT je.id, je.entry_no, je.entry_date, je.memo, je.source_type, je.source_id,
              je.status, je.reversal_of, je.branch_id, b.code AS branch_code,
              je.posted_by, u.full_name AS posted_by_name, je.created_at,
              COALESCE(s.total_debit, 0)::numeric(15,2) AS total_amount,
              COALESCE(s.line_count, 0)::int AS line_count,
              COUNT(*) OVER() AS _total
         FROM journal_entries je
         LEFT JOIN branches b ON b.id = je.branch_id
         LEFT JOIN users u ON u.id = je.posted_by
         LEFT JOIN (
           SELECT entry_id, SUM(debit) AS total_debit, COUNT(*) AS line_count
             FROM journal_entry_lines
            WHERE organization_id = $1
            GROUP BY entry_id
         ) s ON s.entry_id = je.id
        ${where}
        ORDER BY je.entry_date DESC, je.created_at DESC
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

  async findJournal(ctx, id) {
    const { rows } = await query(
      ctx,
      `SELECT je.*, u.full_name AS posted_by_name, b.code AS branch_code
         FROM journal_entries je
         LEFT JOIN users u ON u.id = je.posted_by
         LEFT JOIN branches b ON b.id = je.branch_id
        WHERE je.organization_id = $1 AND je.id = $2`,
      [ctx.organizationId, id],
    );
    return rows[0] ?? null;
  }

  async journalLines(ctx, entryId) {
    const { rows } = await query(
      ctx,
      `SELECT l.id, l.account_id, a.code AS account_code, a.name AS account_name,
              a.type AS account_type, l.debit, l.credit, l.branch_id,
              l.customer_id, c.name AS customer_name,
              l.supplier_id, s.name AS supplier_name, l.memo
         FROM journal_entry_lines l
         JOIN accounts a ON a.id = l.account_id
         LEFT JOIN customers c ON c.id = l.customer_id
         LEFT JOIN suppliers s ON s.id = l.supplier_id
        WHERE l.entry_id = $1
        ORDER BY l.debit DESC, a.code ASC`,
      [entryId],
    );
    return rows;
  }

  async listPeriods(ctx) {
    const { rows } = await query(
      ctx,
      `SELECT p.*, u.full_name AS closed_by_name
         FROM financial_periods p
         LEFT JOIN users u ON u.id = p.closed_by
        WHERE p.organization_id = $1
        ORDER BY p.starts_on DESC`,
      [ctx.organizationId],
    );
    return rows;
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------
class AccountingService {
  constructor({ repository = new AccountingRepository() } = {}) {
    this.repo = repository;
  }

  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  async listAccounts({ auth, type, activeOnly, search }) {
    const ctx = this.#ctx(auth);
    let rows = await this.repo.listAccounts(ctx, { type, activeOnly, search });
    if (rows.length === 0 && !type && !search) {
      await tx(ctx, (client) => ensureFinancialDefaults(client, ctx.organizationId));
      rows = await this.repo.listAccounts(ctx, { type, activeOnly, search });
    }
    return rows;
  }

  async createAccount({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    let account;
    try {
      const { rows } = await query(
        ctx,
        `INSERT INTO accounts
           (organization_id, code, name, type, subtype, parent_id, opening_balance, is_system)
         VALUES ($1,$2,$3,$4,$5,$6,$7,false)
         RETURNING *`,
        [
          ctx.organizationId, input.code, input.name, input.type,
          input.subtype ?? null, input.parentId ?? null, input.openingBalance,
        ],
      );
      account = rows[0];
    } catch (err) {
      if (err && err.code === '23505') throw conflict(`Account code ${input.code} already exists`);
      throw err;
    }
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'accounting.account_created', entityType: 'account', entityId: account.id,
      requestId, ip, after: { code: account.code, name: account.name, type: account.type },
    });
    return account;
  }

  async updateAccount({ auth, accountId, patch, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const before = await this.repo.findAccount(ctx, accountId);
    if (!before) throw notFound('Account not found');
    if (before.is_system && patch.isActive === false) {
      throw conflict('System accounts cannot be deactivated');
    }
    const sets = [];
    const params = [ctx.organizationId, accountId];
    if ('name' in patch) { params.push(patch.name); sets.push(`name = $${params.length}`); }
    if ('subtype' in patch) { params.push(patch.subtype); sets.push(`subtype = $${params.length}`); }
    if ('isActive' in patch) { params.push(patch.isActive); sets.push(`is_active = $${params.length}`); }
    const { rows } = await query(
      ctx,
      `UPDATE accounts SET ${sets.join(', ')}, updated_at = now()
        WHERE organization_id = $1 AND id = $2
       RETURNING *`,
      params,
    );
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'accounting.account_updated', entityType: 'account', entityId: accountId,
      requestId, ip, before: { name: before.name }, after: { name: rows[0].name },
    });
    return rows[0];
  }

  async listJournals({ auth, ...filters }) {
    return this.repo.listJournals(this.#ctx(auth), filters);
  }

  async getJournal({ auth, entryId }) {
    const ctx = this.#ctx(auth);
    const entry = await this.repo.findJournal(ctx, entryId);
    if (!entry) throw notFound('Journal entry not found');
    const lines = await this.repo.journalLines(ctx, entryId);
    return { ...entry, lines };
  }

  async createManualJournal({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const posted = await tx(ctx, async (client) => {
      // Verify all referenced accounts belong to this org and are active.
      const acctIds = [...new Set(input.lines.map((l) => l.accountId))];
      const { rows: accts } = await client.query(
        `SELECT id FROM accounts WHERE organization_id = $1 AND id = ANY($2::uuid[]) AND is_active`,
        [ctx.organizationId, acctIds],
      );
      if (accts.length !== acctIds.length) {
        throw notFound('One or more referenced accounts do not exist or are inactive');
      }
      return postJournalEntryTx(client, {
        organizationId: ctx.organizationId,
        branchId: input.branchId ?? null,
        entryDate: input.entryDate ?? colomboToday(),
        memo: input.memo,
        sourceType: 'manual',
        postedBy: ctx.userId,
        lines: input.lines,
      });
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'accounting.journal_posted', entityType: 'journal_entry',
      entityId: posted.entry.id, requestId, ip,
      after: { entryNo: posted.entry.entry_no, total: posted.totalDebit, memo: input.memo },
    });
    return this.getJournal({ auth, entryId: posted.entry.id });
  }

  async reverseJournal({ auth, entryId, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const reversal = await tx(ctx, (client) =>
      reverseJournalEntryTx(client, {
        organizationId: ctx.organizationId,
        entryId,
        reason: input.reason,
        entryDate: input.entryDate ?? colomboToday(),
        sourceType: 'reversal',
        postedBy: ctx.userId,
      }),
    );
    if (!reversal) throw notFound('Journal entry not found');

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'accounting.journal_reversed', entityType: 'journal_entry',
      entityId: entryId, requestId, ip,
      after: { reversalEntryNo: reversal.entry.entry_no, reason: input.reason },
    });
    return this.getJournal({ auth, entryId: reversal.entry.id });
  }

  async listPeriods({ auth }) {
    const ctx = this.#ctx(auth);
    let rows = await this.repo.listPeriods(ctx);
    if (rows.length === 0) {
      await tx(ctx, (client) => ensureFinancialDefaults(client, ctx.organizationId));
      rows = await this.repo.listPeriods(ctx);
    }
    return rows;
  }

  async createPeriod({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    let period;
    try {
      const { rows } = await query(
        ctx,
        `INSERT INTO financial_periods (organization_id, name, starts_on, ends_on, status, notes)
         VALUES ($1,$2,$3,$4,'open',$5)
         RETURNING *`,
        [ctx.organizationId, input.name, input.startsOn, input.endsOn, input.notes ?? null],
      );
      period = rows[0];
    } catch (err) {
      if (err && err.code === '23505') throw conflict(`Financial period "${input.name}" already exists`);
      throw err;
    }
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'accounting.period_created', entityType: 'financial_period',
      entityId: period.id, requestId, ip,
      after: { name: period.name, startsOn: period.starts_on, endsOn: period.ends_on },
    });
    return period;
  }

  async closePeriod({ auth, periodId, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const closed = await tx(ctx, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM financial_periods
          WHERE organization_id = $1 AND id = $2
          FOR UPDATE`,
        [ctx.organizationId, periodId],
      );
      const period = rows[0];
      if (!period) throw notFound('Financial period not found');
      if (period.status === 'closed') throw conflict('Financial period is already closed');
      const updated = await client.query(
        `UPDATE financial_periods
            SET status = 'closed', closed_by = $2, closed_at = now(),
                notes = COALESCE($3, notes), updated_at = now()
          WHERE id = $1
         RETURNING *`,
        [periodId, ctx.userId, input.notes ?? null],
      );
      return updated.rows[0];
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'accounting.period_closed', entityType: 'financial_period',
      entityId: periodId, requestId, ip,
      after: { name: closed.name, startsOn: closed.starts_on, endsOn: closed.ends_on },
    });
    return closed;
  }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
export function buildAccountingRouter() {
  const service = new AccountingService();
  const router = Router();
  router.use(authenticate);

  // Chart of accounts
  router.get(
    '/accounts',
    requirePermission('accounting.read'),
    validate('query', accountQuerySchema),
    async (req, res, next) => {
      try {
        const rows = await service.listAccounts({
          auth: req.auth,
          type: req.query.type,
          activeOnly: req.query.activeOnly,
          search: req.query.search,
        });
        res.json({ data: rows });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/accounts',
    requirePermission('accounting.post'),
    validate('body', createAccountSchema),
    async (req, res, next) => {
      try {
        const account = await service.createAccount({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: account });
      } catch (err) { next(err); }
    },
  );
  router.patch(
    '/accounts/:id',
    requirePermission('accounting.post'),
    validate('params', idParamSchema),
    validate('body', updateAccountSchema),
    async (req, res, next) => {
      try {
        const account = await service.updateAccount({
          auth: req.auth, accountId: req.params.id, patch: req.body,
          requestId: req.requestId, ip: req.ip,
        });
        res.json({ data: account });
      } catch (err) { next(err); }
    },
  );

  // Journals
  router.get(
    '/journals',
    requirePermission('accounting.read'),
    validate('query', journalQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.listJournals({
          auth: req.auth,
          from: req.query.from,
          to: req.query.to,
          sourceType: req.query.sourceType,
          accountId: req.query.accountId,
          status: req.query.status,
          search: req.query.search,
          page: req.query.page,
          pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );
  router.get(
    '/journals/:id',
    requirePermission('accounting.read'),
    validate('params', idParamSchema),
    async (req, res, next) => {
      try {
        res.json({ data: await service.getJournal({ auth: req.auth, entryId: req.params.id }) });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/journals',
    requirePermission('accounting.post'),
    validate('body', createJournalEntrySchema),
    async (req, res, next) => {
      try {
        const entry = await service.createManualJournal({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: entry });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/journals/:id/reverse',
    requirePermission('accounting.post'),
    validate('params', idParamSchema),
    validate('body', reverseJournalSchema),
    async (req, res, next) => {
      try {
        const entry = await service.reverseJournal({
          auth: req.auth, entryId: req.params.id, input: req.body,
          requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: entry });
      } catch (err) { next(err); }
    },
  );

  // Financial periods
  router.get(
    '/periods',
    requirePermission('accounting.read'),
    async (req, res, next) => {
      try {
        res.json({ data: await service.listPeriods({ auth: req.auth }) });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/periods',
    requirePermission('accounting.period.close'),
    validate('body', createFinancialPeriodSchema),
    async (req, res, next) => {
      try {
        const period = await service.createPeriod({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: period });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/periods/:id/close',
    requirePermission('accounting.period.close'),
    validate('params', idParamSchema),
    validate('body', closeFinancialPeriodSchema),
    async (req, res, next) => {
      try {
        const period = await service.closePeriod({
          auth: req.auth, periodId: req.params.id, input: req.body,
          requestId: req.requestId, ip: req.ip,
        });
        res.json({ data: period });
      } catch (err) { next(err); }
    },
  );

  return router;
}

export { AccountingRepository, AccountingService };
