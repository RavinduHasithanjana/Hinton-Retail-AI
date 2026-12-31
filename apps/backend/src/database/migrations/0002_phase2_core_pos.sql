-- Hinton Retail — Phase 2 core POS: catalog, customers, inventory ledger,
-- sales invoices/payments/returns, idempotency, document sequences.
-- PostgreSQL >= 12 compatible.

BEGIN;

-- ============ catalog: categories / brands / units ============
CREATE TABLE categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  name text NOT NULL,
  parent_id uuid REFERENCES categories (id) ON DELETE SET NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);

CREATE TABLE brands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);

CREATE TABLE units (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  name text NOT NULL,
  abbreviation text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('piece','mass','volume','length','area','count')),
  decimals int NOT NULL DEFAULT 0 CHECK (decimals BETWEEN 0 AND 4),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, abbreviation)
);

-- ============ products ============
CREATE TABLE products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  category_id uuid REFERENCES categories (id),
  brand_id uuid REFERENCES brands (id),
  unit_id uuid NOT NULL REFERENCES units (id),
  sku text NOT NULL,
  barcode text,
  name text NOT NULL,
  description text,
  purchase_price numeric(15,2) NOT NULL DEFAULT 0 CHECK (purchase_price >= 0),
  landed_cost numeric(15,2) NOT NULL DEFAULT 0 CHECK (landed_cost >= 0),
  retail_price numeric(15,2) NOT NULL DEFAULT 0 CHECK (retail_price >= 0),
  wholesale_price numeric(15,2) NOT NULL DEFAULT 0 CHECK (wholesale_price >= 0),
  contractor_price numeric(15,2) NOT NULL DEFAULT 0 CHECK (contractor_price >= 0),
  min_sell_price numeric(15,2) NOT NULL DEFAULT 0 CHECK (min_sell_price >= 0),
  tax_rate numeric(5,2) NOT NULL DEFAULT 0 CHECK (tax_rate BETWEEN 0 AND 100),
  min_stock_level numeric(15,4) NOT NULL DEFAULT 0 CHECK (min_stock_level >= 0),
  reorder_qty numeric(15,4) NOT NULL DEFAULT 0 CHECK (reorder_qty >= 0),
  warranty_months int,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, sku)
);
-- barcode uniqueness per org (partial: only when present)
CREATE UNIQUE INDEX products_org_barcode_key ON products (organization_id, barcode)
  WHERE barcode IS NOT NULL;
CREATE INDEX products_org_name_idx ON products (organization_id, lower(name));
CREATE INDEX products_org_category_idx ON products (organization_id, category_id);

-- Append-only price/cost history.
CREATE TABLE product_prices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  product_id uuid NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  price_kind text NOT NULL CHECK (price_kind IN ('retail','wholesale','contractor','purchase','landed')),
  price numeric(15,2) NOT NULL CHECK (price >= 0),
  effective_from timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX product_prices_product_idx ON product_prices (product_id, effective_from DESC);

-- ============ customers ============
CREATE TABLE customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  code text NOT NULL,
  customer_type text NOT NULL DEFAULT 'retail'
    CHECK (customer_type IN ('walk_in','retail','contractor','plumber','electrician','painter','company')),
  name text NOT NULL,
  phone text,
  email text,
  address text,
  price_kind text NOT NULL DEFAULT 'retail'
    CHECK (price_kind IN ('retail','wholesale','contractor')),
  credit_limit numeric(15,2) NOT NULL DEFAULT 0 CHECK (credit_limit >= 0),
  credit_days int NOT NULL DEFAULT 0,
  loyalty_points int NOT NULL DEFAULT 0,
  notes text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code)
);
CREATE INDEX customers_org_phone_idx ON customers (organization_id, phone);
CREATE INDEX customers_org_name_idx ON customers (organization_id, lower(name));

-- ============ document sequences (per org + branch + kind) ============
-- Rows are locked FOR UPDATE inside billing transactions to hand out
-- gap-free document numbers per branch.
CREATE TABLE document_sequences (
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid NOT NULL REFERENCES branches (id),
  kind text NOT NULL,               -- 'invoice' | 'return' | 'customer'
  next_val bigint NOT NULL DEFAULT 1,
  PRIMARY KEY (organization_id, branch_id, kind)
);

