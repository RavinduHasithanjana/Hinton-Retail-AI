/**
 * Default Chart of Accounts, Expense Categories and Financial Period
 * provisioning for Sri Lankan hardware retail tenants.
 *
 * Idempotent: safe to call on organization registration, seed runs, or lazily
 * before the first journal posting of any existing tenant.
 */

export const DEFAULT_ACCOUNTS = [
  // Assets (1xxx)
  { code: '1000', name: 'Cash on Hand', type: 'asset', subtype: 'cash', systemKey: 'cash_on_hand' },
  { code: '1010', name: 'Petty Cash', type: 'asset', subtype: 'cash', systemKey: 'petty_cash' },
  { code: '1100', name: 'Main Bank Account', type: 'asset', subtype: 'bank', systemKey: 'bank_default' },
  { code: '1150', name: 'Post-Dated Cheques Receivable', type: 'asset', subtype: 'pdc_receivable', systemKey: 'pdc_receivable' },
  { code: '1200', name: 'Accounts Receivable', type: 'asset', subtype: 'ar', systemKey: 'accounts_receivable' },
  { code: '1300', name: 'Inventory / Merchandise Stock', type: 'asset', subtype: 'inventory', systemKey: 'inventory' },

  // Liabilities (2xxx)
  { code: '2000', name: 'Accounts Payable', type: 'liability', subtype: 'ap', systemKey: 'accounts_payable' },
  { code: '2050', name: 'GRN Clearing / Unbilled Receipts', type: 'liability', subtype: 'grn_accrual', systemKey: 'grn_clearing' },
  { code: '2100', name: 'Post-Dated Cheques Payable', type: 'liability', subtype: 'pdc_payable', systemKey: 'pdc_payable' },
  { code: '2200', name: 'VAT / Tax Payable', type: 'liability', subtype: 'tax_payable', systemKey: 'tax_payable' },

  // Equity (3xxx)
  { code: '3000', name: "Owner's Capital", type: 'equity', subtype: 'equity', systemKey: 'owner_equity' },
  { code: '3100', name: 'Retained Earnings', type: 'equity', subtype: 'retained_earnings', systemKey: 'retained_earnings' },

  // Income (4xxx)
  { code: '4000', name: 'Hardware Sales Revenue', type: 'income', subtype: 'sales', systemKey: 'sales_revenue' },
  { code: '4050', name: 'Sales Returns & Allowances', type: 'income', subtype: 'sales_returns', systemKey: 'sales_returns' },
  { code: '4100', name: 'Delivery Charges Income', type: 'income', subtype: 'delivery_income', systemKey: 'delivery_revenue' },
  { code: '4200', name: 'Other Income', type: 'income', subtype: 'other_income', systemKey: 'other_income' },

  // Cost of Sales & Operating Expenses (5xxx–6xxx)
  { code: '5000', name: 'Cost of Goods Sold (COGS)', type: 'expense', subtype: 'cogs', systemKey: 'cogs' },
  { code: '5100', name: 'Inventory Shrinkage & Adjustments', type: 'expense', subtype: 'inventory_adjustment', systemKey: 'inventory_adjustment' },
  { code: '6000', name: 'Salaries & Wages', type: 'expense', subtype: 'operating_expense', systemKey: 'exp_salaries' },
  { code: '6100', name: 'Rent & Premises', type: 'expense', subtype: 'operating_expense', systemKey: 'exp_rent' },
  { code: '6200', name: 'Electricity & Water', type: 'expense', subtype: 'operating_expense', systemKey: 'exp_utilities' },
  { code: '6300', name: 'Transport, Fuel & Delivery', type: 'expense', subtype: 'operating_expense', systemKey: 'exp_transport' },
  { code: '6400', name: 'Loading & Unloading', type: 'expense', subtype: 'operating_expense', systemKey: 'exp_loading' },
  { code: '6500', name: 'Vehicle Maintenance', type: 'expense', subtype: 'operating_expense', systemKey: 'exp_vehicle' },
  { code: '6600', name: 'Marketing & Promotions', type: 'expense', subtype: 'operating_expense', systemKey: 'exp_marketing' },
  { code: '6700', name: 'Bank Charges & Card Fees', type: 'expense', subtype: 'operating_expense', systemKey: 'exp_bank_charges' },
  { code: '6900', name: 'General Operating Expenses', type: 'expense', subtype: 'operating_expense', systemKey: 'operating_expenses' },
];

