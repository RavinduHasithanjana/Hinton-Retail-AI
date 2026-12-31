-- Hinton Retail — Phase 4: Business operations.
-- Quotations (with revisions & conversion), deliveries (vehicles/drivers/POD),
-- promotions (bundles/packages with margin floors), CRM (leads/followups),
-- and the in-app notifications engine.
-- PostgreSQL >= 12 compatible.

-- ============ Quotations ============
CREATE TABLE quotations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid NOT NULL REFERENCES branches (id),
  quote_no text NOT NULL,
  customer_id uuid REFERENCES customers (id),
  customer_name text,                             -- snapshot for walk-in quotes
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'sent', 'accepted', 'rejected', 'expired', 'converted')),
  price_kind text NOT NULL DEFAULT 'retail'
    CHECK (price_kind IN ('retail', 'wholesale', 'contractor')),
  valid_until date,
  revision int NOT NULL DEFAULT 1,
  subtotal numeric(15,2) NOT NULL DEFAULT 0,
  item_discount_total numeric(15,2) NOT NULL DEFAULT 0,
  tax_total numeric(15,2) NOT NULL DEFAULT 0,
  delivery_charge numeric(15,2) NOT NULL DEFAULT 0,
  total numeric(15,2) NOT NULL DEFAULT 0,
  notes text,
  converted_invoice_id uuid REFERENCES sales_invoices (id),
  converted_at timestamptz,
  created_by uuid REFERENCES users (id),
  accepted_by uuid REFERENCES users (id),
  accepted_at timestamptz,
  rejected_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, branch_id, quote_no)
);
CREATE INDEX quotations_org_status_idx ON quotations (organization_id, status, created_at DESC);
CREATE INDEX quotations_org_customer_idx ON quotations (organization_id, customer_id);

CREATE TABLE quotation_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  quotation_id uuid NOT NULL REFERENCES quotations (id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products (id),
  product_name text NOT NULL,
  sku text NOT NULL,
  unit text NOT NULL,
  qty numeric(15,4) NOT NULL CHECK (qty > 0),
  unit_price numeric(15,2) NOT NULL CHECK (unit_price >= 0),
  discount_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (discount_pct BETWEEN 0 AND 100),
  tax_rate numeric(5,2) NOT NULL DEFAULT 0,
  line_total numeric(15,2) NOT NULL,
  is_alternative boolean NOT NULL DEFAULT false,  -- spec §15: alternative-item quotes
  note text
);
CREATE INDEX quotation_items_quote_idx ON quotation_items (quotation_id);

-- Immutable revision snapshots (every sent/accepted revision is preserved).
CREATE TABLE quotation_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  quotation_id uuid NOT NULL REFERENCES quotations (id) ON DELETE CASCADE,
  revision int NOT NULL,
  snapshot jsonb NOT NULL,                        -- full quote + items at revision N
  action text NOT NULL CHECK (action IN ('created', 'sent', 'revised', 'accepted', 'rejected', 'converted', 'expired')),
  performed_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (quotation_id, revision)
);

-- ============ Vehicles & Drivers ============
CREATE TABLE vehicles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  reg_no text NOT NULL,
  model text,
  capacity numeric(15,4),                         -- load capacity in kg/units
  is_active boolean NOT NULL DEFAULT true,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, reg_no)
);

CREATE TABLE drivers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  name text NOT NULL,
  phone text NOT NULL,
  license_no text,
  is_active boolean NOT NULL DEFAULT true,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, phone)
);

-- ============ Deliveries ============
CREATE TABLE deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid NOT NULL REFERENCES branches (id),
  delivery_no text NOT NULL,
  customer_id uuid REFERENCES customers (id),
  customer_name text NOT NULL,                    -- snapshot
  sales_invoice_id uuid REFERENCES sales_invoices (id),
  quotation_id uuid REFERENCES quotations (id),
  address text NOT NULL,
  zone text,
  phone text,
  vehicle_id uuid REFERENCES vehicles (id),
  driver_id uuid REFERENCES drivers (id),
  scheduled_date date,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'scheduled', 'loading', 'dispatched',
                      'delivered', 'failed', 'cancelled')),
  delivery_charge numeric(15,2) NOT NULL DEFAULT 0,
  attempts int NOT NULL DEFAULT 0,
  delivered_at timestamptz,
  proof jsonb,                                    -- { receiverName, nicNo, note, signedAt }
  failure_reason text,
  notes text,
  created_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, branch_id, delivery_no)
);
CREATE INDEX deliveries_org_status_idx ON deliveries (organization_id, status, scheduled_date);
CREATE INDEX deliveries_org_vehicle_idx ON deliveries (organization_id, vehicle_id, scheduled_date);

