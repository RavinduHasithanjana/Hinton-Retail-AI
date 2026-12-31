import { describe, expect, it } from 'vitest';
import {
  postJournalEntryTx,
  roundCostToMoney2,
} from '../../src/modules/accounting/journal-poster.js';

describe('roundCostToMoney2 (4dp COGS → 2dp GL)', () => {
  it('rounds half-up accurately using exact bigint math', () => {
    expect(roundCostToMoney2('1310.4550')).toBe('1310.46');
    expect(roundCostToMoney2('1310.4549')).toBe('1310.45');
    expect(roundCostToMoney2('14.5000')).toBe('14.50');
    expect(roundCostToMoney2('0.0050')).toBe('0.01');
    expect(roundCostToMoney2('0.0049')).toBe('0.00');
    expect(roundCostToMoney2('0')).toBe('0.00');
  });
});

describe('postJournalEntryTx double-entry invariants', () => {
  const orgId = '00000000-0000-4000-8000-000000000001';
  const acctCash = '00000000-0000-4000-8000-000000000010';
  const acctSales = '00000000-0000-4000-8000-000000000020';

  const makeMockClient = ({ closedPeriod = null } = {}) => {
    const inserted = [];
    return {
      inserted,
      async query(sql, params) {
        if (sql.includes('FROM financial_periods')) {
          return { rows: closedPeriod ? [{ name: closedPeriod }] : [] };
        }
        if (sql.includes('FROM document_sequences')) {
          return { rows: [{ branch_id: 'b1', next_val: 1 }] };
        }
        if (sql.includes('INSERT INTO journal_entries')) {
          return { rows: [{ id: 'je-1', entry_no: params[2], entry_date: params[3] }] };
        }
        if (sql.includes('INSERT INTO journal_entry_lines')) {
          inserted.push({ accountId: params[2], debit: params[3], credit: params[4] });
          return { rows: [] };
        }
        return { rows: [] };
      },
    };
  };

  it('rejects unbalanced journal entries before hitting the database', async () => {
    const client = makeMockClient();
    await expect(
      postJournalEntryTx(client, {
        organizationId: orgId,
        entryDate: '2026-12-08',
        memo: 'Unbalanced entry',
        sourceType: 'manual',
        lines: [
          { accountId: acctCash, debit: '1000.00', credit: '0.00' },
          { accountId: acctSales, debit: '0.00', credit: '999.99' },
        ],
      }),
    ).rejects.toMatchObject({ status: 422, code: 'UNBALANCED_JOURNAL' });
    expect(client.inserted).toHaveLength(0);
  });

  it('rejects lines with both debit and credit populated', async () => {
    const client = makeMockClient();
    await expect(
      postJournalEntryTx(client, {
        organizationId: orgId,
        entryDate: '2026-12-08',
        memo: 'Dual-sided line',
        sourceType: 'manual',
        lines: [
          { accountId: acctCash, debit: '500.00', credit: '500.00' },
        ],
      }),
    ).rejects.toMatchObject({ status: 422, code: 'INVALID_JOURNAL_LINE' });
  });

  it('blocks postings into a closed financial period', async () => {
    const client = makeMockClient({ closedPeriod: 'FY 2025' });
    await expect(
      postJournalEntryTx(client, {
        organizationId: orgId,
        entryDate: '2025-11-15',
        memo: 'Late entry',
        sourceType: 'manual',
        lines: [
          { accountId: acctCash, debit: '500.00', credit: '0.00' },
          { accountId: acctSales, debit: '0.00', credit: '500.00' },
        ],
      }),
    ).rejects.toMatchObject({ status: 422, code: 'PERIOD_CLOSED' });
  });

  it('posts a balanced entry and silently omits zero-amount lines', async () => {
    const client = makeMockClient();
    const res = await postJournalEntryTx(client, {
      organizationId: orgId,
      entryDate: '2026-12-08',
      memo: 'Cash sale',
      sourceType: 'sale',
      lines: [
        { accountId: acctCash, debit: '2500.00', credit: '0.00' },
        { accountId: acctSales, debit: '0.00', credit: '2500.00' },
        { accountId: acctSales, debit: '0.00', credit: '0.00' },
      ],
    });
    expect(res.totalDebit).toBe('2500.00');
    expect(res.totalCredit).toBe('2500.00');
    expect(res.lineCount).toBe(2);
    expect(client.inserted).toHaveLength(2);
  });
});
