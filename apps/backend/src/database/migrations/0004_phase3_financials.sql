-- Hinton Retail — Phase 3 financial management:
-- Chart of Accounts, financial periods, double-entry journal entries/lines
-- (with deferred balance trigger), bank accounts & transactions,
-- cheques (received/issued/PDC lifecycle), expense categories & expenses,
-- and customer credit collection / AR ageing extensions.
-- PostgreSQL >= 12 compatible.

-- ============ Chart of Accounts ============
CREATE TABLE accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  code text NOT NULL,
  name text NOT NULL,
  type text NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'income', 'expense')),
  subtype text,
  system_key text,
  parent_id uuid REFERENCES accounts (id) ON DELETE SET NULL,
  opening_balance numeric(15,2) NOT NULL DEFAULT 0,
  is_system boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code)
);
CREATE UNIQUE INDEX accounts_org_system_key_idx
  ON accounts (organization_id, system_key)
  WHERE system_key IS NOT NULL;
CREATE INDEX accounts_org_type_idx ON accounts (organization_id, type, code);

-- ============ Financial Periods ============
CREATE TABLE financial_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  name text NOT NULL,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  closed_by uuid REFERENCES users (id),
  closed_at timestamptz,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_on >= starts_on),
  UNIQUE (organization_id, name)
);
CREATE INDEX financial_periods_org_dates_idx
  ON financial_periods (organization_id, starts_on, ends_on);

-- ============ Journal Entries & Lines ============
CREATE TABLE journal_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid REFERENCES branches (id),
  entry_no text NOT NULL,
  entry_date date NOT NULL DEFAULT CURRENT_DATE,
  memo text NOT NULL,
  source_type text NOT NULL CHECK (source_type IN (
    'manual', 'sale', 'sale_void', 'sale_return', 'customer_payment',
    'grn', 'purchase_invoice', 'supplier_payment',
    'cheque_clear', 'cheque_bounce', 'expense', 'bank_transfer',
    'period_close', 'reversal'
  )),
  source_id uuid,
  status text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  reversal_of uuid REFERENCES journal_entries (id),
  posted_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, entry_no)
);
CREATE INDEX journal_entries_org_date_idx
  ON journal_entries (organization_id, entry_date DESC, created_at DESC);
CREATE INDEX journal_entries_org_source_idx
  ON journal_entries (organization_id, source_type, source_id);

CREATE TABLE journal_entry_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  entry_id uuid NOT NULL REFERENCES journal_entries (id) ON DELETE RESTRICT,
  account_id uuid NOT NULL REFERENCES accounts (id) ON DELETE RESTRICT,
  debit numeric(15,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit numeric(15,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  branch_id uuid REFERENCES branches (id),
  customer_id uuid REFERENCES customers (id),
  supplier_id uuid REFERENCES suppliers (id),
  memo text,
  CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0))
);
CREATE INDEX journal_entry_lines_entry_idx ON journal_entry_lines (entry_id);
CREATE INDEX journal_entry_lines_org_account_idx
  ON journal_entry_lines (organization_id, account_id);

-- Database-level double-entry balance guard (checked at COMMIT).
CREATE OR REPLACE FUNCTION check_journal_entry_balanced() RETURNS trigger AS $$
DECLARE
  target_entry_id uuid;
  total_debit numeric(15,2);
  total_credit numeric(15,2);
  line_count int;
BEGIN
  target_entry_id := COALESCE(NEW.entry_id, OLD.entry_id);
  SELECT COUNT(*), COALESCE(SUM(debit), 0), COALESCE(SUM(credit), 0)
    INTO line_count, total_debit, total_credit
    FROM journal_entry_lines
   WHERE entry_id = target_entry_id;

  IF line_count > 0 AND (total_debit <> total_credit OR total_debit <= 0) THEN
    RAISE EXCEPTION 'Unbalanced journal entry %: debits (%) <> credits (%)',
      target_entry_id, total_debit, total_credit
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER journal_entry_lines_balanced_trg
  AFTER INSERT OR UPDATE OR DELETE ON journal_entry_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE PROCEDURE check_journal_entry_balanced();

-- ============ Bank Accounts & Transactions ============
CREATE TABLE bank_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  account_id uuid REFERENCES accounts (id),
  bank_name text NOT NULL,
  branch_name text,
  account_no text NOT NULL,
  account_name text NOT NULL,
  currency text NOT NULL DEFAULT 'LKR',
  opening_balance numeric(15,2) NOT NULL DEFAULT 0,
  is_default boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, bank_name, account_no)
);
CREATE INDEX bank_accounts_org_active_idx ON bank_accounts (organization_id, is_active);

CREATE TABLE bank_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  bank_account_id uuid NOT NULL REFERENCES bank_accounts (id) ON DELETE RESTRICT,
  branch_id uuid REFERENCES branches (id),
  occurred_on date NOT NULL DEFAULT CURRENT_DATE,
  direction text NOT NULL CHECK (direction IN ('in', 'out')),
  amount numeric(15,2) NOT NULL CHECK (amount > 0),
  description text NOT NULL,
  reference text,
  source_type text NOT NULL CHECK (source_type IN (
    'sale', 'customer_payment', 'supplier_payment', 'cheque',
    'expense', 'cash_transfer', 'opening', 'manual'
  )),
  source_id uuid,
  reconciled boolean NOT NULL DEFAULT false,
  reconciled_at timestamptz,
  reconciled_by uuid REFERENCES users (id),
  recorded_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bank_transactions_org_acct_date_idx
  ON bank_transactions (organization_id, bank_account_id, occurred_on DESC, created_at DESC);