CREATE TABLE delivery_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  delivery_id uuid NOT NULL REFERENCES deliveries (id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products (id),
  product_name text NOT NULL,
  sku text NOT NULL,
  qty numeric(15,4) NOT NULL CHECK (qty > 0),          -- total qty across all attempts
  delivered_qty numeric(15,4) NOT NULL DEFAULT 0,      -- cumulative delivered
  unit text,
  note text,
  UNIQUE (delivery_id, product_id)
);

-- ============ Promotions ============
CREATE TABLE promotions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  name text NOT NULL,
  promo_type text NOT NULL
    CHECK (promo_type IN ('percent', 'fixed', 'bulk', 'bundle', 'package')),
  value numeric(15,2) NOT NULL DEFAULT 0,         -- % or LKR amount or bundle price
  min_qty numeric(15,4) NOT NULL DEFAULT 1,
  bundle_price numeric(15,2),                    -- for bundle/package types
  starts_on date NOT NULL DEFAULT CURRENT_DATE,
  ends_on date,
  customer_scope text NOT NULL DEFAULT 'all'
    CHECK (customer_scope IN ('all', 'retail', 'wholesale', 'contractor')),
  margin_floor_pct numeric(5,2) NOT NULL DEFAULT 0,  -- never sell below this margin
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'paused', 'ended')),
  notes text,
  created_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);

CREATE TABLE promotion_products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  promotion_id uuid NOT NULL REFERENCES promotions (id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products (id),
  is_anchor boolean NOT NULL DEFAULT false,       -- bundle anchor item
  UNIQUE (promotion_id, product_id)
);

-- ============ CRM ============
CREATE TABLE crm_leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  name text NOT NULL,
  phone text NOT NULL,
  email text,
  source text NOT NULL DEFAULT 'walk_in'
    CHECK (source IN ('walk_in', 'referral', 'facebook', 'whatsapp', 'site_visit', 'other')),
  status text NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'contacted', 'qualified', 'converted', 'lost')),
  interest text,                                  -- what they buy / project type
  assigned_to uuid REFERENCES users (id),
  next_followup_at date,
  converted_customer_id uuid REFERENCES customers (id),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, phone)
);
CREATE INDEX crm_leads_org_status_idx ON crm_leads (organization_id, status, next_followup_at);

CREATE TABLE customer_followups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  customer_id uuid NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('call', 'visit', 'whatsapp', 'email')),
  summary text NOT NULL,
  next_followup_at date,
  done_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX customer_followups_org_customer_idx
  ON customer_followups (organization_id, customer_id, created_at DESC);
CREATE INDEX customer_followups_org_next_idx
  ON customer_followups (organization_id, next_followup_at);

-- ============ Notifications ============
CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  user_id uuid REFERENCES users (id),             -- NULL = broadcast to all staff
  kind text NOT NULL
    CHECK (kind IN ('low_stock', 'cheque_due', 'credit_overdue', 'sync_conflict',
                    'quote_expired', 'delivery_failed', 'expense_due', 'general')),
  title text NOT NULL,
  body text NOT NULL,
  data jsonb,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_org_unread_idx
  ON notifications (organization_id, user_id, read_at, created_at DESC);

-- ============ Row-Level Security ============
ALTER TABLE quotations ENABLE ROW LEVEL SECURITY;
ALTER TABLE quotations FORCE ROW LEVEL SECURITY;
CREATE POLICY quotations_tenant ON quotations
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE quotation_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE quotation_items FORCE ROW LEVEL SECURITY;
CREATE POLICY quotation_items_tenant ON quotation_items
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE quotation_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE quotation_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY quotation_revisions_tenant ON quotation_revisions
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE vehicles ENABLE ROW LEVEL SECURITY;
ALTER TABLE vehicles FORCE ROW LEVEL SECURITY;
CREATE POLICY vehicles_tenant ON vehicles
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE drivers ENABLE ROW LEVEL SECURITY;
ALTER TABLE drivers FORCE ROW LEVEL SECURITY;
CREATE POLICY drivers_tenant ON drivers
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY deliveries_tenant ON deliveries
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE delivery_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_items FORCE ROW LEVEL SECURITY;
CREATE POLICY delivery_items_tenant ON delivery_items
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE promotions ENABLE ROW LEVEL SECURITY;
ALTER TABLE promotions FORCE ROW LEVEL SECURITY;
CREATE POLICY promotions_tenant ON promotions
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE promotion_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE promotion_products FORCE ROW LEVEL SECURITY;
CREATE POLICY promotion_products_tenant ON promotion_products
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE crm_leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_leads FORCE ROW LEVEL SECURITY;
CREATE POLICY crm_leads_tenant ON crm_leads
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE customer_followups ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_followups FORCE ROW LEVEL SECURITY;
CREATE POLICY customer_followups_tenant ON customer_followups
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY notifications_tenant ON notifications
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- +migrate down
DROP TABLE IF EXISTS notifications, customer_followups, crm_leads,
  promotion_products, promotions, delivery_items, deliveries,
  drivers, vehicles, quotation_revisions, quotation_items, quotations CASCADE;