-- ============ inventory ============
CREATE TABLE inventory_balances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  warehouse_id uuid NOT NULL REFERENCES warehouses (id),
  product_id uuid NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  qty_on_hand numeric(15,4) NOT NULL DEFAULT 0,
  qty_reserved numeric(15,4) NOT NULL DEFAULT 0,
  avg_cost numeric(15,4) NOT NULL DEFAULT 0,
  last_counted_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (warehouse_id, product_id)
);
CREATE INDEX inventory_balances_org_product_idx ON inventory_balances (organization_id, product_id);

-- Immutable movement ledger: the application only ever INSERTs here.
CREATE TABLE stock_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  product_id uuid NOT NULL REFERENCES products (id),
  warehouse_id uuid NOT NULL REFERENCES warehouses (id),
  movement_type text NOT NULL CHECK (movement_type IN
    ('grn','sale','return_in','return_out','adjustment','transfer_in','transfer_out',
     'damage','supplier_return','count_correct','void_restore')),
  qty_delta numeric(15,4) NOT NULL,          -- signed: negative = out
  unit_cost numeric(15,4),
  ref_type text,                             -- 'sales_invoice' | 'sales_return' | 'adjustment' | ...
  ref_id uuid,
  balance_after numeric(15,4) NOT NULL,
  performed_by uuid REFERENCES users (id),
  performed_at timestamptz NOT NULL DEFAULT now(),
  note text
);
CREATE INDEX stock_movements_org_product_idx ON stock_movements (organization_id, product_id, performed_at DESC);
CREATE INDEX stock_movements_org_ref_idx ON stock_movements (organization_id, ref_type, ref_id);

-- ============ sales invoices ============
CREATE TABLE sales_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid NOT NULL REFERENCES branches (id),
  invoice_no text NOT NULL,
  customer_id uuid REFERENCES customers (id),
  cashier_user_id uuid REFERENCES users (id),
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed','voided')),
  price_kind text NOT NULL DEFAULT 'retail'
    CHECK (price_kind IN ('retail','wholesale','contractor')),
  subtotal numeric(15,2) NOT NULL DEFAULT 0,
  item_discount_total numeric(15,2) NOT NULL DEFAULT 0,
  invoice_discount numeric(15,2) NOT NULL DEFAULT 0,
  delivery_charge numeric(15,2) NOT NULL DEFAULT 0,
  tax_total numeric(15,2) NOT NULL DEFAULT 0,
  total numeric(15,2) NOT NULL DEFAULT 0,
  cost_total numeric(15,4) NOT NULL DEFAULT 0,
  paid_amount numeric(15,2) NOT NULL DEFAULT 0,
  due_amount numeric(15,2) NOT NULL DEFAULT 0,
  voided_at timestamptz,
  voided_by uuid REFERENCES users (id),
  void_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, branch_id, invoice_no)
);
CREATE INDEX sales_invoices_org_created_idx ON sales_invoices (organization_id, created_at DESC);
CREATE INDEX sales_invoices_org_customer_idx ON sales_invoices (organization_id, customer_id);

CREATE TABLE sales_invoice_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  invoice_id uuid NOT NULL REFERENCES sales_invoices (id) ON DELETE RESTRICT,
  product_id uuid NOT NULL REFERENCES products (id),
  product_name text NOT NULL,          -- snapshot at sale time
  sku text NOT NULL,
  unit text NOT NULL,
  qty numeric(15,4) NOT NULL CHECK (qty > 0),
  unit_price numeric(15,2) NOT NULL CHECK (unit_price >= 0),
  discount_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (discount_pct BETWEEN 0 AND 100),
  discount_amount numeric(15,2) NOT NULL DEFAULT 0,
  tax_rate numeric(5,2) NOT NULL DEFAULT 0,
  tax_amount numeric(15,2) NOT NULL DEFAULT 0,
  line_total numeric(15,2) NOT NULL,
  unit_cost numeric(15,4) NOT NULL DEFAULT 0,   -- historical COGS preserved
  cost_amount numeric(15,4) NOT NULL DEFAULT 0,
  returned_qty numeric(15,4) NOT NULL DEFAULT 0
);
CREATE INDEX sales_invoice_items_invoice_idx ON sales_invoice_items (invoice_id);
CREATE INDEX sales_invoice_items_org_product_idx ON sales_invoice_items (organization_id, product_id);