-- ============ Cheques (Received / Issued / Post-Dated) ============
CREATE TABLE cheques (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid REFERENCES branches (id),
  direction text NOT NULL CHECK (direction IN ('received', 'issued')),
  bank_account_id uuid REFERENCES bank_accounts (id),
  cheque_bank_name text NOT NULL,
  cheque_no text NOT NULL,
  cheque_date date NOT NULL DEFAULT CURRENT_DATE,
  due_date date NOT NULL,
  payee_payer_name text NOT NULL,
  customer_id uuid REFERENCES customers (id),
  supplier_id uuid REFERENCES suppliers (id),
  amount numeric(15,2) NOT NULL CHECK (amount > 0),
  status text NOT NULL DEFAULT 'received' CHECK (status IN (
    'draft', 'issued', 'received', 'deposited', 'cleared', 'returned', 'cancelled', 'replaced'
  )),
  deposit_date date,
  cleared_date date,
  returned_date date,
  returned_reason text,
  replaced_by_id uuid REFERENCES cheques (id),
  payment_id uuid REFERENCES payments (id),
  supplier_payment_id uuid REFERENCES supplier_payments (id),
  notes text,
  recorded_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Duplicate cheque guard per org + direction + bank + cheque number.
  UNIQUE (organization_id, direction, cheque_bank_name, cheque_no)
);
CREATE INDEX cheques_org_status_due_idx
  ON cheques (organization_id, status, due_date);
CREATE INDEX cheques_org_customer_idx ON cheques (organization_id, customer_id);
CREATE INDEX cheques_org_supplier_idx ON cheques (organization_id, supplier_id);

-- ============ Expenses ============
CREATE TABLE expense_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  code text NOT NULL,
  name text NOT NULL,
  account_id uuid REFERENCES accounts (id),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code),
  UNIQUE (organization_id, name)
);

CREATE TABLE expenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid NOT NULL REFERENCES branches (id),
  category_id uuid NOT NULL REFERENCES expense_categories (id),
  expense_no text NOT NULL,
  expense_date date NOT NULL DEFAULT CURRENT_DATE,
  amount numeric(15,2) NOT NULL CHECK (amount > 0),
  payment_method text NOT NULL CHECK (payment_method IN ('cash', 'card', 'bank_transfer', 'cheque')),
  bank_account_id uuid REFERENCES bank_accounts (id),
  vendor_name text,
  description text NOT NULL,
  reference text,
  receipt_url text,
  recurrence text NOT NULL DEFAULT 'none'
    CHECK (recurrence IN ('none', 'weekly', 'monthly', 'quarterly', 'yearly')),
  next_due_date date,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'paid', 'rejected')),
  created_by uuid REFERENCES users (id),
  approved_by uuid REFERENCES users (id),
  approved_at timestamptz,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, branch_id, expense_no)
);
CREATE INDEX expenses_org_date_idx ON expenses (organization_id, expense_date DESC);
CREATE INDEX expenses_org_status_idx ON expenses (organization_id, status);

-- ============ Customer Credit & Banking Link Extensions ============
ALTER TABLE sales_invoices
  ADD COLUMN IF NOT EXISTS due_date date;

UPDATE sales_invoices si
   SET due_date = (si.created_at AT TIME ZONE 'Asia/Colombo')::date
                  + COALESCE((SELECT c.credit_days FROM customers c WHERE c.id = si.customer_id), 0)
 WHERE si.due_date IS NULL;

CREATE INDEX IF NOT EXISTS sales_invoices_org_due_idx
  ON sales_invoices (organization_id, due_date)
  WHERE due_amount > 0 AND status = 'completed';

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS customer_id uuid REFERENCES customers (id),
  ADD COLUMN IF NOT EXISTS bank_account_id uuid REFERENCES bank_accounts (id);

CREATE INDEX IF NOT EXISTS payments_org_customer_idx
  ON payments (organization_id, customer_id, created_at DESC);

ALTER TABLE supplier_payments
  ADD COLUMN IF NOT EXISTS bank_account_id uuid REFERENCES bank_accounts (id);

-- ============ Row-Level Security ============
ALTER TABLE accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY accounts_tenant ON accounts
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE financial_periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_periods FORCE ROW LEVEL SECURITY;
CREATE POLICY financial_periods_tenant ON financial_periods
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE journal_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY journal_entries_tenant ON journal_entries
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE journal_entry_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_entry_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY journal_entry_lines_tenant ON journal_entry_lines
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE bank_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE bank_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY bank_accounts_tenant ON bank_accounts
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE bank_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE bank_transactions FORCE ROW LEVEL SECURITY;
CREATE POLICY bank_transactions_tenant ON bank_transactions
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE cheques ENABLE ROW LEVEL SECURITY;
ALTER TABLE cheques FORCE ROW LEVEL SECURITY;
CREATE POLICY cheques_tenant ON cheques
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE expense_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE expense_categories FORCE ROW LEVEL SECURITY;
CREATE POLICY expense_categories_tenant ON expense_categories
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE expenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE expenses FORCE ROW LEVEL SECURITY;
CREATE POLICY expenses_tenant ON expenses
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- +migrate down
DROP TRIGGER IF EXISTS journal_entry_lines_balanced_trg ON journal_entry_lines;
DROP FUNCTION IF EXISTS check_journal_entry_balanced();
ALTER TABLE supplier_payments DROP COLUMN IF EXISTS bank_account_id;
ALTER TABLE payments DROP COLUMN IF EXISTS bank_account_id, DROP COLUMN IF EXISTS customer_id;
ALTER TABLE sales_invoices DROP COLUMN IF EXISTS due_date;
DROP TABLE IF EXISTS expenses, expense_categories, cheques,
  bank_transactions, bank_accounts, journal_entry_lines, journal_entries,
  financial_periods, accounts CASCADE;
