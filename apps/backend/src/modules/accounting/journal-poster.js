/**
 * Double-entry journal posting engine — shared transactional helper used by
 * Sales, Purchasing, Cheques, Expenses, Banking and Manual Journals.
 *
 * Invariants enforced on every posting:
 *  1. Entry date must not fall inside a closed financial period (422 PERIOD_CLOSED).
 *  2. Total debits MUST equal total credits (exact bigint money math) and > 0.
 *  3. Each line carries either a positive debit OR a positive credit, never both.
 *  4. Database deferred constraint trigger independently verifies balance at COMMIT.
 */
import { addMoney, compareMoney, isZero } from '@hinton/shared-utils';
import { ApiError } from '../../utils/errors.js';
import { ensureFinancialDefaults } from './coa-defaults.js';

const domainError = (status, code, message, details) =>
  new ApiError(status, code, message, details);

/** Current calendar date in Asia/Colombo (YYYY-MM-DD). */
export function colomboToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date());
}

/** Round a 4dp cost string (e.g. "1310.4567") half-up to 2dp money ("1310.46"). */
export function roundCostToMoney2(val4) {
  const str = String(val4 ?? '0');
  const negative = str.startsWith('-');
  const abs = negative ? str.slice(1) : str;
  const [w = '0', f = ''] = abs.split('.');
  const scaled4 = BigInt(w) * 10000n + BigInt(f.padEnd(4, '0').slice(0, 4));
  const minor = (scaled4 + 50n) / 100n;
  const out = `${minor / 100n}.${(minor % 100n).toString().padStart(2, '0')}`;
  return negative && minor > 0n ? `-${out}` : out;
}

/** Mint an org-wide gap-free document number using document_sequences. */
export async function nextOrgDocumentNo(client, organizationId, kind, prefix, pad = 6) {
  const { rows } = await client.query(
    `SELECT branch_id, next_val
       FROM document_sequences
      WHERE organization_id = $1 AND kind = $2
      ORDER BY branch_id
      LIMIT 1
      FOR UPDATE`,
    [organizationId, kind],
  );
  let nextVal;
  if (rows[0]) {
    nextVal = Number(rows[0].next_val);
    await client.query(
      `UPDATE document_sequences SET next_val = next_val + 1
        WHERE organization_id = $1 AND branch_id = $2 AND kind = $3`,
      [organizationId, rows[0].branch_id, kind],
    );
  } else {
    const firstBranch = await client.query(
      `SELECT id FROM branches WHERE organization_id = $1 ORDER BY code LIMIT 1`,
      [organizationId],
    );
    const branchId = firstBranch.rows[0]?.id;
    if (!branchId) throw domainError(422, 'NO_BRANCH', 'Organization has no branch for numbering');
    nextVal = 1;
    await client.query(
      `INSERT INTO document_sequences (organization_id, branch_id, kind, next_val)
       VALUES ($1, $2, $3, 2)
       ON CONFLICT (organization_id, branch_id, kind)
         DO UPDATE SET next_val = document_sequences.next_val + 1`,
      [organizationId, branchId, kind],
    );
  }
  return `${prefix}${String(nextVal).padStart(pad, '0')}`;
}

/**
 * Resolves a bank account (explicit id, or the org's default active bank account)
 * along with its linked GL account_id.
 */
export async function resolveBankAccountTx(client, organizationId, bankAccountId = null) {
  if (bankAccountId) {
    const { rows } = await client.query(
      `SELECT id, account_id, bank_name, account_no, account_name
         FROM bank_accounts
        WHERE organization_id = $1 AND id = $2 AND is_active`,
      [organizationId, bankAccountId],
    );
    return rows[0] ?? null;
  }
  const { rows } = await client.query(
    `SELECT id, account_id, bank_name, account_no, account_name
       FROM bank_accounts
      WHERE organization_id = $1 AND is_active
      ORDER BY is_default DESC, created_at ASC
      LIMIT 1`,
    [organizationId],
  );
  return rows[0] ?? null;
}

