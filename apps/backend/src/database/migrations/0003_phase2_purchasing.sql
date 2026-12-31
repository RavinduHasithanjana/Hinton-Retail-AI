-- Hinton Retail — Phase 2 purchasing: suppliers, purchase orders, GRNs,
-- supplier invoices (bills with credit periods) and supplier payments.
-- PostgreSQL >= 12 compatible.

BEGIN;

-- ============ suppliers ============
CREATE TABLE suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  code text NOT NULL,
  name text NOT NULL,
  phone text,
  email text,
  address text,
  payment_terms text,                       -- free-text terms description
  credit_days int NOT NULL DEFAULT 0 CHECK (credit_days BETWEEN 0 AND 180),
  credit_limit numeric(15,2) NOT NULL DEFAULT 0 CHECK (credit_limit >= 0),
  is_active boolean NOT NULL DEFAULT true,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code)
);
CREATE INDEX suppliers_org_name_idx ON suppliers (organization_id, lower(name));

-- ============ purchase orders ============
CREATE TABLE purchase_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid NOT NULL REFERENCES branches (id),
  warehouse_id uuid NOT NULL REFERENCES warehouses (id),
  supplier_id uuid NOT NULL REFERENCES suppliers (id),
  po_no text NOT NULL,
  status text NOT NULL DEFAULT 'pending_approval' CHECK (status IN
    ('pending_approval', 'approved', 'partially_received', 'received', 'closed', 'cancelled')),
  expected_date date,
  subtotal numeric(15,2) NOT NULL DEFAULT 0,
  tax_total numeric(15,2) NOT NULL DEFAULT 0,
  total numeric(15,2) NOT NULL DEFAULT 0,
  notes text,
  created_by uuid REFERENCES users (id),
  approved_by uuid REFERENCES users (id),
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, branch_id, po_no)
);
CREATE INDEX purchase_orders_org_supplier_idx ON purchase_orders (organization_id, supplier_id);
CREATE INDEX purchase_orders_org_status_idx ON purchase_orders (organization_id, status);

CREATE TABLE purchase_order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  po_id uuid NOT NULL REFERENCES purchase_orders (id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products (id),
  product_name text NOT NULL,               -- snapshot at order time
  qty numeric(15,4) NOT NULL CHECK (qty > 0),
  unit_cost numeric(15,4) NOT NULL CHECK (unit_cost >= 0),
  received_qty numeric(15,4) NOT NULL DEFAULT 0,
  line_total numeric(15,2) NOT NULL,
  UNIQUE (po_id, product_id)
);

-- ============ goods received notes ============
CREATE TABLE goods_received_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid NOT NULL REFERENCES branches (id),
  warehouse_id uuid NOT NULL REFERENCES warehouses (id),
  supplier_id uuid NOT NULL REFERENCES suppliers (id),
  po_id uuid REFERENCES purchase_orders (id),
  grn_no text NOT NULL,
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'cancelled')),
  landed_cost_total numeric(15,2) NOT NULL DEFAULT 0 CHECK (landed_cost_total >= 0),
  landed_cost_method text NOT NULL DEFAULT 'by_value'
    CHECK (landed_cost_method IN ('by_value', 'by_qty')),
  notes text,
  received_by uuid REFERENCES users (id),
  received_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, branch_id, grn_no)
);
CREATE INDEX goods_received_notes_org_supplier_idx ON goods_received_notes (organization_id, supplier_id);
CREATE INDEX goods_received_notes_org_po_idx ON goods_received_notes (organization_id, po_id);

CREATE TABLE goods_received_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  grn_id uuid NOT NULL REFERENCES goods_received_notes (id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products (id),
  product_name text NOT NULL,               -- snapshot at receipt time
  qty numeric(15,4) NOT NULL CHECK (qty > 0),
  unit_cost numeric(15,4) NOT NULL CHECK (unit_cost >= 0),   -- base purchase cost
  landed_cost_share numeric(15,4) NOT NULL DEFAULT 0,         -- allocated landed cost for the line
  effective_cost numeric(15,4) NOT NULL CHECK (effective_cost >= 0), -- (unit_cost*qty + share)/qty
  line_total numeric(15,2) NOT NULL
);
CREATE INDEX goods_received_items_org_product_idx ON goods_received_items (organization_id, product_id);

