-- Hinton Retail — Phase 2 completion:
-- Unit conversions, inter-branch stock transfers, physical stock counts,
-- POS held/parked bills, and cashier shift cash-drawer reconciliation.
-- PostgreSQL >= 12 compatible.

-- ============ Unit Conversions ============
CREATE TABLE unit_conversions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  product_id uuid REFERENCES products (id) ON DELETE CASCADE,
  from_unit_id uuid NOT NULL REFERENCES units (id),
  to_unit_id uuid NOT NULL REFERENCES units (id),
  factor numeric(18,6) NOT NULL CHECK (factor > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (from_unit_id <> to_unit_id)
);
-- Global conversion uniqueness (product_id IS NULL) + per-product uniqueness (PG12 partial indexes).
CREATE UNIQUE INDEX unit_conversions_global_key
  ON unit_conversions (organization_id, from_unit_id, to_unit_id)
  WHERE product_id IS NULL;
CREATE UNIQUE INDEX unit_conversions_product_key
  ON unit_conversions (organization_id, product_id, from_unit_id, to_unit_id)
  WHERE product_id IS NOT NULL;

-- ============ Inter-Branch Stock Transfers ============
CREATE TABLE stock_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  transfer_no text NOT NULL,
  from_warehouse_id uuid NOT NULL REFERENCES warehouses (id),
  to_warehouse_id uuid NOT NULL REFERENCES warehouses (id),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'in_transit', 'received', 'cancelled')),
  notes text,
  created_by uuid REFERENCES users (id),
  dispatched_by uuid REFERENCES users (id),
  dispatched_at timestamptz,
  received_by uuid REFERENCES users (id),
  received_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (from_warehouse_id <> to_warehouse_id),
  UNIQUE (organization_id, transfer_no)
);
CREATE INDEX stock_transfers_org_status_idx ON stock_transfers (organization_id, status, created_at DESC);

CREATE TABLE stock_transfer_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  transfer_id uuid NOT NULL REFERENCES stock_transfers (id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products (id),
  product_name text NOT NULL,
  qty numeric(15,4) NOT NULL CHECK (qty > 0),
  unit_cost numeric(15,4) NOT NULL DEFAULT 0,
  UNIQUE (transfer_id, product_id)
);

-- ============ Physical Stock Counts ============
CREATE TABLE stock_counts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  warehouse_id uuid NOT NULL REFERENCES warehouses (id),
  count_no text NOT NULL,
  status text NOT NULL DEFAULT 'in_progress'
    CHECK (status IN ('in_progress', 'completed', 'cancelled')),
  notes text,
  created_by uuid REFERENCES users (id),
  completed_by uuid REFERENCES users (id),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, count_no)
);
CREATE INDEX stock_counts_org_status_idx ON stock_counts (organization_id, status, created_at DESC);

CREATE TABLE stock_count_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  count_id uuid NOT NULL REFERENCES stock_counts (id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products (id),
  product_name text NOT NULL,
  sku text NOT NULL,
  system_qty numeric(15,4) NOT NULL DEFAULT 0,
  counted_qty numeric(15,4),
  variance_qty numeric(15,4),
  unit_cost numeric(15,4) NOT NULL DEFAULT 0,
  UNIQUE (count_id, product_id)
);

-- ============ Held / Parked POS Bills ============
CREATE TABLE held_sales (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid NOT NULL REFERENCES branches (id),
  label text NOT NULL,
  customer_id uuid REFERENCES customers (id),
  items jsonb NOT NULL,
  invoice_discount numeric(15,2) NOT NULL DEFAULT 0,
  notes text,
  held_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX held_sales_org_branch_idx ON held_sales (organization_id, branch_id, created_at DESC);

-- ============ Cashier Shifts & Drawer Reconciliation ============
CREATE TABLE cashier_shifts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid NOT NULL REFERENCES branches (id),
  cashier_user_id uuid NOT NULL REFERENCES users (id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  opening_float numeric(15,2) NOT NULL DEFAULT 0 CHECK (opening_float >= 0),
  cash_sales_total numeric(15,2) NOT NULL DEFAULT 0,
  cash_refunds_total numeric(15,2) NOT NULL DEFAULT 0,
  expected_cash numeric(15,2),
  counted_cash numeric(15,2),
  variance numeric(15,2),
  notes text,
  closed_by uuid REFERENCES users (id)
);
-- At most one open shift per cashier at a time.
CREATE UNIQUE INDEX cashier_shifts_one_open_per_user
  ON cashier_shifts (organization_id, cashier_user_id)
  WHERE status = 'open';
CREATE INDEX cashier_shifts_org_opened_idx
  ON cashier_shifts (organization_id, opened_at DESC);

-- ============ Row-Level Security ============
ALTER TABLE unit_conversions ENABLE ROW LEVEL SECURITY;
ALTER TABLE unit_conversions FORCE ROW LEVEL SECURITY;
CREATE POLICY unit_conversions_tenant ON unit_conversions
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE stock_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_transfers FORCE ROW LEVEL SECURITY;
CREATE POLICY stock_transfers_tenant ON stock_transfers
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE stock_transfer_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_transfer_items FORCE ROW LEVEL SECURITY;
CREATE POLICY stock_transfer_items_tenant ON stock_transfer_items
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE stock_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_counts FORCE ROW LEVEL SECURITY;
CREATE POLICY stock_counts_tenant ON stock_counts
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE stock_count_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_count_items FORCE ROW LEVEL SECURITY;
CREATE POLICY stock_count_items_tenant ON stock_count_items
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE held_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE held_sales FORCE ROW LEVEL SECURITY;
CREATE POLICY held_sales_tenant ON held_sales
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE cashier_shifts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cashier_shifts FORCE ROW LEVEL SECURITY;
CREATE POLICY cashier_shifts_tenant ON cashier_shifts
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- +migrate down
DROP TABLE IF EXISTS cashier_shifts, held_sales, stock_count_items, stock_counts,
  stock_transfer_items, stock_transfers, unit_conversions CASCADE;