export const DEFAULT_EXPENSE_CATEGORIES = [
  { code: 'SAL', name: 'Salaries & Wages', accountSystemKey: 'exp_salaries' },
  { code: 'RENT', name: 'Rent & Premises', accountSystemKey: 'exp_rent' },
  { code: 'UTIL', name: 'Electricity & Water', accountSystemKey: 'exp_utilities' },
  { code: 'FUEL', name: 'Transport & Fuel', accountSystemKey: 'exp_transport' },
  { code: 'LOAD', name: 'Loading & Unloading', accountSystemKey: 'exp_loading' },
  { code: 'VEH', name: 'Vehicle Maintenance', accountSystemKey: 'exp_vehicle' },
  { code: 'MKT', name: 'Marketing & Promotions', accountSystemKey: 'exp_marketing' },
  { code: 'BANK', name: 'Bank Charges', accountSystemKey: 'exp_bank_charges' },
  { code: 'MISC', name: 'General / Other', accountSystemKey: 'operating_expenses' },
];

/**
 * Ensures an organization has its default Chart of Accounts, Expense
 * Categories, and an open financial period for the current calendar year.
 * Fast path: if system accounts already exist, returns the lookup map in 1 query.
 *
 * @param {import('pg').PoolClient} client - transaction client with tenant GUC set
 * @param {string} organizationId
 * @returns {Promise<Map<string, string>>} systemKey -> account_id
 */
export async function ensureFinancialDefaults(client, organizationId) {
  const existing = await client.query(
    `SELECT id, system_key FROM accounts
      WHERE organization_id = $1 AND system_key IS NOT NULL`,
    [organizationId],
  );

  let map = new Map(existing.rows.map((r) => [r.system_key, r.id]));
  if (map.size < DEFAULT_ACCOUNTS.length) {
    const codes = DEFAULT_ACCOUNTS.map((a) => a.code);
    const names = DEFAULT_ACCOUNTS.map((a) => a.name);
    const types = DEFAULT_ACCOUNTS.map((a) => a.type);
    const subtypes = DEFAULT_ACCOUNTS.map((a) => a.subtype);
    const keys = DEFAULT_ACCOUNTS.map((a) => a.systemKey);

    await client.query(
      `INSERT INTO accounts (organization_id, code, name, type, subtype, system_key, is_system)
       SELECT $1, c, n, t, st, sk, true
         FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[])
           AS v(c, n, t, st, sk)
       ON CONFLICT (organization_id, code) DO NOTHING`,
      [organizationId, codes, names, types, subtypes, keys],
    );

    const refreshed = await client.query(
      `SELECT id, system_key FROM accounts
        WHERE organization_id = $1 AND system_key IS NOT NULL`,
      [organizationId],
    );
    map = new Map(refreshed.rows.map((r) => [r.system_key, r.id]));

    // Provision default expense categories mapped to their GL accounts.
    const catCodes = DEFAULT_EXPENSE_CATEGORIES.map((c) => c.code);
    const catNames = DEFAULT_EXPENSE_CATEGORIES.map((c) => c.name);
    const catAcctIds = DEFAULT_EXPENSE_CATEGORIES.map(
      (c) => map.get(c.accountSystemKey) ?? map.get('operating_expenses') ?? null,
    );
    await client.query(
      `INSERT INTO expense_categories (organization_id, code, name, account_id)
       SELECT $1, c, n, a
         FROM unnest($2::text[], $3::text[], $4::uuid[]) AS v(c, n, a)
       ON CONFLICT (organization_id, code) DO NOTHING`,
      [organizationId, catCodes, catNames, catAcctIds],
    );

    // Ensure at least one open financial period for the current year.
    const year = new Date().getUTCFullYear();
    await client.query(
      `INSERT INTO financial_periods (organization_id, name, starts_on, ends_on, status)
       VALUES ($1, $2, $3, $4, 'open')
       ON CONFLICT (organization_id, name) DO NOTHING`,
      [organizationId, `FY ${year}`, `${year}-01-01`, `${year}-12-31`],
    );
  }

  return map;
}