-- ============ supplier invoices (bills with credit periods) ============
CREATE TABLE purchase_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid NOT NULL REFERENCES branches (id),
  supplier_id uuid NOT NULL REFERENCES suppliers (id),
  grn_id uuid REFERENCES goods_received_notes (id),
  invoice_no text NOT NULL,                 -- internal reference (PINV-xxxxxx)
  supplier_invoice_no text,                  -- the bill number printed by the supplier
  status text NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid', 'partial', 'paid', 'void')),
  invoice_date date NOT NULL DEFAULT CURRENT_DATE,
  credit_days int NOT NULL DEFAULT 0 CHECK (credit_days BETWEEN 0 AND 180),
  due_date date NOT NULL,                    -- invoice_date + credit_days
  subtotal numeric(15,2) NOT NULL DEFAULT 0,
  discount_total numeric(15,2) NOT NULL DEFAULT 0,
  tax_total numeric(15,2) NOT NULL DEFAULT 0,
  total numeric(15,2) NOT NULL DEFAULT 0,
  paid_amount numeric(15,2) NOT NULL DEFAULT 0,
  due_amount numeric(15,2) NOT NULL DEFAULT 0,
  notes text,
  created_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, branch_id, invoice_no)
);
-- Duplicate-entry guard: the same supplier bill must not be entered twice.
CREATE UNIQUE INDEX purchase_invoices_supplier_bill_key
  ON purchase_invoices (organization_id, supplier_id, supplier_invoice_no)
  WHERE supplier_invoice_no IS NOT NULL;
CREATE INDEX purchase_invoices_org_supplier_idx ON purchase_invoices (organization_id, supplier_id);
CREATE INDEX purchase_invoices_org_due_idx ON purchase_invoices (organization_id, due_date);

CREATE TABLE purchase_invoice_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  invoice_id uuid NOT NULL REFERENCES purchase_invoices (id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products (id),
  product_name text NOT NULL,
  qty numeric(15,4) NOT NULL CHECK (qty > 0),
  unit_cost numeric(15,4) NOT NULL,
  line_total numeric(15,2) NOT NULL
);

-- ============ supplier payments ============
CREATE TABLE supplier_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid REFERENCES branches (id),
  supplier_id uuid NOT NULL REFERENCES suppliers (id),
  direction text NOT NULL CHECK (direction IN ('out', 'in')),  -- out = pay supplier
  method text NOT NULL CHECK (method IN ('cash', 'card', 'bank_transfer', 'cheque')),
  amount numeric(15,2) NOT NULL CHECK (amount > 0),
  reference text,
  paid_at timestamptz NOT NULL DEFAULT now(),
  recorded_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX supplier_payments_org_supplier_idx ON supplier_payments (organization_id, supplier_id, created_at DESC);

CREATE TABLE supplier_payment_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  payment_id uuid NOT NULL REFERENCES supplier_payments (id) ON DELETE CASCADE,
  purchase_invoice_id uuid NOT NULL REFERENCES purchase_invoices (id),
  allocated_amount numeric(15,2) NOT NULL CHECK (allocated_amount > 0)
);
CREATE INDEX supplier_payment_allocations_invoice_idx
  ON supplier_payment_allocations (purchase_invoice_id);

-- ============ Row-level security ============
ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE suppliers FORCE ROW LEVEL SECURITY;
CREATE POLICY suppliers_tenant ON suppliers
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_orders FORCE ROW LEVEL SECURITY;
CREATE POLICY purchase_orders_tenant ON purchase_orders
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE purchase_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_order_items FORCE ROW LEVEL SECURITY;
CREATE POLICY purchase_order_items_tenant ON purchase_order_items
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE goods_received_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE goods_received_notes FORCE ROW LEVEL SECURITY;
CREATE POLICY goods_received_notes_tenant ON goods_received_notes
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE goods_received_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE goods_received_items FORCE ROW LEVEL SECURITY;
CREATE POLICY goods_received_items_tenant ON goods_received_items
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE purchase_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY purchase_invoices_tenant ON purchase_invoices
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE purchase_invoice_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_invoice_items FORCE ROW LEVEL SECURITY;
CREATE POLICY purchase_invoice_items_tenant ON purchase_invoice_items
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE supplier_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_payments FORCE ROW LEVEL SECURITY;
CREATE POLICY supplier_payments_tenant ON supplier_payments
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE supplier_payment_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_payment_allocations FORCE ROW LEVEL SECURITY;
CREATE POLICY supplier_payment_allocations_tenant ON supplier_payment_allocations
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

COMMIT;

-- +migrate down
BEGIN;
DROP TABLE IF EXISTS supplier_payment_allocations, supplier_payments,
  purchase_invoice_items, purchase_invoices,
  goods_received_items, goods_received_notes,
  purchase_order_items, purchase_orders, suppliers CASCADE;
COMMIT;
