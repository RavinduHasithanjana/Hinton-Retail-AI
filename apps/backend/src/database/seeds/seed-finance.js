#!/usr/bin/env node
/**
 * Phase 3 finance seed — idempotent.
 *
 * Ensures W L PERERA HARDWARE STORES has:
 *  - The full Sri Lankan hardware retail Chart of Accounts (27 system accounts)
 *  - Default expense categories (Salaries, Rent, Utilities, Fuel, Loading, etc.)
 *  - Open financial period for the current year
 *  - 2 local bank accounts (Commercial Bank Panadura, Bank of Ceylon Panadura)
 *    with balanced opening capital entries (only if bank accounts don't exist yet)
 */
import { getConfig } from '../../config/env.js';
import { closePool, getPool } from '../pool.js';
import { ensureFinancialDefaults } from '../../modules/accounting/coa-defaults.js';
import { colomboToday, postJournalEntryTx } from '../../modules/accounting/journal-poster.js';

const BANK_ACCOUNTS = [
  {
    bankName: 'Commercial Bank',
    branchName: 'Panadura',
    accountNo: '1000482910',
    accountName: 'W L Perera Hardware Stores (Pvt) Ltd',
    openingBalance: '1500000.00',
    isDefault: true,
    glCode: '1100',
  },
  {
    bankName: 'Bank of Ceylon',
    branchName: 'Panadura',
    accountNo: '0084921044',
    accountName: 'W L Perera Hardware Stores (Pvt) Ltd',
    openingBalance: '650000.00',
    isDefault: false,
    glCode: '1101',
  },
];

async function seedFinance() {
  const config = getConfig(true);
  if (config.isProduction) {
    console.error('Refusing to seed: NODE_ENV=production.');
    process.exit(1);
  }

  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const orgRes = await client.query(
      `SELECT id FROM organizations WHERE lower(slug) = 'wl-perera'`,
    );
    if (!orgRes.rows[0]) {
      throw new Error('wl-perera org not found — run seed.js first');
    }
    const orgId = orgRes.rows[0].id;
    await client.query(`SELECT set_config('app.current_tenant', $1, true)`, [orgId]);

    const acctMap = await ensureFinancialDefaults(client, orgId);
    console.log(`chart of accounts: ${acctMap.size} system accounts ensured`);

    // Seed opening bank accounts once (idempotent via UNIQUE(org, bank_name, account_no)).
    let seededBanks = 0;
    for (const b of BANK_ACCOUNTS) {
      let glAccountId = acctMap.get('bank_default');
      if (b.glCode !== '1100') {
        const gl = await client.query(
          `INSERT INTO accounts (organization_id, code, name, type, subtype, is_system)
           VALUES ($1, $2, $3, 'asset', 'bank', false)
           ON CONFLICT (organization_id, code) DO UPDATE SET name = EXCLUDED.name
           RETURNING id`,
          [orgId, b.glCode, `${b.bankName} — ${b.branchName}`],
        );
        glAccountId = gl.rows[0].id;
      }

      const ins = await client.query(
        `INSERT INTO bank_accounts
           (organization_id, account_id, bank_name, branch_name, account_no,
            account_name, currency, opening_balance, is_default)
         VALUES ($1,$2,$3,$4,$5,$6,'LKR',$7,$8)
         ON CONFLICT (organization_id, bank_name, account_no) DO NOTHING
         RETURNING id`,
        [orgId, glAccountId, b.bankName, b.branchName, b.accountNo, b.accountName,
          b.openingBalance, b.isDefault],
      );
      if (ins.rows[0]) {
        seededBanks += 1;
        await postJournalEntryTx(client, {
          organizationId: orgId,
          entryDate: colomboToday(),
          memo: `Opening balance — ${b.bankName} ${b.branchName} (${b.accountNo})`,
          sourceType: 'manual',
          sourceId: ins.rows[0].id,
          lines: [
            { accountId: glAccountId, debit: b.openingBalance, credit: '0.00' },
            { systemKey: 'owner_equity', debit: '0.00', credit: b.openingBalance },
          ],
        });
      }
    }
    console.log(`bank accounts: ${seededBanks} created (${BANK_ACCOUNTS.length} total configured)`);

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('finance seed failed:', err);
    process.exitCode = 1;
  } finally {
    client.release();
    await closePool();
  }
}

seedFinance();
