/**
 * Banking module — Phase 3.5:
 * Bank accounts with live computed balances, transaction ledger, statement
 * reconciliation, and Cash ↔ Bank / Bank ↔ Bank transfers with automatic
 * double-entry journal postings.
 */
import { Router } from 'express';
import {
  bankTransactionQuerySchema,
  createBankAccountSchema,
  createCashTransferSchema,
  idParamSchema,
  reconcileTransactionSchema,
  updateBankAccountSchema,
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
} from '../accounting/journal-poster.js';

class BankingService {
  #ctx(auth) {
    return { organizationId: auth.organizationId, userId: auth.userId };
  }

  async listAccounts({ auth }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `SELECT ba.id, ba.bank_name, ba.branch_name, ba.account_no, ba.account_name,
              ba.currency, ba.opening_balance, ba.account_id, ba.is_default, ba.is_active,
              (ba.opening_balance
                + COALESCE(t.total_in, 0)
                - COALESCE(t.total_out, 0))::numeric(15,2) AS current_balance,
              COALESCE(t.unreconciled_count, 0)::int AS unreconciled_count,
              COALESCE(chq.pending_in, 0)::numeric(15,2) AS pending_cheques_in,
              COALESCE(chq.pending_out, 0)::numeric(15,2) AS pending_cheques_out
         FROM bank_accounts ba
         LEFT JOIN (
           SELECT bank_account_id,
                  SUM(CASE WHEN direction = 'in' THEN amount ELSE 0 END) AS total_in,
                  SUM(CASE WHEN direction = 'out' THEN amount ELSE 0 END) AS total_out,
                  COUNT(*) FILTER (WHERE NOT reconciled) AS unreconciled_count
             FROM bank_transactions
            WHERE organization_id = $1
            GROUP BY bank_account_id
         ) t ON t.bank_account_id = ba.id
         LEFT JOIN (
           SELECT bank_account_id,
                  SUM(CASE WHEN direction = 'received' AND status IN ('received','deposited') THEN amount ELSE 0 END) AS pending_in,
                  SUM(CASE WHEN direction = 'issued' AND status = 'issued' THEN amount ELSE 0 END) AS pending_out
             FROM cheques
            WHERE organization_id = $1 AND bank_account_id IS NOT NULL
            GROUP BY bank_account_id
         ) chq ON chq.bank_account_id = ba.id
        WHERE ba.organization_id = $1
        ORDER BY ba.is_default DESC, ba.bank_name ASC`,
      [ctx.organizationId],
    );
    return rows;
  }

  async createAccount({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const account = await tx(ctx, async (client) => {
      const defaults = await ensureFinancialDefaults(client, ctx.organizationId);

      // Allocate a dedicated GL bank sub-account (1101, 1102, ...) unless it's
      // the first bank account (which links directly to 1100 Main Bank Account).
      const countRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM bank_accounts WHERE organization_id = $1`,
        [ctx.organizationId],
      );
      let glAccountId;
      const existingCount = countRes.rows[0].cnt;
      if (existingCount === 0 && defaults.has('bank_default')) {
        glAccountId = defaults.get('bank_default');
      } else {
        const nextCodeNum = 1101 + existingCount;
        const glCode = String(nextCodeNum);
        const glRes = await client.query(
          `INSERT INTO accounts
             (organization_id, code, name, type, subtype, opening_balance, is_system)
           VALUES ($1,$2,$3,'asset','bank',0,false)
           ON CONFLICT (organization_id, code) DO UPDATE SET name = EXCLUDED.name
           RETURNING id`,
          [ctx.organizationId, glCode, `${input.bankName} — ${input.accountNo.slice(-4)}`],
        );
        glAccountId = glRes.rows[0].id;
      }

      if (input.isDefault) {
        await client.query(
          `UPDATE bank_accounts SET is_default = false WHERE organization_id = $1`,
          [ctx.organizationId],
        );
      }

      let createdBank;
      try {
        const { rows } = await client.query(
          `INSERT INTO bank_accounts
             (organization_id, account_id, bank_name, branch_name, account_no,
              account_name, currency, opening_balance, is_default)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           RETURNING *`,
          [
            ctx.organizationId, glAccountId, input.bankName, input.branchName ?? null,
            input.accountNo, input.accountName, input.currency, input.openingBalance,
            input.isDefault || existingCount === 0,
          ],
        );
        createdBank = rows[0];
      } catch (err) {
        if (err && err.code === '23505') {
          throw conflict(`Bank account ${input.bankName} / ${input.accountNo} already exists`);
        }
        throw err;
      }

      // Post balanced opening balance journal (DR Bank / CR Owner's Capital) so
      // GL Trial Balance and Balance Sheet always remain strictly balanced.
      if (Number(input.openingBalance) > 0) {
        await postJournalEntryTx(client, {
          organizationId: ctx.organizationId,
          entryDate: colomboToday(),
          memo: `Opening balance — ${input.bankName} (${input.accountNo})`,
          sourceType: 'manual',
          sourceId: createdBank.id,
          postedBy: ctx.userId,
          lines: [
            { accountId: glAccountId, debit: input.openingBalance, credit: '0.00' },
            { systemKey: 'owner_equity', debit: '0.00', credit: input.openingBalance },
          ],
        });
      }
      return createdBank;
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'banking.account_created', entityType: 'bank_account', entityId: account.id,
      requestId, ip, after: { bankName: account.bank_name, accountNo: account.account_no },
    });
    return account;
  }

  async updateAccount({ auth, bankAccountId, patch, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const updated = await tx(ctx, async (client) => {
      const { rows: existing } = await client.query(
        `SELECT * FROM bank_accounts WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, bankAccountId],
      );
      if (!existing[0]) throw notFound('Bank account not found');
      if (patch.isDefault) {
        await client.query(
          `UPDATE bank_accounts SET is_default = false WHERE organization_id = $1`,
          [ctx.organizationId],
        );
      }
      const sets = [];
      const params = [ctx.organizationId, bankAccountId];
      if ('bankName' in patch) { params.push(patch.bankName); sets.push(`bank_name = $${params.length}`); }
      if ('branchName' in patch) { params.push(patch.branchName); sets.push(`branch_name = $${params.length}`); }
      if ('accountName' in patch) { params.push(patch.accountName); sets.push(`account_name = $${params.length}`); }
      if ('isDefault' in patch) { params.push(patch.isDefault); sets.push(`is_default = $${params.length}`); }
      if ('isActive' in patch) { params.push(patch.isActive); sets.push(`is_active = $${params.length}`); }
      const { rows } = await client.query(
        `UPDATE bank_accounts SET ${sets.join(', ')}, updated_at = now()
          WHERE organization_id = $1 AND id = $2
         RETURNING *`,
        params,
      );
      return rows[0];
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'banking.account_updated', entityType: 'bank_account', entityId: bankAccountId,
      requestId, ip, after: patch,
    });
    return updated;
  }

  async listTransactions({ auth, bankAccountId, from, to, reconciled, page, pageSize }) {
    const ctx = this.#ctx(auth);
    const params = [ctx.organizationId, bankAccountId];
    let where = `WHERE bt.organization_id = $1 AND bt.bank_account_id = $2`;
    if (from) {
      params.push(from);
      where += ` AND bt.occurred_on >= $${params.length}::date`;
    }
    if (to) {
      params.push(to);
      where += ` AND bt.occurred_on <= $${params.length}::date`;
    }
    if (reconciled === 'true') where += ` AND bt.reconciled = true`;
    else if (reconciled === 'false') where += ` AND bt.reconciled = false`;

    const offset = (page - 1) * pageSize;
    params.push(pageSize);
    params.push(offset);

    const { rows } = await query(
      ctx,
      `SELECT bt.*, u.full_name AS recorded_by_name, ru.full_name AS reconciled_by_name,
              COUNT(*) OVER() AS _total
         FROM bank_transactions bt
         LEFT JOIN users u ON u.id = bt.recorded_by
         LEFT JOIN users ru ON ru.id = bt.reconciled_by
        ${where}
        ORDER BY bt.occurred_on DESC, bt.created_at DESC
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

  async reconcileTransaction({ auth, transactionId, reconciled, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const { rows } = await query(
      ctx,
      `UPDATE bank_transactions
          SET reconciled = $3::boolean,
              reconciled_at = CASE WHEN $3::boolean THEN now() ELSE NULL END,
              reconciled_by = CASE WHEN $3::boolean THEN $4::uuid ELSE NULL END
        WHERE organization_id = $1 AND id = $2
       RETURNING *`,
      [ctx.organizationId, transactionId, reconciled, ctx.userId],
    );
    if (!rows[0]) throw notFound('Bank transaction not found');
    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: reconciled ? 'banking.transaction_reconciled' : 'banking.transaction_unreconciled',
      entityType: 'bank_transaction', entityId: transactionId,
      requestId, ip, after: { reconciled },
    });
    return rows[0];
  }

  /** Cash ↔ Bank or Bank ↔ Bank transfer with atomic ledger + journal posting. */
  async createTransfer({ auth, input, requestId, ip }) {
    const ctx = this.#ctx(auth);
    const dateStr = input.transferDate ?? colomboToday();

    const result = await tx(ctx, async (client) => {
      const fetchBank = async (id) => {
        const { rows } = await client.query(
          `SELECT * FROM bank_accounts WHERE organization_id = $1 AND id = $2 AND is_active`,
          [ctx.organizationId, id],
        );
        if (!rows[0]) throw notFound('Bank account not found');
        return rows[0];
      };

      const fromBank = input.fromBankAccountId ? await fetchBank(input.fromBankAccountId) : null;
      const toBank = input.toBankAccountId ? await fetchBank(input.toBankAccountId) : null;

      let memo;
      let debitLeg;
      let creditLeg;
      const txs = [];

      if (input.kind === 'cash_to_bank') {
        memo = input.description ?? `Cash deposit to ${toBank.bank_name} (${toBank.account_no})`;
        debitLeg = toBank.account_id
          ? { accountId: toBank.account_id, debit: input.amount, credit: '0.00' }
          : { systemKey: 'bank_default', debit: input.amount, credit: '0.00' };
        creditLeg = { systemKey: 'cash_on_hand', debit: '0.00', credit: input.amount };
      } else if (input.kind === 'bank_to_cash') {
        memo = input.description ?? `Cash withdrawal from ${fromBank.bank_name} (${fromBank.account_no})`;
        debitLeg = { systemKey: 'cash_on_hand', debit: input.amount, credit: '0.00' };
        creditLeg = fromBank.account_id
          ? { accountId: fromBank.account_id, debit: '0.00', credit: input.amount }
          : { systemKey: 'bank_default', debit: '0.00', credit: input.amount };
      } else {
        memo = input.description ?? `Bank transfer ${fromBank.bank_name} → ${toBank.bank_name}`;
        debitLeg = toBank.account_id
          ? { accountId: toBank.account_id, debit: input.amount, credit: '0.00' }
          : { systemKey: 'bank_default', debit: input.amount, credit: '0.00' };
        creditLeg = fromBank.account_id
          ? { accountId: fromBank.account_id, debit: '0.00', credit: input.amount }
          : { systemKey: 'bank_default', debit: '0.00', credit: input.amount };
      }

      const journal = await postJournalEntryTx(client, {
        organizationId: ctx.organizationId,
        branchId: input.branchId ?? null,
        entryDate: dateStr,
        memo,
        sourceType: 'bank_transfer',
        postedBy: ctx.userId,
        lines: [debitLeg, creditLeg],
      });

      if (fromBank) {
        txs.push(
          await insertBankTransactionTx(client, {
            organizationId: ctx.organizationId,
            bankAccountId: fromBank.id,
            branchId: input.branchId ?? null,
            occurredOn: dateStr,
            direction: 'out',
            amount: input.amount,
            description: memo,
            reference: input.reference ?? journal.entry.entry_no,
            sourceType: 'cash_transfer',
            sourceId: journal.entry.id,
            recordedBy: ctx.userId,
          }),
        );
      }
      if (toBank) {
        txs.push(
          await insertBankTransactionTx(client, {
            organizationId: ctx.organizationId,
            bankAccountId: toBank.id,
            branchId: input.branchId ?? null,
            occurredOn: dateStr,
            direction: 'in',
            amount: input.amount,
            description: memo,
            reference: input.reference ?? journal.entry.entry_no,
            sourceType: 'cash_transfer',
            sourceId: journal.entry.id,
            recordedBy: ctx.userId,
          }),
        );
      }

      return { journalEntry: journal.entry, transactions: txs };
    });

    await recordAudit({
      organizationId: ctx.organizationId, userId: ctx.userId,
      action: 'banking.transfer_recorded', entityType: 'journal_entry',
      entityId: result.journalEntry.id, requestId, ip,
      after: { kind: input.kind, amount: input.amount, entryNo: result.journalEntry.entry_no },
    });
    return result;
  }
}

export function buildBankingRouter() {
  const service = new BankingService();
  const router = Router();
  router.use(authenticate);

  router.get(
    '/accounts',
    requirePermission('payments.read'),
    async (req, res, next) => {
      try {
        res.json({ data: await service.listAccounts({ auth: req.auth }) });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/accounts',
    requirePermission('accounting.post'),
    validate('body', createBankAccountSchema),
    async (req, res, next) => {
      try {
        const acct = await service.createAccount({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: acct });
      } catch (err) { next(err); }
    },
  );
  router.patch(
    '/accounts/:id',
    requirePermission('accounting.post'),
    validate('params', idParamSchema),
    validate('body', updateBankAccountSchema),
    async (req, res, next) => {
      try {
        const acct = await service.updateAccount({
          auth: req.auth, bankAccountId: req.params.id, patch: req.body,
          requestId: req.requestId, ip: req.ip,
        });
        res.json({ data: acct });
      } catch (err) { next(err); }
    },
  );

  router.get(
    '/accounts/:id/transactions',
    requirePermission('accounting.read'),
    validate('params', idParamSchema),
    validate('query', bankTransactionQuerySchema),
    async (req, res, next) => {
      try {
        const { rows, pagination } = await service.listTransactions({
          auth: req.auth,
          bankAccountId: req.params.id,
          from: req.query.from,
          to: req.query.to,
          reconciled: req.query.reconciled,
          page: req.query.page,
          pageSize: req.query.pageSize,
        });
        res.json({ data: rows, meta: { pagination } });
      } catch (err) { next(err); }
    },
  );
  router.post(
    '/transactions/:id/reconcile',
    requirePermission('accounting.post'),
    validate('params', idParamSchema),
    validate('body', reconcileTransactionSchema),
    async (req, res, next) => {
      try {
        const row = await service.reconcileTransaction({
          auth: req.auth, transactionId: req.params.id, reconciled: req.body.reconciled,
          requestId: req.requestId, ip: req.ip,
        });
        res.json({ data: row });
      } catch (err) { next(err); }
    },
  );

  router.post(
    '/transfers',
    requirePermission('accounting.post'),
    validate('body', createCashTransferSchema),
    async (req, res, next) => {
      try {
        const out = await service.createTransfer({
          auth: req.auth, input: req.body, requestId: req.requestId, ip: req.ip,
        });
        res.status(201).json({ data: out });
      } catch (err) { next(err); }
    },
  );

  return router;
}

export { BankingService };