-- ============ payments ============
CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid REFERENCES branches (id),
  direction text NOT NULL CHECK (direction IN ('in','out')),
  method text NOT NULL CHECK (method IN ('cash','card','bank_transfer','cheque','credit')),
  amount numeric(15,2) NOT NULL CHECK (amount > 0),
  reference text,
  invoice_id uuid REFERENCES sales_invoices (id),
  return_id uuid,                             -- FK added after sales_returns
  received_at timestamptz NOT NULL DEFAULT now(),
  recorded_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_org_invoice_idx ON payments (organization_id, invoice_id);
CREATE INDEX payments_org_created_idx ON payments (organization_id, created_at DESC);

CREATE TABLE payment_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  payment_id uuid NOT NULL REFERENCES payments (id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL REFERENCES sales_invoices (id),
  allocated_amount numeric(15,2) NOT NULL CHECK (allocated_amount > 0)
);
CREATE INDEX payment_allocations_invoice_idx ON payment_allocations (invoice_id);

-- ============ sales returns ============
CREATE TABLE sales_returns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid NOT NULL REFERENCES branches (id),
  return_no text NOT NULL,
  invoice_id uuid NOT NULL REFERENCES sales_invoices (id),
  reason text,
  restock boolean NOT NULL DEFAULT true,
  refund_method text NOT NULL DEFAULT 'cash'
    CHECK (refund_method IN ('cash','card','bank_transfer','credit_note')),
  refund_amount numeric(15,2) NOT NULL DEFAULT 0,
  received_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, branch_id, return_no)
);
CREATE INDEX sales_returns_org_invoice_idx ON sales_returns (organization_id, invoice_id);

CREATE TABLE sales_return_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  return_id uuid NOT NULL REFERENCES sales_returns (id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products (id),
  product_name text NOT NULL,
  qty numeric(15,4) NOT NULL CHECK (qty > 0),
  unit_price numeric(15,2) NOT NULL,
  line_total numeric(15,2) NOT NULL,
  restocked boolean NOT NULL DEFAULT true
);

ALTER TABLE payments ADD CONSTRAINT payments_return_fk
  FOREIGN KEY (return_id) REFERENCES sales_returns (id);

-- ============ idempotency ============
-- Stores the response of the first successful execution so client retries
-- (network failures) return the original result instead of double-charging.
CREATE TABLE idempotency_keys (
  organization_id uuid NOT NULL REFERENCES organizations (id),
  key text NOT NULL,
  endpoint text NOT NULL,
  request_hash text NOT NULL,
  response_status int NOT NULL,
  response_body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, key)
);

-- ============ Row-level security ============
ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;
CREATE POLICY categories_tenant ON categories
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE brands ENABLE ROW LEVEL SECURITY;
ALTER TABLE brands FORCE ROW LEVEL SECURITY;
CREATE POLICY brands_tenant ON brands
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE units ENABLE ROW LEVEL SECURITY;
ALTER TABLE units FORCE ROW LEVEL SECURITY;
CREATE POLICY units_tenant ON units
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
CREATE POLICY products_tenant ON products
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE product_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_prices FORCE ROW LEVEL SECURITY;
CREATE POLICY product_prices_tenant ON product_prices
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
CREATE POLICY customers_tenant ON customers
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE document_sequences ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_sequences FORCE ROW LEVEL SECURITY;
CREATE POLICY document_sequences_tenant ON document_sequences
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE inventory_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_balances FORCE ROW LEVEL SECURITY;
CREATE POLICY inventory_balances_tenant ON inventory_balances
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_movements FORCE ROW LEVEL SECURITY;
CREATE POLICY stock_movements_tenant ON stock_movements
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE sales_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_invoices_tenant ON sales_invoices
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE sales_invoice_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_invoice_items FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_invoice_items_tenant ON sales_invoice_items
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments FORCE ROW LEVEL SECURITY;
CREATE POLICY payments_tenant ON payments
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE payment_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_allocations FORCE ROW LEVEL SECURITY;
CREATE POLICY payment_allocations_tenant ON payment_allocations
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE sales_returns ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_returns FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_returns_tenant ON sales_returns
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE sales_return_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_return_items FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_return_items_tenant ON sales_return_items
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY idempotency_keys_tenant ON idempotency_keys
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

COMMIT;

-- +migrate down
BEGIN;
DROP TABLE IF EXISTS idempotency_keys, payment_allocations, payments,
  sales_return_items, sales_returns, sales_invoice_items, sales_invoices,
  stock_movements, inventory_balances, document_sequences,
  customers, product_prices, products, units, brands, categories CASCADE;
COMMIT;