/** Records a bank ledger row inside an existing transaction. */
export async function insertBankTransactionTx(client, {
  organizationId,
  bankAccountId,
  branchId = null,
  occurredOn = colomboToday(),
  direction,
  amount,
  description,
  reference = null,
  sourceType,
  sourceId = null,
  recordedBy = null,
}) {
  if (!bankAccountId || compareMoney(amount, '0.00') <= 0) return null;
  const { rows } = await client.query(
    `INSERT INTO bank_transactions
       (organization_id, bank_account_id, branch_id, occurred_on, direction, amount,
        description, reference, source_type, source_id, recorded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     RETURNING *`,
    [
      organizationId, bankAccountId, branchId, occurredOn, direction, amount,
      description, reference, sourceType, sourceId, recordedBy,
    ],
  );
  return rows[0];
}

/**
 * Posts a balanced double-entry journal entry inside an existing transaction.
 *
 * Each line may specify either `accountId` OR `systemKey` (resolved via the
 * org's Chart of Accounts, auto-provisioning defaults if absent).
 * Zero-amount lines are silently ignored; if no non-zero lines remain, returns null.
 */
export async function postJournalEntryTx(client, {
  organizationId,
  branchId = null,
  entryDate = colomboToday(),
  memo,
  sourceType,
  sourceId = null,
  postedBy = null,
  reversalOf = null,
  lines,
}) {
  // Filter zero lines and normalize money strings.
  const activeLines = [];
  for (const l of lines) {
    const debit = l.debit ? addMoney(String(l.debit), '0.00') : '0.00';
    const credit = l.credit ? addMoney(String(l.credit), '0.00') : '0.00';
    if (isZero(debit) && isZero(credit)) continue;
    if (compareMoney(debit, '0.00') < 0 || compareMoney(credit, '0.00') < 0) {
      throw domainError(422, 'INVALID_JOURNAL_LINE', 'Journal amounts cannot be negative');
    }
    if (!isZero(debit) && !isZero(credit)) {
      throw domainError(422, 'INVALID_JOURNAL_LINE', 'A journal line cannot have both debit and credit');
    }
    activeLines.push({ ...l, debit, credit });
  }
  if (activeLines.length === 0) return null;

  // Verify double-entry balance before touching the DB.
  let totalDebit = '0.00';
  let totalCredit = '0.00';
  for (const l of activeLines) {
    totalDebit = addMoney(totalDebit, l.debit);
    totalCredit = addMoney(totalCredit, l.credit);
  }
  if (totalDebit !== totalCredit || isZero(totalDebit)) {
    throw domainError(
      422,
      'UNBALANCED_JOURNAL',
      `Journal entry does not balance: debits (${totalDebit}) ≠ credits (${totalCredit})`,
      [{ totalDebit, totalCredit }],
    );
  }

  // Enforce financial period lock.
  const closed = await client.query(
    `SELECT name FROM financial_periods
      WHERE organization_id = $1 AND status = 'closed'
        AND starts_on <= $2::date AND ends_on >= $2::date
      LIMIT 1`,
    [organizationId, entryDate],
  );
  if (closed.rows[0]) {
    throw domainError(
      422,
      'PERIOD_CLOSED',
      `Cannot post to ${entryDate}: financial period "${closed.rows[0].name}" is closed`,
    );
  }

  // Resolve system_key references if any line uses systemKey.
  const needsSystemMap = activeLines.some((l) => !l.accountId && l.systemKey);
  const systemMap = needsSystemMap
    ? await ensureFinancialDefaults(client, organizationId)
    : null;

  const resolvedLines = activeLines.map((l) => {
    const accountId = l.accountId ?? systemMap?.get(l.systemKey);
    if (!accountId) {
      throw domainError(
        422,
        'ACCOUNT_NOT_FOUND',
        `Accounting account not found for key "${l.systemKey ?? l.accountId}"`,
      );
    }
    return { ...l, accountId };
  });

  const entryNo = await nextOrgDocumentNo(client, organizationId, 'journal', 'JE-');
  const { rows: entryRows } = await client.query(
    `INSERT INTO journal_entries
       (organization_id, branch_id, entry_no, entry_date, memo, source_type,
        source_id, status, reversal_of, posted_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'posted',$8,$9)
     RETURNING *`,
    [
      organizationId, branchId, entryNo, entryDate, memo, sourceType,
      sourceId, reversalOf, postedBy,
    ],
  );
  const entry = entryRows[0];

  for (const l of resolvedLines) {
    await client.query(
      `INSERT INTO journal_entry_lines
         (organization_id, entry_id, account_id, debit, credit, branch_id,
          customer_id, supplier_id, memo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        organizationId, entry.id, l.accountId, l.debit, l.credit,
        l.branchId ?? branchId, l.customerId ?? null, l.supplierId ?? null,
        l.memo ?? null,
      ],
    );
  }

  return { entry, totalDebit, totalCredit, lineCount: resolvedLines.length };
}

/**
 * Reverses an existing posted journal entry by swapping debits and credits
 * and marking the original entry `reversed`. Used by voids and manual reversals.
 */
export async function reverseJournalEntryTx(client, {
  organizationId,
  entryId,
  reason,
  entryDate = colomboToday(),
  sourceType = 'reversal',
  sourceId = null,
  postedBy = null,
}) {
  const { rows } = await client.query(
    `SELECT * FROM journal_entries
      WHERE organization_id = $1 AND id = $2
      FOR UPDATE`,
    [organizationId, entryId],
  );
  const original = rows[0];
  if (!original) return null;
  if (original.status === 'reversed') {
    throw domainError(409, 'ALREADY_REVERSED', `Journal entry ${original.entry_no} is already reversed`);
  }

  const linesRes = await client.query(
    `SELECT account_id, debit, credit, branch_id, customer_id, supplier_id, memo
       FROM journal_entry_lines
      WHERE entry_id = $1`,
    [original.id],
  );
  const inverted = linesRes.rows.map((l) => ({
    accountId: l.account_id,
    debit: l.credit,
    credit: l.debit,
    branchId: l.branch_id,
    customerId: l.customer_id,
    supplierId: l.supplier_id,
    memo: l.memo ? `Reversal: ${l.memo}` : `Reversal of ${original.entry_no}`,
  }));

  const reversal = await postJournalEntryTx(client, {
    organizationId,
    branchId: original.branch_id,
    entryDate,
    memo: `Reversal of ${original.entry_no}: ${reason}`,
    sourceType,
    sourceId: sourceId ?? original.source_id,
    postedBy,
    reversalOf: original.id,
    lines: inverted,
  });

  await client.query(
    `UPDATE journal_entries SET status = 'reversed' WHERE id = $1`,
    [original.id],
  );

  return reversal;
}

/**
 * Reverses the posted journal entry associated with a specific domain source
 * (e.g. a voided sales invoice). No-op if the source predates Phase 3.
 */
export async function reverseJournalBySourceTx(client, {
  organizationId,
  sourceType,
  sourceId,
  reversalSourceType,
  reason,
  entryDate = colomboToday(),
  postedBy = null,
}) {
  const { rows } = await client.query(
    `SELECT id FROM journal_entries
      WHERE organization_id = $1 AND source_type = $2 AND source_id = $3 AND status = 'posted'
      ORDER BY created_at DESC
      LIMIT 1`,
    [organizationId, sourceType, sourceId],
  );
  if (!rows[0]) return null;
  return reverseJournalEntryTx(client, {
    organizationId,
    entryId: rows[0].id,
    reason,
    entryDate,
    sourceType: reversalSourceType,
    sourceId,
    postedBy,
  });
}
